import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PackageRow } from './digest.js'
import { createHostAuditSession, type HostAuditSession } from './host-audit-session.js'
import { hoistedPathGraph } from './host-dependency-audit.js'
import { physicalFs } from './host-physical-fs.js'
import { probeArchiveKey, probePackageName, type HostProbeIdentity, type HostProbeNode } from './host-probe-graph.js'
import { activeGraphRecords, packageRowsFromPnpmLock, qualifiedModuleFiles } from './host-resolver.js'
import { HostTrustError, type HostRebindTrust, type HostTrustedPackage } from './host-trust.js'

type PackageGraph = ReturnType<typeof activeGraphRecords>
type Scope = PackageGraph & {
  kind: 'runtime' | 'profile'
  modules: string
  hoisted: boolean
  byRecord: Map<string, Instance>
  byName: Map<string, Instance[]>
  lockRows: Map<string, PackageRow[]>
}
interface Instance {
  scope: Scope
  id: string
  root: string
  record: string
  manifestPath: string
  manifest: Record<string, unknown> & { name: string; version: string }
}
const MAX_MAP_BYTES = 16 * 1024 * 1024
const MAX_LOCK_BYTES = 16 * 1024 * 1024
const isWithin = (root: string, path: string): boolean => {
  const diff = relative(root, path)
  return Boolean(diff && !isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep))
}
const bindingKey = (name: string, version: string): string => name + '\0' + version
function unbound(detail: string): never {
  throw new HostTrustError('host_contract_probe_dependency_unbound', detail)
}
function conflict(detail: string): never {
  throw new HostTrustError('host_contract_probe_dependency_conflict', detail)
}

function readScopedFile(session: HostAuditSession, path: string, maxBytes: number): string {
  const stat = session.stat(path)
  if (!stat.isFile() || stat.size > maxBytes || session.realpath(path) !== path) return unbound('package graph or lock invalid')
  const bytes = session.readFile(path)
  if (bytes.length > maxBytes) return unbound('package graph or lock too large')
  return bytes.toString('utf8')
}

function loadScope(root: string, kind: Scope['kind'], session: HostAuditSession): Scope | undefined {
  const namedModules = join(root, 'node_modules'), mapPath = join(namedModules, '.package-map.json')
  if (kind === 'profile' && !session.exists(mapPath)) return
  const physicalRoot = session.realpath(root), modules = session.realpath(namedModules)
  if (!isWithin(physicalRoot, modules)) return unbound('package graph escapes its installation')
  const physicalMap = join(modules, '.package-map.json')
  const text = readScopedFile(session, physicalMap, MAX_MAP_BYTES)
  const graph = session.memo(`graph:${mapPath}`, () => activeGraphRecords(text))
  const hoisted = hoistedPathGraph({ ...graph, modules, packages: new Map() })
  const scope: Scope = { ...graph, kind, modules, hoisted, byRecord: new Map(), byName: new Map(), lockRows: new Map() }
  const ids = hoisted ? Object.keys(graph.records) : graph.reachable
  const byLocation = new Map<string, string>()
  for (const id of ids) {
    if (id === '.') continue
    const record = graph.records[id]
    if (!record || typeof record.url !== 'string' || !record.url.startsWith('./') || record.url.includes('\0')) continue
    const path = resolve(modules, record.url)
    if (!isWithin(modules, path) || !session.exists(path)) continue
    const actual = session.realpath(path), manifestPath = join(actual, 'package.json')
    if (!isWithin(modules, actual) || !session.exists(manifestPath)) continue
    if (session.realpath(manifestPath) !== manifestPath || (hoisted && path !== actual)) continue
    const manifest = session.readJson(manifestPath)
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string' || !probePackageName.test(manifest.name)) continue
    const portablePath = relative(modules, actual).split(sep).join('/')
    // The operation role and physical relative location distinguish peer
    // instances. A machine path cannot enter configuration or receipts.
    const instanceId = createHash('sha256').update(kind + '\0' + portablePath).digest('hex')
    const prior = byLocation.get(actual)
    if (prior !== undefined && prior !== id) return conflict('package graph contains duplicate physical records')
    byLocation.set(actual, id)
    const instance: Instance = { scope, id: instanceId, root: actual, record: id, manifestPath,
      manifest: { ...manifest, name: manifest.name, version: manifest.version } }
    scope.byRecord.set(id, instance)
    const instances = scope.byName.get(manifest.name) ?? []
    instances.push(instance)
    scope.byName.set(manifest.name, instances)
  }
  const lockText = readScopedFile(session, join(physicalRoot, 'pnpm-lock.yaml'), MAX_LOCK_BYTES)
  if (!/^lockfileVersion: ['"]?9\.0['"]?\s*$/m.test(lockText)) return unbound('lockfile version is invalid')
  for (const row of packageRowsFromPnpmLock(lockText, [...scope.byName.keys()])) {
    if (!row.version || !row.integrity) continue
    const key = bindingKey(row.name, row.version), candidates = scope.lockRows.get(key) ?? []
    candidates.push(row)
    scope.lockRows.set(key, candidates)
  }
  return scope
}

function localIdentity(instance: Instance): HostProbeNode {
  const { name, version } = instance.manifest
  const rows = instance.scope.lockRows.get(bindingKey(name, version))
  if (rows?.length !== 1 || typeof rows[0].integrity !== 'string') return unbound('package lacks a unique locked registry identity')
  return { id: instance.id, name, version, integrity: rows[0].integrity }
}

function present(path: string, session: HostAuditSession): boolean {
  return session.memo(`cli-probe-entry:${path}`, () => {
    try { physicalFs.lstatSync(path); return true }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  })
}

function dependencyNames(manifest: Record<string, unknown>): Set<string> {
  const dependencies = (manifest.dependencies ?? {}) as Record<string, unknown>
  const peers = (manifest.peerDependencies ?? {}) as Record<string, unknown>
  const meta = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>
  return new Set(Object.keys({ ...dependencies, ...peers }).filter(name => !meta[name]?.optional || Object.hasOwn(dependencies, name)))
}

function buildResolver(runtime: string, profile: string, session: HostAuditSession) {
  const runtimeScope = loadScope(resolve(runtime), 'runtime', session)!
  const profileScope = resolve(runtime) === resolve(profile) ? undefined : loadScope(resolve(profile), 'profile', session)
  const scopes = profileScope ? [runtimeScope, profileScope] : [runtimeScope]
  const instances = new Map(scopes.flatMap(scope => [...scope.byRecord.values()].map(instance => [instance.id, instance])))
  const byRoot = new Map([...instances.values()].map(instance => [instance.root, instance]))
  if (byRoot.size !== instances.size) return conflict('package graph roots overlap')

  function rootInstance(row: PackageRow): string {
    const candidates = scopes.flatMap(scope => {
      const local = scope.byName.get(row.name) ?? []
      if (local.length > 1) return conflict('critical package has multiple reachable instances')
      return local
    })
    if (!candidates.length || candidates.some(instance => probeArchiveKey(localIdentity(instance)) !== probeArchiveKey(row))) {
      return unbound('critical root identity mismatches installed graph')
    }
    return candidates[0].id
  }

  function route(importer: Instance, name: string): Instance {
    if (!probePackageName.test(name) || !dependencyNames(importer.manifest).has(name)) return unbound('undeclared required dependency')
    const record = importer.scope.records[importer.record]
    const mapped = record.dependencies as Record<string, string>
    const marked = Object.hasOwn(mapped, name) ? importer.scope.byRecord.get(mapped[name]) : undefined
    if (Object.hasOwn(mapped, name) && !marked) return unbound('dependency edge escapes the reachable package map')
    const profileBoundary = profileScope ? dirname(profileScope.modules) : undefined
    const nativePaths = session.resolvePaths(importer.manifestPath, name)
    const paths = importer.scope.kind === 'profile' ? nativePaths.filter(path => profileBoundary && isWithin(profileBoundary, path)) : nativePaths
    const first = paths.map(path => join(path, name)).find(path => present(path, session))
    if (first) {
      const target = byRoot.get(session.realpath(first))
      if (!target || target.scope !== importer.scope || target.manifest.name !== name) return unbound('dependency does not resolve to a mapped installed instance')
      if (!marked && !importer.scope.hoisted) return unbound('isolated dependency lacks its package-map edge')
      if (marked && marked.id !== target.id) return conflict('visible dependency differs from the package-map edge')
      return target
    }
    if (marked) return unbound('mapped dependency is not visible from its importer')
    // Existing DSH interception lets profile imports fall back to the
    // installation. Preserve this route only for an unambiguous top-level
    // installation package with no profile-local shadow.
    if (importer.scope.kind === 'profile') {
      const local = runtimeScope.byName.get(name) ?? []
      const rootRecord = runtimeScope.records['.'].dependencies as Record<string, string>
      const fallback = Object.hasOwn(rootRecord, name) ? runtimeScope.byRecord.get(rootRecord[name]) : undefined
      if (fallback && local.length === 1 && fallback === local[0]
        && present(join(runtimeScope.modules, name), session)
        && session.realpath(join(runtimeScope.modules, name)) === fallback.root) return fallback
    }
    return unbound('dependency cannot be resolved from its importer')
  }

  function dependencyIdentity(name: string, importerName: string, _signal: AbortSignal, identity: HostProbeIdentity): HostProbeIdentity {
    const importer = instances.get(identity.instanceId ?? '')
    if (!importer || importer.manifest.name !== importerName || probeArchiveKey(localIdentity(importer)) !== probeArchiveKey(identity)) {
      return unbound('caller instance identity mismatches installed graph')
    }
    const target = localIdentity(route(importer, name))
    return { name: target.name, version: target.version, integrity: target.integrity, instanceId: target.id }
  }
  return { instances, rootInstance, route, dependencyIdentity }
}

interface CliProbeResolver {
  rootInstance(row: PackageRow): string
  dependencyIdentity(name: string, importer: string, signal: AbortSignal, identity: HostProbeIdentity): HostProbeIdentity
}

export function createCliProbeResolver(runtime: string, profile: string,
  session: HostAuditSession = createHostAuditSession()): CliProbeResolver {
  const { rootInstance, dependencyIdentity } = buildResolver(runtime, profile, session)
  return { rootInstance, dependencyIdentity }
}

function verifyModules(session: HostAuditSession, instance: Instance, archive: HostTrustedPackage): string[] {
  const expected = Object.keys(archive.modules).sort()
  if (JSON.stringify(qualifiedModuleFiles(session, instance.root).sort()) !== JSON.stringify(expected)) {
    throw new HostTrustError('host_lock_installed_graph_drift', 'installed archive member inventory differs')
  }
  const importerDirectories = new Set<string>()
  for (const member of expected) {
    const location = join(instance.root, member), actual = session.realpath(location)
    if (actual !== location || !isWithin(instance.root, actual) || !session.stat(actual).isFile()
      || session.fileDigest(actual) !== archive.modules[member]) {
      throw new HostTrustError('host_lock_installed_graph_drift', 'installed archive member bytes differ')
    }
    if (/\.[cm]?js$/.test(member)) {
      for (let directory = dirname(location); directory !== instance.root; directory = dirname(directory)) importerDirectories.add(directory)
    }
  }
  return [...importerDirectories]
}

export function verifyCliProbeGraph(runtime: string, profile: string, trust: HostRebindTrust,
  session: HostAuditSession = createHostAuditSession()): void {
  const graph = trust.probeGraph
  if (!graph) return unbound('instance graph receipt is required')
  if (graph.desktopLockstep !== undefined) return conflict('a signed Desktop qualification cannot apply to a CLI profile')
  const resolver = buildResolver(runtime, profile, session)
  const archives = new Map([...trust.packages, ...(trust.probeDependencies ?? [])].map(row => [probeArchiveKey(row), row]))
  const state = new Map<string, { instance: Instance; directories: string[]; declared: Set<string> }>()
  for (const row of trust.packages) if (resolver.rootInstance(row) !== graph.roots[row.name]) return conflict('critical root instance has changed')
  for (const node of graph.nodes) {
    const instance = resolver.instances.get(node.id), archive = archives.get(probeArchiveKey(node))
    if (!instance || !archive || probeArchiveKey(localIdentity(instance)) !== probeArchiveKey(node)) return unbound('bound instance has changed')
    state.set(node.id, { instance, directories: verifyModules(session, instance, archive), declared: dependencyNames(instance.manifest) })
  }
  for (const edge of graph.edges) {
    const source = state.get(edge.from), target = state.get(edge.to)
    if (!source || !target || !source.declared.has(edge.dependency)) return unbound('bound dependency changed')
    if (resolver.route(source.instance, edge.dependency).id !== target.instance.id) return conflict('bound dependency instance has changed')
    // An import from a nested executable member can see a shadow or a
    // different self scope that package.json-level resolution misses.
    for (const directory of source.directories) {
      const localPackage = join(directory, 'package.json')
      if (session.exists(localPackage)) {
        const scope = session.readJson(localPackage)
        if (scope.name === edge.dependency && 'exports' in scope && directory !== target.instance.root) return conflict('nested self scope changes dependency resolution')
      }
      const candidate = join(directory, 'node_modules', edge.dependency)
      if (present(candidate, session) && session.realpath(candidate) !== target.instance.root) return conflict('nested import reaches a different dependency instance')
    }
  }
}
