import { auditHostDependencyRoutes, reachableIdsByName, type DependencyAuditGraph } from './host-dependency-audit.js'
import { createHostAuditSession, type HostAuditSession } from './host-audit-session.js'
import hostByteAudit from './byte-audit-manifest.js'
import { auditedManifestFor, AUDITED_HOST_VERSIONS_REGEX, hasAuditedManifest } from './audited-cohort-selection.js'
import { physicalFs } from './host-physical-fs.js'
const { existsSync, lstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } = physicalFs
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { JSON_SCHEMA, Type, load as loadYaml } from 'js-yaml'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  HOST_COHORTS,
  evaluateHostLock,
  evaluateGraphDerivedHostLock,
  type HostLockContext,
  type HostLockEvaluation,
  type HostPlatform,
  type HostProfileKind,
} from './host-lock.js'
import { satisfiesSupportedHostRange } from './host-version.js'
import { createCliProbeResolver, verifyCliProbeGraph } from './host-cli-probe.js'
import { acquireHostTrust, hostTrustDigest, parseHostTrust, qualifyHostTrust, type HostRebindTrust, HostTrustError, HOST_TRUST_DURATION_MS, mapRegistryRows, registryRequest, readBoundedResponse, parseRegistryMetadata } from './host-trust.js'
import type { PackageRow } from './digest.js'
import { verifyDesktopCarrier } from './host-desktop-identity.js'
import { desktopDependencyGraph, desktopHoistedProfileGraph } from './host-desktop-graph.js'
import {
  auditDesktopInstalledImplementation,
  readDesktopAppRuntime,
  readDesktopProbeDependency,
  verifyDesktopLockstep,
  readDesktopTargetGraph,
  readAsarFile,
  readAsarIndex,
  writeDesktopRuntimeReceipt,
  DESKTOP_PROFILE_PACKAGE_NAME,
  type DesktopAppRuntime,
} from './host-desktop.js'

/**
 * Names registered in any cohort; rows outside the union are unknown.
 *
 * Sorted, not inherited from cohort row order: the active cohort's own listing
 * order is a presentation choice, and letting it decide the resolution order of
 * `packageRowsFromPnpmLock` would make an unrelated cohort re-ordering look like
 * a lock-reading change.
 */
const CRITICAL_NAMES: readonly string[] = [...new Set(HOST_COHORTS.flatMap((cohort) => cohort.packages.map((row) => row.name)))]
  .sort((a, b) => a.localeCompare(b))
const HOST_LOCK_MARKER_BEGIN = '# >>> BEGIN DSH COMPLETION GUARD HOST LOCK (managed) >>>'
const HOST_LOCK_MARKER_END = '# <<< END DSH COMPLETION GUARD HOST LOCK (managed) <<<'

export class HostProfileError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HostProfileError'
  }
}

function findUp(start: string, filename: string): string | undefined {
  let directory = start
  while (true) {
    const candidate = join(directory, filename)
    if (existsSync(candidate)) return candidate
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

/**
 * Read only the bounded package identities used by the host lock from a pnpm
 * v9 lockfile. Multiple resolved versions are preserved as separate rows so
 * callers cannot silently select a nearest instance.
 */
export function packageRowsFromPnpmLock(text: string, names: readonly string[] = CRITICAL_NAMES): PackageRow[] {
  const rows = new Map<string, PackageRow[]>()
  const lines = text.split(/\r?\n/)
  const packagesStart = lines.findIndex((line) => line === 'packages:')
  const snapshotsStart = lines.findIndex((line) => line === 'snapshots:')
  if (packagesStart < 0) return []
  const end = snapshotsStart > packagesStart ? snapshotsStart : lines.length
  for (let index = packagesStart + 1; index < end; index += 1) {
    const match = lines[index].match(/^  '?((?:@[^/'\s]+\/)?[^@'\s]+)@([^':\s]+)'?:\s*$/)
    if (!match || !names.includes(match[1])) continue
    let integrity: string | undefined
    for (let cursor = index + 1; cursor < lines.length && !/^  \S/.test(lines[cursor]); cursor += 1) {
      const resolution = lines[cursor].match(/^    resolution: \{[^}]*\bintegrity: ([^,}\s]+)[^}]*\}\s*$/)
      if (resolution) { integrity = resolution[1]; break }
    }
    const entries = rows.get(match[1]) ?? []
    entries.push({ name: match[1], version: match[2], ...(integrity ? { integrity } : {}) })
    rows.set(match[1], entries)
  }
  return names.flatMap((name) => {
    const entries = rows.get(name) ?? []
    if (entries.length === 0) return []
    return entries
  })
}

/**
 * The production host verdict: the version floor and the exact-graph audit,
 * combined into the one answer a caller acts on.
 *
 * The two facts stay separable — `hostVersion` is always reported on the
 * evaluation — but a host below the supported floor is refused here even when
 * its graph matches an audited cohort, because no graph can lift a version
 * floor. Keeping this combination out of `evaluateHostLock` leaves that
 * function a pure graph audit, so a graph verdict is never overwritten by a
 * version verdict inside it.
 */
export function combineHostPolicy(evaluation: HostLockEvaluation): HostLockEvaluation {
  const version = evaluation.hostVersion
  if (version?.status !== 'below_minimum' && version?.status !== 'unparseable') return evaluation
  return {
    ...evaluation,
    status: 'unsupported',
    goalAvailable: false,
    reasonCode: version.status === 'below_minimum' ? 'host_lock_version_below_minimum' : 'host_lock_version_unparseable',
  }
}

export function resolveInstalledHostLock(moduleUrl: string = import.meta.url): HostLockEvaluation {
  const lockPath = findUp(dirname(fileURLToPath(moduleUrl)), 'pnpm-lock.yaml')
  if (!lockPath) return combineHostPolicy(evaluateHostLock([]))
  try {
    return combineHostPolicy(evaluateHostLock(packageRowsFromPnpmLock(readFileSync(lockPath, 'utf8'))))
  } catch {
    return combineHostPolicy(evaluateHostLock([]))
  }
}

interface PackageMapRecord {
  url?: unknown
  dependencies?: unknown
}

export function activeGraphRecords(packageMapText: string): { records: Record<string, PackageMapRecord>; reachable: Set<string> } {
  let document: unknown
  try { document = JSON.parse(packageMapText) } catch { throw new HostProfileError('active_graph_invalid', 'invalid package map') }
  if (!document || typeof document !== 'object') throw new HostProfileError('active_graph_invalid', 'invalid reachable package map')
  const packages = (document as { packages?: unknown }).packages
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) throw new HostProfileError('active_graph_invalid', 'invalid reachable package map')
  const records = packages as Record<string, PackageMapRecord>
  if (!records['.'] || Object.keys(records).length > 20_000) throw new HostProfileError('active_graph_invalid', 'invalid reachable package map')
  const reachable = new Set<string>()
  const queue = ['.']
  while (queue.length > 0 && reachable.size <= 20_000) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    const record = records[id]
    if (!record || typeof record !== 'object') throw new HostProfileError('active_graph_invalid', 'invalid reachable package map')
    reachable.add(id)
    if (!record.dependencies || typeof record.dependencies !== 'object' || Array.isArray(record.dependencies)) {
      throw new HostProfileError('active_graph_invalid', 'invalid reachable dependencies')
    }
    for (const target of Object.values(record.dependencies as Record<string, unknown>)) {
      if (typeof target !== 'string' || !target) throw new HostProfileError('active_graph_invalid', 'invalid dependency target')
      if (target !== '.' && !reachable.has(target)) queue.push(target)
    }
  }
  if (queue.length > 0) throw new HostProfileError('active_graph_invalid', 'invalid reachable package map')

  return { records, reachable }
}

/**
 * Resolve only package identities reachable from the active pnpm importer.
 * Historical snapshots elsewhere in the lockfile are deliberately ignored;
 * two reachable peer variants of a critical package remain a duplicate and
 * are returned twice so evaluateHostLock can fail closed with a bounded code.
 */
export function packageRowsFromActiveGraph(
  packageMapText: string,
  lockText: string,
  nodeModulesRoot?: string,
  providedSession?: HostAuditSession,
): PackageRow[] {
  const session = providedSession ?? createHostAuditSession()
  const { records, reachable } = activeGraphRecords(packageMapText)
  return packageRowsFromGraph(records, reachable, lockText, nodeModulesRoot, session)
}

function packageRowsFromGraph(
  records: ReturnType<typeof activeGraphRecords>['records'],
  reachable: Set<string>,
  lockText: string,
  nodeModulesRoot: string | undefined,
  session: HostAuditSession,
): PackageRow[] {
  if (!/^lockfileVersion: ['"]?9\.0['"]?\s*$/m.test(lockText) || !/^packages:(?:\s*\{\})?\s*$/m.test(lockText)) {
    throw new HostProfileError('active_graph_invalid', 'invalid pnpm lockfile shape')
  }

  const locked = packageRowsFromPnpmLock(lockText)
  const rows: PackageRow[] = []
  for (const name of CRITICAL_NAMES) {
    const ids = [...reachable].filter((id) => id === name || id.startsWith(`${name}@`))
    for (const id of ids) {
      let version = id === name ? '' : id.slice(name.length + 1).split('(', 1)[0]
      let installedManifest: Record<string, unknown> | undefined
      if (nodeModulesRoot) {
        const record = records[id]
        if (!record || typeof record.url !== 'string') {
          rows.push({ name })
          continue
        }
        try {
          const modules = session.realpath(nodeModulesRoot)
          const manifestPath = session.realpath(resolve(modules, record.url, 'package.json'))
          if (!manifestPath.startsWith(`${modules}${sep}`)) {
            rows.push({ name })
            continue
          }
          installedManifest = session.readJson(manifestPath)
          if (installedManifest.name !== name || typeof installedManifest.version !== 'string'
            || (version && installedManifest.version !== version)) {
            rows.push({ name })
            continue
          }
          version = installedManifest.version
        } catch {
          rows.push({ name })
          continue
        }
      }
      if (!version) {
        rows.push({ name })
        continue
      }
      const candidates = locked.filter((row) => row.name === name && row.version === version && row.integrity)
      if (candidates.length !== 1) {
        rows.push({ name, ...(version ? { version } : {}) })
        continue
      }
      rows.push(candidates[0])
    }
  }
  return rows
}

export interface ActiveProfileHostLock {
  evaluation: HostLockEvaluation
  runtimeRoot: string
  profileRoot: string
  pluginVersion: string
  platform: HostPlatform
  profileKind: HostProfileKind
  trust?: HostRebindTrust
}

/** Read exact reachable critical rows without requiring Guard installation.
 * Used by target preflight before a legacy profile can be migrated.
 */
export function readActiveHostGraph(runtimeRoot: string, profileRoot: string, providedSession?: HostAuditSession): PackageRow[] {
  const session = providedSession ?? createHostAuditSession()
  const runtime = resolve(runtimeRoot)
  const profile = resolve(profileRoot)
  const mapPath = join(runtime, 'node_modules', '.package-map.json')
  const lockPath = join(runtime, 'pnpm-lock.yaml')
  const profileMapPath = join(profile, 'node_modules', '.package-map.json')
  const profileLockPath = join(profile, 'pnpm-lock.yaml')
  // One parsed graph per map file per audit: the same parse is reused by the
  // byte audit and the dependency-route audit through the shared session.
  const runtimeGraph = session.memo(`graph:${mapPath}`, () => activeGraphRecords(session.readFile(mapPath).toString('utf8')))
  const profileGraph = session.memo(`graph:${profileMapPath}`, () => activeGraphRecords(session.readFile(profileMapPath).toString('utf8')))
  const runtimeRows = packageRowsFromGraph(
    runtimeGraph.records,
    runtimeGraph.reachable,
    session.readFile(lockPath).toString('utf8'),
    join(runtime, 'node_modules'),
    session,
  )
  const profileRows = packageRowsFromGraph(
    profileGraph.records,
    profileGraph.reachable,
    session.readFile(profileLockPath).toString('utf8'),
    join(profile, 'node_modules'),
    session,
  )
  // Preserve duplicates within either active graph (two reachable variants are
  // ambiguous), while deduplicating only the same identity repeated across the
  // runtime/profile boundary.
  const runtimeKeys = new Set(runtimeRows.map((row) => `${row.name}\u0000${row.version ?? ''}\u0000${row.integrity ?? ''}`))
  const rows = [
    ...runtimeRows,
    ...profileRows.filter((row) => !runtimeKeys.has(`${row.name}\u0000${row.version ?? ''}\u0000${row.integrity ?? ''}`)),
  ]
  return rows
}

/** The old receipt layout describes a flat graph. New receipts verify each
 * non-core installed instance independently, never in a name-indexed map. */
function auditedRoots(trust: HostRebindTrust) {
  return trust.probeGraph ? trust.packages : [...trust.packages, ...(trust.probeDependencies ?? [])]
}

/** Version/identity evaluation of operator-owned registry expectations. */
export function evaluateConfiguredHostLock(rows: readonly PackageRow[], context: HostLockContext,
  trustText?: string, profileRoot?: string): HostLockEvaluation {
  if (!trustText) return combineHostPolicy(evaluateHostLock(rows, context))
  const trust = parseHostTrust(trustText, profileRoot)
  if (trust.binding === 'desktop-lockstep/v1' && context.profileKind !== 'desktop') {
    throw new HostTrustError('host_trust_contract_binding_mismatch', 'desktop receipt outside Desktop')
  }
  const evaluation = combineHostPolicy(evaluateGraphDerivedHostLock(rows, { ...context, trustDigest: hostTrustDigest(trust) },
    (row) => trust.packages.some((p) => p.name === row.name && p.version === row.version && p.integrity === row.integrity)))
  return trust.unqualifiedOptionalPackages?.length && evaluation.status === 'supported'
    ? { ...evaluation, goalAvailable: false, goalQualificationFailure: 'host_contract_goal_qualification_required' }
    : evaluation
}

/** Complete production composition; no graph-only result grants authority. */
export function evaluateActiveHostLock(runtime: string, profile: string, context: HostLockContext,
  session: HostAuditSession = createHostAuditSession(), trustText?: string): HostLockEvaluation {
  const rows = readActiveHostGraph(runtime, profile, session)
  const evaluation = evaluateConfiguredHostLock(rows, context, trustText, profile)
  if (evaluation.status !== 'supported') return evaluation
  const trust = trustText ? parseHostTrust(trustText, profile) : undefined
  // RC3-D01: the CLI lane's default expectations follow the graph's own
  // launcher version — an rc.3 installed graph is audited against the rc.3
  // audited manifest, never silently against rc.2 rows. The audited manifest
  // must actually cover the graph's launcher version: synthetic pre-release
  // fixtures (0.2.0-rc.1 etc.) have no audited manifest, and pinning them to
  // rc.2 rows would silently audit foreign graphs, so they refuse.
  const launcherVersion = rows.find((row) => row.name === '@deepseek-ai/dsh')?.version
  const expectations = trust ? auditedRoots(trust) : auditedManifestFor(launcherVersion).packages as unknown as readonly AuditedPackageExpectation[]
  if (trust?.probeGraph) verifyCliProbeGraph(runtime, profile, trust, session)
  if (!auditedHostImplementation(runtime, profile, session, expectations, undefined, undefined, Boolean(trust))) {
    return { ...evaluation, status: 'unsupported', goalAvailable: false, reasonCode: 'host_lock_installed_graph_drift' }
  }
  return evaluation
}

/** Trusted acquisition only; consumers never use local SRI as provenance. */
export async function prepareActiveHostTrust(runtime: string, profile: string,
  fetcher: typeof fetch = fetch): Promise<HostRebindTrust> {
  return acquireHostTrust(readActiveHostGraph(runtime, profile), fetcher, {
    profileRoot: profile,
    ...createCliProbeResolver(runtime, profile),
  })
}

export function probeDependencyResolver(runtime: string, profile: string): (name: string, importer: string, signal: AbortSignal, identity: PackageRow) => PackageRow {
  const session = createHostAuditSession()
  return (name, importer, _signal, identity) => probeDependencyIdentity(runtime, profile, name, importer, identity, session)
}

function probeDependencyIdentity(runtime: string, profile: string, name: string, importer: string,
  importerIdentity: PackageRow, session: HostAuditSession): PackageRow {
  const graphs = [...new Set([runtime, profile])].flatMap(root => {
    const modules = join(root, 'node_modules'), mapPath = join(modules, '.package-map.json')
    if (!existsSync(mapPath)) return []
    const graph = session.memo(`probe-graph:${mapPath}`, () => activeGraphRecords(session.readFile(mapPath).toString('utf8')))
    return [{ root, modules: realpathSync(modules), graph }]
  })
  const lockRows = (root: string, packageName: string): PackageRow[] => {
    const path = join(root, 'pnpm-lock.yaml')
    return session.memo(`probe-lock:${path}\u0000${packageName}`, () => packageRowsFromPnpmLock(session.readFile(path).toString('utf8'), [packageName]))
  }
  const observed: PackageRow[] = [], seenImporters = new Set<string>()
  for (const owner of graphs) {
    const ids = [...owner.graph.reachable].filter(key => key === importer || key.startsWith(importer + '@'))
    for (const id of ids) {
      const url = owner.graph.records[id]?.url
      if (typeof url !== 'string') continue
      const importerRoot = realpathSync(resolve(owner.modules, url))
      if (!within(owner.modules, importerRoot)) throw new HostProfileError('host_contract_probe_dependency_unbound', 'importer escapes its graph')
      const manifest = readJsonObject(join(importerRoot, 'package.json'), 'host_contract_probe_dependency_unbound')
      if (manifest.name !== importer || manifest.version !== importerIdentity.version) continue
      const identityRows = lockRows(owner.root, importer).filter(row => row.version === manifest.version && row.integrity)
      if (identityRows.length !== 1 || identityRows[0].integrity !== importerIdentity.integrity) {
        throw new HostProfileError('host_contract_probe_dependency_unbound', 'importer identity is ambiguous')
      }
      if (seenImporters.has(importerRoot)) continue
      seenImporters.add(importerRoot)
      const packageRoot = packageFromAnchor(join(importerRoot, 'package.json'), name)
      if (!packageRoot) throw new HostProfileError('host_contract_probe_dependency_unbound', 'importer dependency cannot be resolved')
      const targetManifest = readJsonObject(join(packageRoot, 'package.json'), 'host_contract_probe_dependency_unbound')
      let matched = false
      for (const graph of graphs) {
        if (!within(graph.modules, packageRoot)) continue
        const targetIds = [...graph.graph.reachable].filter(key => key === name || key.startsWith(name + '@'))
        const target = targetIds.find(key => {
          const targetUrl = graph.graph.records[key]?.url
          return typeof targetUrl === 'string' && realpathSync(resolve(graph.modules, targetUrl)) === packageRoot
        })
        if (!target) continue
        const matches = lockRows(graph.root, name).filter(row => row.version === targetManifest.version && row.integrity)
        if (targetManifest.name === name && matches.length === 1) { observed.push(matches[0]); matched = true }
      }
      if (!matched) throw new HostProfileError('host_contract_probe_dependency_unbound', 'probe dependency lacks an exact installed registry identity')
    }
  }
  const identity = observed[0]
  if (!identity || observed.some(row => row.name !== identity.name || row.version !== identity.version || row.integrity !== identity.integrity)) {
    throw new HostProfileError('host_contract_probe_dependency_unbound', 'importer routes resolve to conflicting identities')
  }
  return identity
}

/** Verify published executable bytes at the reachable runtime/profile roots.
 * Registry SRI and installed manifests alone cannot authenticate loaded code.
 * Missing, duplicate, escaped or modified modules never pass this audit.
 *
 * All filesystem resolution within one call is memoized through a single
 * {@link HostAuditSession}; callers may thread one in to share the parsed
 * graphs and digests with the other audits of the same validation operation.
 */
export interface AuditedPackageExpectation {
  name: string
  version?: string
  integrity?: string
  /** Required published per-file digests; absence never authenticates bytes. */
  modules?: Record<string, string>
  loadingDigest?: string
}

/** Byte and dual-lane route audit over both graphs. Expectations are either
 * the published baseline or operator-owned, registry-acquired qualified module
 * digests. A missing digest set never authenticates unknown implementation. */
export function auditedHostImplementation(runtimeRoot: string, profileRoot: string,
  providedSession?: HostAuditSession, expectations?: readonly AuditedPackageExpectation[],
  installationGraph?: DependencyAuditGraph, profileInstallationGraph?: DependencyAuditGraph,
  expectationsProvided = false): boolean {
  const session = providedSession ?? createHostAuditSession()
  try {
    // No default manifest here: a caller that cannot name the audited
    // expectations for its graph must not silently audit an rc.3 graph
    // against rc.2 rows (RC3-D01). Version-aware callers pass the rows from
    // auditedManifestFor; the fallback refuses.
    if (!expectations) throw new HostProfileError('audit_expectations_unbound', 'auditedHostImplementation requires version-selected expectations')
    const expectedPackages: readonly AuditedPackageExpectation[] = expectations
    // The closed-world file-list equality is a QUALIFIED-archive contract
    // (operator-acquired trust). The default registry-derived path audits the
    // declared module digests and routes; it must not refuse an installed
    // package because an unrelated probe or tool dropped a file beside them.
    const closedWorldExpectations = expectationsProvided
    const seen = new Set<string>(installationGraph?.packages.keys())
    const graphs: DependencyAuditGraph[] = installationGraph ? [installationGraph] : []
    for (const rootPath of new Set([runtimeRoot, profileRoot])) {
      if (installationGraph && rootPath === runtimeRoot) continue
      const modulesPath = join(rootPath, 'node_modules')
      const supplied = rootPath === profileRoot ? profileInstallationGraph : undefined
      if (!supplied && !session.exists(join(modulesPath, '.package-map.json'))) {
        if (rootPath === runtimeRoot) return false
        continue
      }
      const modules = supplied?.modules ?? session.realpath(modulesPath)
      const mapPath = join(modules, '.package-map.json')
      const { records, reachable } = supplied ?? session.memo(`graph:${mapPath}`,
        () => activeGraphRecords(session.readFile(mapPath).toString('utf8')))
      const graph: DependencyAuditGraph = { modules, records, reachable, packages: new Map() }
      graphs.push(graph)
      // One name→reachable-IDs index replaces filtering the whole reachable
      // set once per audited package.
      const index = reachableIdsByName(graph, session)
      for (const expected of expectedPackages) {
        let ids = index.get(expected.name) ?? []
        // A probe dependency can coexist with unrelated installed versions.
        // Select its exact authenticated version; the route auditor below
        // still verifies each authenticated importer's actual selected path.
        // Critical packages retain their stricter whole-graph uniqueness.
        if (!CRITICAL_NAMES.includes(expected.name) && expected.version !== undefined && ids.length > 1) {
          ids = ids.filter(id => {
            const url = records[id]?.url
            if (typeof url !== 'string' || !url.startsWith('./')) return false
            const root = session.realpath(resolve(modules, url))
            return root.startsWith(`${modules}${sep}`) && session.readJson(join(root, 'package.json')).version === expected.version
          })
        }
        if (ids.length > 1) return false
        if (!ids.length) continue
        const url = records[ids[0]]?.url
        if (typeof url !== 'string' || !url.startsWith('./')) return false
        const root = session.realpath(resolve(modules, url))
        if (!root.startsWith(`${modules}${sep}`)) return false
        const manifest = session.readJson(join(root, 'package.json'))
        if (manifest.name !== expected.name) return false
        if (expected.version !== undefined && manifest.version !== expected.version) return false
        if (!expected.modules) return false
        // Enumerate the audited module set: the expectation's declared files
        // when present; otherwise every lib/**/*.js under the package root
        // plus the manifest itself, so the digests genuinely cover the bytes.
        const declared = expected.modules
          ? Object.keys(expected.modules)
          : [join(root, 'package.json'), ...walkLibFiles(session, root)]
        if (closedWorldExpectations) {
          // A qualified archive is a closed executable/JSON inventory. New
          // installed files cannot silently inherit an earlier receipt.
          // Default version-selected expectations audit declared bytes/routes
          // without enumerating unrelated installed files.
          const actual = qualifiedModuleFiles(session, root).sort()
          if (JSON.stringify(actual) !== JSON.stringify(Object.keys(expected.modules).sort())) return false
        }
        const computedDigests: Record<string, string> = {}
        for (const file of declared) {
          const rel = file.startsWith(root + sep) ? file.slice(root.length + 1) : file
          const target = session.realpath(join(root, rel))
          if (!target.startsWith(`${root}${sep}`) || !session.stat(target).isFile()) return false
          const digest = session.fileDigest(target)
          if (expected.modules && expected.modules[rel] !== undefined && expected.modules[rel] !== digest) return false
          computedDigests[rel] = digest
        }
        // Auxiliary libraries may publish distinct CJS/ESM implementations.
        // Both qualified file sets remain authenticated; critical adapter
        // packages retain their one-target dual-lane contract.
        graph.packages.set(expected.name, { root, manifest, files: Object.keys(computedDigests), independentLanes: !!expectations && !CRITICAL_NAMES.includes(expected.name) })
        seen.add(expected.name)
      }
    }
    return expectedPackages.every((entry) => seen.has(entry.name))
      && auditHostDependencyRoutes(graphs, profileRoot, session)
  } catch {
    return false
  }
}

export function qualifiedModuleFiles(session: HostAuditSession, root: string): string[] {
  if (!session.listDir) throw new Error('qualified inventory reader unavailable')
  const files: string[] = []
  const walk = (directory: string, prefix: string, depth: number): void => {
    if (depth > 32) throw new Error('qualified inventory too deep')
    for (const entry of session.listDir!(directory)) {
      if (entry.name === 'node_modules') continue
      const file = prefix + entry.name, path = join(directory, entry.name)
      if (!entry.isFile && !entry.isDirectory) throw new Error('qualified inventory special file')
      if (entry.isDirectory) walk(path, file + '/', depth + 1)
      else if (/\.(?:[cm]?js|json)$/.test(file)) files.push(file)
      if (files.length > 10000) throw new Error('qualified inventory too large')
    }
  }
  walk(root, '', 0)
  return files
}

/** Every lib JS file below a package root, discovered through the same
 * session reads (realpath/exists/stat) as the rest of the audit. */
function walkLibFiles(session: HostAuditSession, root: string): string[] {
  const found: string[] = []
  const listDir = session.listDir
  if (!listDir) return found
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return
    for (const entry of listDir(dir)) {
      const full = join(dir, entry.name)
      if (entry.isDirectory) walk(full, depth + 1)
      else if (entry.isFile && /\.m?js$/.test(entry.name)) found.push(full)
    }
  }
  walk(join(root, 'lib'), 0)
  return found
}

// Reviewed foreground-tool published bytes, keyed by package and audited host
// version. Each row is the exact lib/index.js SHA-256 of one registered
// cohort's published tarball: rc.2 re-published real byte changes (tool error
// identity, launch-failure classification), while `dsh-shell` and the local
// executors stayed byte-identical across rc.1 and rc.2 — every row is bound
// from its study's verified tarballs, never inferred. A modified installed
// lib/index.js must not inherit the graph's markerless-terminal
// interpretation.
const AUDITED_FOREGROUND_BYTES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  '@deepseek-ai/dsh-tool-bash': {
    '0.4.0-rc.2': 'fd473e46806db2197f1f13429696b0b5ff6c0b2ddc7289c1f353602cab857fa3',
    '0.4.0-rc.1': 'fd473e46806db2197f1f13429696b0b5ff6c0b2ddc7289c1f353602cab857fa3',
    '0.3.0-rc.5': '83fb3c38b2364b80b557efbf5aaf3a93cea7256a8c2a4747d83dc4839db8231b',
    '0.3.0-rc.4': '83fb3c38b2364b80b557efbf5aaf3a93cea7256a8c2a4747d83dc4839db8231b',
    '0.3.0-rc.2': '2327fb5282a574cee7e6bad849b45a8b21de49c5531e7984986547cf8661ecf0',
    '0.2.2-rc.1': 'ae6be2d8b287b5e410d026acd2fdfc553ebb95565f7b361029c7fb5bcda5fd27',
    '0.2.2-rc.2': '8fb836a65eb633f85aa8b1b079fb306866e597fe8f4987c2205b5c4482df57de',
    // rc.3 keeps every foreground tool's lib bytes (only dsh-official-bundles
    // changed published bytes in rc.2→rc.3); the row re-binds the same digest
    // from the rc.3 study's verified tarballs.
    '0.2.2-rc.3': '8fb836a65eb633f85aa8b1b079fb306866e597fe8f4987c2205b5c4482df57de',
  },
  '@deepseek-ai/dsh-tool-pwsh': {
    '0.4.0-rc.2': '41c4f4fedef156bedf2f24b8b3e4dbedc003c585bd1b86a86d6944bd06445f44',
    '0.4.0-rc.1': '41c4f4fedef156bedf2f24b8b3e4dbedc003c585bd1b86a86d6944bd06445f44',
    '0.3.0-rc.5': 'f993dd07252de4ef348ec9940b826159bcc5bd615a69802766332eb9889f646d',
    '0.3.0-rc.4': '112895a8c7db4162a5adcc717e8200fd6d4b12caf1cf8fe3df3aaa40999de492',
    '0.3.0-rc.2': '112895a8c7db4162a5adcc717e8200fd6d4b12caf1cf8fe3df3aaa40999de492',
    '0.2.2-rc.1': '157aa3964db76e64d3013e63daed72a61d7fc5f86b247b0103753290d7dd6ed9',
    '0.2.2-rc.2': '03a29fb9cff987662c14ab925a37ff4ae8b1ec3cce21f8af9c44eec7dd4c66eb',
    '0.2.2-rc.3': '03a29fb9cff987662c14ab925a37ff4ae8b1ec3cce21f8af9c44eec7dd4c66eb',
  },
  '@deepseek-ai/dsh-shell': {
    '0.4.0-rc.2': '258ec42b4392ba14d7af84c6cddd385c22c8a325054e709376748114261af665',
    '0.4.0-rc.1': '258ec42b4392ba14d7af84c6cddd385c22c8a325054e709376748114261af665',
    '0.3.0-rc.5': '258ec42b4392ba14d7af84c6cddd385c22c8a325054e709376748114261af665',
    '0.3.0-rc.4': '258ec42b4392ba14d7af84c6cddd385c22c8a325054e709376748114261af665',
    '0.3.0-rc.2': '258ec42b4392ba14d7af84c6cddd385c22c8a325054e709376748114261af665',
    '0.2.2-rc.1': '6c5aa32fda2d92ef827d949480fd32cb4867f811ce06e875e70c59ab2c9261b1',
    '0.2.2-rc.2': '6c5aa32fda2d92ef827d949480fd32cb4867f811ce06e875e70c59ab2c9261b1',
    '0.2.2-rc.3': '6c5aa32fda2d92ef827d949480fd32cb4867f811ce06e875e70c59ab2c9261b1',
  },
}

// The default-workdir route is a separate, narrower attestation than
// foreground-result rendering. It covers the policy's physical root choice
// and the local executor that receives the tool's explicit workdir DTO.
// Rows are bound per audited host version: the working-directory service
// gained the `working-directory/access` waterfall and sandbox-policy gained
// per-session writable-root grants in rc.2, so those two changed bytes and
// were re-reviewed for this route; the local executors are unchanged.
const AUDITED_DEFAULT_WORKDIR_BYTES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  '@deepseek-ai/dsh-working-directory': {
    '0.4.0-rc.2': 'e29d27e15745e87987357e67e58f4314ad8fb54a67fdeb6969f9eaf7b0e96c7e',
    '0.4.0-rc.1': 'e29d27e15745e87987357e67e58f4314ad8fb54a67fdeb6969f9eaf7b0e96c7e',
    '0.3.0-rc.5': '551a79b6f5c11f11e4b9a5b7c688b900b218ef399069097a8612c5ad4ad8f5f8',
    '0.3.0-rc.4': '551a79b6f5c11f11e4b9a5b7c688b900b218ef399069097a8612c5ad4ad8f5f8',
    '0.3.0-rc.2': '50c9cb8c704c3ef5ef6477df660d151ae2b7f08e616e046d59001cef02ea166c',
    '0.2.2-rc.1': '76b2f53517bc3312084bc062ce8bbc4111f3b723d96da080157046c2b6d4766a',
    '0.2.2-rc.2': '03cb7ebdaa8b97cfc3170320d04446b99ce939349696289b49549d1e96cea59b',
    // rc.3 keeps these lib bytes (rc.2→rc.3 only changes dsh-official-bundles
    // and rewritten manifests); the row re-binds the same digest from the
    // rc.3 study's verified tarballs.
    '0.2.2-rc.3': '03cb7ebdaa8b97cfc3170320d04446b99ce939349696289b49549d1e96cea59b',
  },
  '@deepseek-ai/dsh-sandbox-policy': {
    '0.4.0-rc.2': '1038d04da6adadb7bb9e81980ef95d445c32ef1964d09647031b207fb4607df1',
    '0.4.0-rc.1': '1038d04da6adadb7bb9e81980ef95d445c32ef1964d09647031b207fb4607df1',
    '0.3.0-rc.5': '0dedd0d9392852c604a06d0c7aa195a39cf47a47f2f96e5243ab8ba175fedfc5',
    '0.3.0-rc.4': '0dedd0d9392852c604a06d0c7aa195a39cf47a47f2f96e5243ab8ba175fedfc5',
    '0.3.0-rc.2': '0dedd0d9392852c604a06d0c7aa195a39cf47a47f2f96e5243ab8ba175fedfc5',
    '0.2.2-rc.1': '8eb1674f9c3c2e336efae7ecc734d5197dc8b80bc29f1f1d61bfe0b5a1472188',
    '0.2.2-rc.2': '6c229f24f4b9ad67790ab5c8d1695e1ed538c0354955494bedd0dbe836debec4',
    '0.2.2-rc.3': '6c229f24f4b9ad67790ab5c8d1695e1ed538c0354955494bedd0dbe836debec4',
  },
  '@deepseek-ai/dsh-sandbox': {
    '0.4.0-rc.2': '69a74b7b64ef37dab1d01aae1f59e5accdfc5fdf0ee5e2bef40c87215b278152',
    '0.4.0-rc.1': '69a74b7b64ef37dab1d01aae1f59e5accdfc5fdf0ee5e2bef40c87215b278152',
    '0.3.0-rc.5': 'da8bafba768c483322ce8ad62362592093a8851c4f7e35ddbab0500215024161',
    '0.3.0-rc.4': 'da8bafba768c483322ce8ad62362592093a8851c4f7e35ddbab0500215024161',
    '0.3.0-rc.2': 'da8bafba768c483322ce8ad62362592093a8851c4f7e35ddbab0500215024161',
    '0.2.2-rc.1': '9ece3e7b04d5526441e2439431d769acf67abc46fa49de000dd9c792893eb5e7',
    '0.2.2-rc.2': 'dcf74e4cea1a0dbd8bfeaa1b454619b55aab83f3b3b761f0534165f0ac05f138',
    '0.2.2-rc.3': 'dcf74e4cea1a0dbd8bfeaa1b454619b55aab83f3b3b761f0534165f0ac05f138',
  },
  '@deepseek-ai/dsh-bash-sandbox': {
    '0.4.0-rc.2': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.4.0-rc.1': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.3.0-rc.5': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.3.0-rc.4': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.3.0-rc.2': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.2.2-rc.1': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.2.2-rc.2': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
    '0.2.2-rc.3': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
  },
  '@deepseek-ai/dsh-bash-local': {
    '0.4.0-rc.2': 'b8061d1142d05c5ce94428a315be384c36e2cf7042fd310ef79b98d34d75867d',
    '0.4.0-rc.1': 'b8061d1142d05c5ce94428a315be384c36e2cf7042fd310ef79b98d34d75867d',
    '0.3.0-rc.5': 'b8061d1142d05c5ce94428a315be384c36e2cf7042fd310ef79b98d34d75867d',
    '0.3.0-rc.4': 'b8061d1142d05c5ce94428a315be384c36e2cf7042fd310ef79b98d34d75867d',
    '0.3.0-rc.2': 'b8061d1142d05c5ce94428a315be384c36e2cf7042fd310ef79b98d34d75867d',
    '0.2.2-rc.1': '6d9b4426b8455198b79de398f57c0f5693e7292411059b66d5ac5eba608b59cb',
    '0.2.2-rc.2': '6d9b4426b8455198b79de398f57c0f5693e7292411059b66d5ac5eba608b59cb',
    '0.2.2-rc.3': '6d9b4426b8455198b79de398f57c0f5693e7292411059b66d5ac5eba608b59cb',
  },
  '@deepseek-ai/dsh-pwsh-local': {
    '0.4.0-rc.2': 'b43f225ae48aac90a64cab65bd729cd8e3502c57df4f8d5f7adc25c2b769862e',
    '0.4.0-rc.1': 'b43f225ae48aac90a64cab65bd729cd8e3502c57df4f8d5f7adc25c2b769862e',
    '0.3.0-rc.5': 'efccbd90816c8158a072b82f41bfb39f3e962681b1d61f8a11a5cfe03abe03dd',
    '0.3.0-rc.4': 'efccbd90816c8158a072b82f41bfb39f3e962681b1d61f8a11a5cfe03abe03dd',
    '0.3.0-rc.2': 'efccbd90816c8158a072b82f41bfb39f3e962681b1d61f8a11a5cfe03abe03dd',
    '0.2.2-rc.1': '8b7b57eb7f6c597caa5ee72e4dfd88cec7b5ac51e450ed3521b6b6b29306b88e',
    '0.2.2-rc.2': '8b7b57eb7f6c597caa5ee72e4dfd88cec7b5ac51e450ed3521b6b6b29306b88e',
    '0.2.2-rc.3': '8b7b57eb7f6c597caa5ee72e4dfd88cec7b5ac51e450ed3521b6b6b29306b88e',
  },
  '@deepseek-ai/dsh-pwsh-sandbox': {
    '0.4.0-rc.2': '13a73e882f8b56d4766cc6d8bb02e8186100c0e321968a11af0006a65869c386',
    '0.4.0-rc.1': '13a73e882f8b56d4766cc6d8bb02e8186100c0e321968a11af0006a65869c386',
    '0.3.0-rc.5': 'bed19d2cea875b152f9e811116b59c2a45e6711b1c6cf1d8bacc4d20e15c6783',
    '0.3.0-rc.4': 'bed19d2cea875b152f9e811116b59c2a45e6711b1c6cf1d8bacc4d20e15c6783',
    '0.3.0-rc.2': 'bed19d2cea875b152f9e811116b59c2a45e6711b1c6cf1d8bacc4d20e15c6783',
    '0.2.2-rc.2': 'bed19d2cea875b152f9e811116b59c2a45e6711b1c6cf1d8bacc4d20e15c6783',
    '0.2.2-rc.3': 'bed19d2cea875b152f9e811116b59c2a45e6711b1c6cf1d8bacc4d20e15c6783',
  },
  '@deepseek-ai/dsh-subprocess-local': {
    '0.4.0-rc.2': '5e83901c19250240382c1d5e4ecdda490695d63c0592fdc5ed390cc383c37f0a',
    '0.4.0-rc.1': '5e83901c19250240382c1d5e4ecdda490695d63c0592fdc5ed390cc383c37f0a',
    '0.3.0-rc.5': '5e83901c19250240382c1d5e4ecdda490695d63c0592fdc5ed390cc383c37f0a',
    '0.3.0-rc.4': '5e83901c19250240382c1d5e4ecdda490695d63c0592fdc5ed390cc383c37f0a',
    '0.3.0-rc.2': '5e83901c19250240382c1d5e4ecdda490695d63c0592fdc5ed390cc383c37f0a',
    '0.2.2-rc.2': '152b009a77e0b5f846af5a86b25a35346c9aca5f380c82054a35bde722500752',
    '0.2.2-rc.3': '152b009a77e0b5f846af5a86b25a35346c9aca5f380c82054a35bde722500752',
  },
}

/** One attested published state for a package: the audited byte rows this
 * package may present. Attestation requires ALL observed graph roots to carry
 * the SAME digest and that digest to be one reviewed row, so an install can
 * never attest rc.1 bytes in one half and rc.2 bytes in the other. The
 * whole-graph cohort lock separately binds each package's version+integrity
 * to one registered graph, so "some audited row" here never widens an
 * unregistered graph. */
function auditedRows(bytes: Readonly<Record<string, Readonly<Record<string, string>>>>, name: string): ReadonlySet<string> | undefined {
  const rows = bytes[name]
  return rows ? new Set(Object.values(rows)) : undefined
}

// The audited byte maps bind to the audited cohort's exact host version, so
// the renderer identity regex tracks the manifest instead of a hardcoded
// literal that a cohort bump could strand.
// RC3-D01: the renderer id regex covers every audited host version, so an
// rc.3 runtime's renderer rows keep matching after the cohort bump.
const AUDITED_HOST_VERSION_REGEX: string = AUDITED_HOST_VERSIONS_REGEX
export function activeRendererModule(nodeModulesRoot: string, name: string,
  providedSession?: HostAuditSession): { bytes: string; path: string } | undefined {
  const session = providedSession ?? createHostAuditSession()
  const modules = session.realpath(nodeModulesRoot)
  const mapPath = join(modules, '.package-map.json')
  const { records, reachable } = session.memo(`graph:${mapPath}`,
    () => activeGraphRecords(session.readFile(mapPath).toString('utf8')))
  const ids = session.memo(`renderer-ids:${modules}\u0000${name}`, () =>
    [...reachable].filter((id) => id === name || id.startsWith(`${name}@`)))
  if (ids.length !== 1) return undefined
  const id = ids[0]!
  const version = AUDITED_DEFAULT_WORKDIR_BYTES[name] || AUDITED_FOREGROUND_BYTES[name] ? AUDITED_HOST_VERSION_REGEX : undefined
  if (!version || (id !== name && !new RegExp(`^${name.replace('/', '\\/')}@${version}(?:\\(|$)`).test(id))) return undefined
  const url = records[id]?.url
  if (typeof url !== 'string' || (url !== `./${name}` && !url.startsWith('./.pnpm/'))) return undefined
  const root = session.realpath(resolve(modules, url))
  if (!root.startsWith(`${modules}${sep}`)) return undefined
  const manifest = session.readJson(join(root, 'package.json'))
  if (manifest.name !== name || typeof manifest.version !== 'string' || !satisfiesSupportedHostRange(manifest.version)) return undefined
  if (id !== name && manifest.version !== id.slice(name.length + 1).split('(', 1)[0]) return undefined
  const bytesPath = join(root, 'lib', 'index.js')
  const target = session.realpath(bytesPath)
  if (!target.startsWith(`${root}${sep}`) || !session.stat(target).isFile()) return undefined
  return { bytes: session.fileDigest(target), path: target }
}

function activeRendererBytes(nodeModulesRoot: string, name: string, session?: HostAuditSession): string | undefined {
  return activeRendererModule(nodeModulesRoot, name, session)?.bytes
}

function selectedRuntimeRenderer(runtimeRoot: string, name: string, session: HostAuditSession): { bytes: string; path: string } | undefined {
  if (!session.stat(runtimeRoot).isFile()) return activeRendererModule(join(runtimeRoot, 'node_modules'), name, session)
  const index = session.memo(`desktop-index:${runtimeRoot}`, () => readAsarIndex(runtimeRoot))
  const entry = `dsh/node_modules/${name}/lib/index.js`
  try {
    const bytes = session.memo(`desktop-renderer:${runtimeRoot}\0${name}`, () => readAsarFile(runtimeRoot, index, entry))
    return { bytes: createHash('sha256').update(bytes).digest('hex'), path: join(runtimeRoot, 'dsh', 'node_modules', name, 'lib', 'index.js') }
  } catch { return undefined }
}

/** Verify active, reachable producer bytes without reading credentials or
 * accepting historical package-map entries. Missing/ambiguous paths fail
 * closed for the ordinary markerless-test shortcut. */
export function auditedForegroundRenderers(runtimeRoot: string, profileRoot: string,
  providedSession?: HostAuditSession): Array<'bash' | 'pwsh'> {
  const session = providedSession ?? createHostAuditSession()
  const roots = [join(runtimeRoot, 'node_modules'), join(profileRoot, 'node_modules')]
  const checked = (name: string, audited: ReadonlySet<string> | undefined): boolean => {
    const found: string[] = []
    for (const root of roots) {
      try {
        const value = root === roots[0] ? selectedRuntimeRenderer(runtimeRoot, name, session)?.bytes : activeRendererBytes(root, name, session)
        if (value) found.push(value)
      } catch { /* package absent in this half of the active graph */ }
    }
    // One reviewed published state across every observed graph half: all
    // found digests identical AND equal to one audited version row.
    return audited !== undefined && found.length > 0 && found.every((value) => value === found[0] && audited.has(value))
  }
  if (!checked('@deepseek-ai/dsh-shell', auditedRows(AUDITED_FOREGROUND_BYTES, '@deepseek-ai/dsh-shell'))) return []
  return [
    ...(checked('@deepseek-ai/dsh-tool-bash', auditedRows(AUDITED_FOREGROUND_BYTES, '@deepseek-ai/dsh-tool-bash')) ? ['bash' as const] : []),
    ...(checked('@deepseek-ai/dsh-tool-pwsh', auditedRows(AUDITED_FOREGROUND_BYTES, '@deepseek-ai/dsh-tool-pwsh')) ? ['pwsh' as const] : []),
  ]
}

/** Exact active implementation route for call-time omitted-workdir evidence. */
export function auditedDefaultWorkdirHost(runtimeRoot: string, profileRoot: string,
  tool: 'bash' | 'pwsh', providedSession?: HostAuditSession): boolean {
  const session = providedSession ?? createHostAuditSession()
  if (!auditedForegroundRenderers(runtimeRoot, profileRoot, session).includes(tool)) return false
  const names = tool === 'bash'
    ? ['@deepseek-ai/dsh-sandbox-policy', '@deepseek-ai/dsh-sandbox',
      '@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-bash-local']
    : ['@deepseek-ai/dsh-pwsh-local']
  for (const name of [...names, '@deepseek-ai/dsh-working-directory']) {
    const found: string[] = []
    for (const root of [runtimeRoot, profileRoot]) {
      try {
        const digest = root === runtimeRoot ? selectedRuntimeRenderer(runtimeRoot, name, session)?.bytes : activeRendererBytes(join(root, 'node_modules'), name, session)
        if (digest) found.push(digest)
      } catch { /* package absent in this half of the graph */ }
    }
    const audited = auditedRows(AUDITED_DEFAULT_WORKDIR_BYTES, name)
    if (!found.length || !audited || !found.every((digest) => digest === found[0] && audited.has(digest))) return false
  }
  return true
}

/**
 * The active graph alone does not prove which shell service this Agent uses.
 * Match the scoped service's exact constructor to the audited active module,
 * rejecting another provider with the same public service interface/name.
 */
export async function auditedDefaultWorkdirProvider(runtimeRoot: string, profileRoot: string,
  tool: 'bash' | 'pwsh', provider: unknown, policyProvider?: unknown,
  providedSession?: HostAuditSession, workingDirectoryProvider?: unknown): Promise<boolean> {
  const session = providedSession ?? createHostAuditSession()
  if (!auditedDefaultWorkdirHost(runtimeRoot, profileRoot, tool, session)
    || !provider || typeof provider !== 'object') return false
  const matchesActiveClass = async (name: string, exportName: string, value: unknown): Promise<boolean> => {
    if (!value || typeof value !== 'object') return false
    const paths = new Set<string>()
    for (const root of [runtimeRoot, profileRoot]) {
      try {
        const module = root === runtimeRoot ? selectedRuntimeRenderer(runtimeRoot, name, session) : activeRendererModule(join(root, 'node_modules'), name, session)
        if (module && auditedRows(AUDITED_DEFAULT_WORKDIR_BYTES, name)?.has(module.bytes)) paths.add(module.path)
      } catch { /* absent active package in this graph half */ }
    }
    // Two distinct active modules are ambiguous even when their files match.
    if (paths.size !== 1) return false
    try {
      const module = await import(pathToFileURL([...paths][0]!).href) as Record<string, unknown>
      // Cordis returns a scoped traceable proxy for Service instances. Its
      // original symbol yields the active provider fiber's underlying value.
      const original = (value as Record<symbol, unknown>)[Symbol.for('cordis.original')]
      const active = original && typeof original === 'object' ? original : value
      const constructor = module[exportName] as (Function & { prototype: Record<string, unknown> }) | undefined
      if (typeof constructor !== 'function' || (active as { constructor?: unknown }).constructor !== constructor) return false
      // Exact module identity cannot bless instance-level method substitution.
      const methods = ['get', 'ensure', 'serialize',
        ...(exportName === 'WorkingDirectoryService' && typeof constructor.prototype?.host === 'function' ? ['host'] : [])]
      return exportName !== 'WorkingDirectoryService' || methods.every((method) =>
        (active as Record<string, unknown>)[method] === constructor.prototype?.[method])
    } catch { return false }
  }
  const shell = tool === 'bash'
    ? await matchesActiveClass('@deepseek-ai/dsh-bash-sandbox', 'SandboxBashExecutor', provider)
    : await matchesActiveClass('@deepseek-ai/dsh-pwsh-local', 'PwshLocalExecutor', provider)
  return shell && await matchesActiveClass('@deepseek-ai/dsh-working-directory', 'WorkingDirectoryService', workingDirectoryProvider)
    && (tool === 'pwsh'
    || await matchesActiveClass('@deepseek-ai/dsh-sandbox-policy', 'SandboxPolicyService', policyProvider))
}

export interface TargetHostGraph {
  packages: PackageRow[]
  profileGraph: {
    state: 'active_importer' | 'dependency_free_headless'
    manifestSha256?: string
    bundles?: PackageRow[]
  }
}

function pathPresent(path: string): boolean {
  try { lstatSync(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function within(root: string, path: string): boolean {
  return path.startsWith(`${root}${sep}`)
}

/** Same static lookup order as DSH; do not load/normalize/heal a daily profile. */
function packageFromAnchor(anchor: string, name: string): string | undefined {
  for (const directory of createRequire(anchor).resolve.paths(name) ?? []) {
    const candidate = join(directory, name)
    if (pathPresent(candidate)) {
      // A dangling or malformed first entry is not a reason to try a fallback.
      if (!existsSync(join(candidate, 'package.json'))) {
        throw new HostProfileError('target_bundle_unresolved', 'invalid resolver-visible package')
      }
      return realpathSync(candidate)
    }
  }
  return undefined
}

/**
 * Pre-install inspection only. A fresh rc.1 Headless profile can use its two
 * installation-owned bundles without a private importer. Never extend this
 * absence rule to inject or runtime replay, which still call the strict reader.
 */
function readTargetHostGraph(runtimeRoot: string, profileRoot: string): TargetHostGraph {
  const runtime = realpathSync(runtimeRoot)
  const profile = realpathSync(profileRoot)
  const mapPath = join(profile, 'node_modules', '.package-map.json')
  const lockPath = join(profile, 'pnpm-lock.yaml')
  if (pathPresent(mapPath) && pathPresent(lockPath)) {
    return { packages: readActiveHostGraph(runtime, profile), profileGraph: { state: 'active_importer' } }
  }
  if (pathPresent(mapPath) || pathPresent(lockPath)) {
    throw new HostProfileError('active_graph_missing', 'partial profile importer')
  }
  if (pathPresent(join(profile, 'node_modules')) || pathPresent(join(profile, '.dsh-module-fallback'))) {
    throw new HostProfileError('target_profile_unmanaged_modules', 'profile modules exist without an importer')
  }
  const manifestPath = join(profile, 'package.json')
  const manifest = readJsonObject(manifestPath, 'profile_manifest_invalid')
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    const value = manifest[key]
    if (value !== undefined && (!value || typeof value !== 'object' || Object.keys(value).length !== 0 || (Array.isArray(value) && !['bundledDependencies', 'bundleDependencies'].includes(key)))) {
      throw new HostProfileError('target_profile_dependency_uninstalled', 'profile declares dependencies without an importer')
    }
  }
  const dsh = manifest.dsh as { profile?: { bundles?: unknown } } | undefined
  const bundles = dsh?.profile?.bundles
  // rc.2 ships two exact Headless tuples: the classic template and the
  // installation-owned tuple that also carries the web app bundle (which the
  // installation ships anyway). Anything else is not the Headless target.
  const names = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']
  const installationOwned = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless']
  const bundleList = Array.isArray(bundles) ? bundles.map(String) : undefined
  if (!bundleList || (JSON.stringify(bundleList) !== JSON.stringify(names) && JSON.stringify(bundleList) !== JSON.stringify(installationOwned))) {
    throw new HostProfileError('target_profile_bundles_unsupported', 'not the installation-owned Headless bundle tuple')
  }
  const modules = realpathSync(join(runtime, 'node_modules'))
  const mapText = readFileSync(join(modules, '.package-map.json'), 'utf8')
  const lockText = readFileSync(join(runtime, 'pnpm-lock.yaml'), 'utf8')
  const rows = packageRowsFromActiveGraph(mapText, lockText, modules)
  const { records, reachable } = activeGraphRecords(mapText)
  const launcher = realpathSync(join(modules, '@deepseek-ai', 'dsh'))
  const anchor = join(launcher, 'package.json')
  const host = readJsonObject(anchor, 'target_runtime_unsupported')
  // pnpm's hoisted map uses bare package names; the installed manifest and
  // exact mapped realpath below remain authoritative for either key shape.
  const launcherId = [...reachable].filter((id) => id === '@deepseek-ai/dsh' || id.startsWith('@deepseek-ai/dsh@'))
  if (launcherId.length !== 1 || host.name !== '@deepseek-ai/dsh' || host.version !== rows.find((row) => row.name === '@deepseek-ai/dsh')?.version
    || typeof records[launcherId[0]].url !== 'string'
    || realpathSync(resolve(modules, records[launcherId[0]].url as string)) !== launcher || !within(modules, launcher)) {
    throw new HostProfileError('target_runtime_unsupported', 'launcher differs from the active runtime importer')
  }
  const bundleRows = names.map((name): PackageRow => {
    const packageRoot = packageFromAnchor(anchor, name)
    const ids = [...reachable].filter((id) => id === name || id.startsWith(`${name}@`))
    if (!packageRoot || !within(modules, packageRoot) || ids.length !== 1) {
      throw new HostProfileError('target_bundle_unresolved', 'bundle is not uniquely installation-owned')
    }
    const record = records[ids[0]]
    if (typeof record.url !== 'string' || realpathSync(resolve(modules, record.url)) !== packageRoot) {
      throw new HostProfileError('target_bundle_origin_mismatch', 'bundle differs from active runtime mapping')
    }
    const installed = readJsonObject(join(packageRoot, 'package.json'), 'target_bundle_invalid')
    const bundle = installed.dsh as { bundle?: { patch?: unknown } } | undefined
    const patch = bundle?.bundle?.patch
    const locked = packageRowsFromPnpmLock(lockText, [name])
      .filter((row) => row.version === host.version && row.integrity)
    if (installed.name !== name || installed.version !== host.version || locked.length !== 1
      || (ids[0] !== name && ids[0].split('(', 1)[0] !== `${name}@${host.version}`)
      || typeof patch !== 'string' || isAbsolute(patch) || !within(packageRoot, realpathSync(resolve(packageRoot, patch)))
      || !statSync(resolve(packageRoot, patch)).isFile()) {
      throw new HostProfileError('target_bundle_invalid', 'bundle identity or patch is not installation-owned')
    }
    return locked[0]
  })
  // A parent module fallback is optional before first boot. If one is visible,
  // it must point at the same installed packages; never trust a foreign shadow.
  for (const name of [...CRITICAL_NAMES, ...names]) {
    const visible = packageFromAnchor(manifestPath, name)
    if (!visible) continue
    const ids = [...reachable].filter((id) => id === name || id.startsWith(`${name}@`))
    if (ids.length !== 1 || typeof records[ids[0]].url !== 'string'
      || !within(modules, visible) || realpathSync(resolve(modules, records[ids[0]].url as string)) !== visible) {
      throw new HostProfileError('target_profile_module_shadow', 'profile lookup differs from the audited installation')
    }
  }
  return {
    packages: rows,
    profileGraph: {
      state: 'dependency_free_headless',
      manifestSha256: createHash('sha256').update(readFileSync(manifestPath)).digest('hex'),
      bundles: bundleRows,
    },
  }
}

/** The pre-install path consumes the same qualified identities and byte/route
 * audit as active-profile entries; structural discovery grants no authority. */
export function inspectTargetHostGraph(runtime: string, profile: string, trust?: HostRebindTrust): TargetHostGraph {
  const target = readTargetHostGraph(runtime, profile)
  const evaluation = evaluateConfiguredHostLock(target.packages, {
    platform: process.platform === 'win32' ? 'windows' : 'posix',
    ...(target.profileGraph.state === 'dependency_free_headless' ? { profileKind: 'headless' as const } : {}),
  }, trust ? JSON.stringify(trust) : undefined, profile)
  // RC3-D01: version-selected default expectations for the pre-install lane.
  const launcherVersion = target.packages.find((row) => row.name === '@deepseek-ai/dsh')?.version
  const expectations = trust ? auditedRoots(trust) : auditedManifestFor(launcherVersion).packages as unknown as readonly AuditedPackageExpectation[]
  if (trust?.probeGraph) verifyCliProbeGraph(runtime, profile, trust)
  if (evaluation.status !== 'supported' || !auditedHostImplementation(runtime, profile, undefined, expectations, undefined, undefined, Boolean(trust))) {
    throw new HostProfileError('target_runtime_unsupported', 'pre-install target fails host qualification or byte/route audit')
  }
  return target
}
export async function prepareTargetHostTrust(runtime: string, profile: string, fetcher: typeof fetch = fetch): Promise<HostRebindTrust> {
  return acquireHostTrust(readTargetHostGraph(runtime, profile).packages, fetcher, {
    profileRoot: profile, ...createCliProbeResolver(runtime, profile),
  })
}

/** Read and validate the actual runtime graph plus the installed profile plugin. */
export function resolveActiveProfileHostLock(
  runtimeRoot: string,
  profileRoot: string,
  expectedPluginVersion: string,
  providedTrust?: HostRebindTrust,
  readManagedTrust = false,
): ActiveProfileHostLock {
  const runtime = resolve(runtimeRoot)
  const profile = resolve(profileRoot)
  // An explicit online rebind is the only way to issue a new receipt.
  // Subsequent CLI readbacks must recheck that same receipt and graph,
  // including before launching the signed Desktop dump carrier.
  if (readManagedTrust && !providedTrust) {
    const { managedConfig } = inspectPatchBoundary(profile)
    if (managedConfig && 'hostLockTrust' in managedConfig) {
      if (managedConfig.hostLockRuntimeRoot !== runtime || managedConfig.hostLockProfileRoot !== profile
        || typeof managedConfig.hostLockTrust !== 'string') {
        throw new HostProfileError('host_lock_readback_mismatch', 'managed rebind roots or trust description differ')
      }
      providedTrust = parseHostTrust(managedConfig.hostLockTrust, profile)
    }
  }
  // Desktop identity comes first: the Desktop-owned profile carries the Web
  // app bundle too, so any bundle-based inference would misidentify it.
  const desktopCheckManifestPath = join(profile, 'package.json')
  if (existsSync(desktopCheckManifestPath)) {
    const manifest = readJsonObject(desktopCheckManifestPath, 'profile_manifest_invalid')
    if (manifest.name === DESKTOP_PROFILE_PACKAGE_NAME) {
      return resolveDesktopProfileHostLock(runtimeRoot, profileRoot, expectedPluginVersion, providedTrust)
    }
  }
  const lockPath = join(runtime, 'pnpm-lock.yaml')
  const mapPath = join(runtime, 'node_modules', '.package-map.json')
  const profileManifestPath = join(profile, 'package.json')
  const pluginManifestPath = join(profile, 'node_modules', 'dsh-completion-guard', 'package.json')
  const profileLockPath = join(profile, 'pnpm-lock.yaml')
  const profileMapPath = join(profile, 'node_modules', '.package-map.json')
  for (const path of [lockPath, mapPath, profileLockPath, profileMapPath, profileManifestPath, pluginManifestPath]) {
    if (!existsSync(path)) throw new HostProfileError('active_graph_missing', `required active graph file is missing: ${path}`)
  }
  const session = createHostAuditSession()
  const trust = providedTrust ? qualifyHostTrust(providedTrust, profile) : undefined
  const profileManifest = readJsonObject(profileManifestPath, 'profile_manifest_invalid')
  const installedPlugin = readJsonObject(pluginManifestPath, 'installed_plugin_invalid')
  const dependencies = profileManifest.dependencies
  const profileConfig = profileManifest.dsh && typeof profileManifest.dsh === 'object'
    ? (profileManifest.dsh as Record<string, unknown>).profile
    : undefined
  const bundles = profileConfig && typeof profileConfig === 'object' ? (profileConfig as Record<string, unknown>).bundles : undefined
  if (!dependencies || typeof dependencies !== 'object'
    || typeof (dependencies as Record<string, unknown>)['dsh-completion-guard'] !== 'string'
    || !Array.isArray(bundles) || !bundles.includes('dsh-completion-guard')) {
    throw new HostProfileError('profile_plugin_unbound', 'profile does not bind the dsh-completion-guard dependency and bundle')
  }
  if (installedPlugin.name !== 'dsh-completion-guard' || installedPlugin.version !== expectedPluginVersion) {
    throw new HostProfileError('profile_plugin_version_mismatch', 'installed profile plugin identity does not match the generator version')
  }
  // Profile identity: the official Desktop name wins (its bundle list also
  // contains the web app, so web markers must never shadow it) and is
  // dispatched to the dedicated Desktop resolver above, so it never reaches
  // the CLI-managed inference here. The headless marker beats web markers
  // because the rc.2 installation-owned headless tuple carries the web app
  // too; dshmarket/web-app then mean web for the non-Desktop profiles.
  const bundleList = Array.isArray(bundles) ? bundles.map(String) : []
  const isDesktopProfile = profileManifest.name === DESKTOP_PROFILE_PACKAGE_NAME
  const profileKind: HostProfileKind = isDesktopProfile
    ? 'desktop'
    : bundleList.includes('@deepseek-ai/dsh-headless')
      ? 'headless'
      : bundleList.includes('@deepseek-ai/dsh-web-app') || bundleList.includes('dshmarket') ? 'web' : 'headless'
  const platform: HostPlatform = process.platform === 'win32' ? 'windows' : 'posix'
  const evaluation = evaluateActiveHostLock(runtime, profile, { platform, profileKind }, session, trust ? JSON.stringify(trust) : undefined)
  if (evaluation.status !== 'supported') {
    if (trust && evaluation.reasonCode === 'host_lock_integrity_mismatch') {
      const launchers = evaluation.packages.filter(row => row.name === '@deepseek-ai/dsh')
      const prior = trust.packages.find(row => row.name === '@deepseek-ai/dsh')
      if (launchers.length === 1 && prior && prior.version !== launchers[0].version) {
        throw new HostProfileError('host_lock_version_mismatch', 'the saved receipt belongs to another launcher version')
      }
    }
    throw new HostProfileError(evaluation.reasonCode === 'host_lock_installed_graph_drift' ? 'host_implementation_bytes_mismatch' : evaluation.reasonCode ?? 'active_graph_unavailable',
      evaluation.reasonCode === 'host_lock_installed_graph_drift' ? 'reachable host modules differ from the qualified published implementation' : 'active runtime graph does not match the supported host manifest')
  }
  return { evaluation, runtimeRoot: runtime, profileRoot: profile, pluginVersion: expectedPluginVersion, platform, profileKind, ...(trust ? { trust } : {}) }
}

function asarRowsWithIntegrity(runtime: DesktopAppRuntime, source: readonly { name: string; version: string; integrity: string }[]): PackageRow[] {
  // The asar manifest declares name+version only; the integrity bound into
  // the evaluation is the ACQUIRED registry identity for exactly that
  // name@version — a row the acquisition never qualified fails closed.
  const byName = new Map(source.map((row) => [row.name, row]))
  return runtime.rows.map((row) => {
    const qualified = byName.get(row.name)
    if (!qualified || qualified.version !== row.version) {
      throw new HostProfileError('desktop_runtime_unqualified', `the app runtime row ${row.name}@${row.version} has no acquired registry identity`)
    }
    return { name: row.name, version: row.version, integrity: qualified.integrity }
  })
}

function desktopProfileRows(profileRoot: string, carrierPnpm: string, session?: HostAuditSession): PackageRow[] {
  // When the app's plugin manager has installed plugins, the profile half of
  // the graph is a real importer; read it with the strict standard reader.
  // A dependency-free desktop profile contributes no rows of its own.
  const auditSession = session ?? createHostAuditSession()
  const lockPath = join(profileRoot, 'pnpm-lock.yaml')
  const layout = desktopProfileLayout(profileRoot, auditSession, carrierPnpm)
  if (!layout && !existsSync(lockPath)) return []
  if (!layout || !existsSync(lockPath)) throw new HostProfileError('active_graph_missing', 'partial desktop profile importer')
  const graph = layout.graph
  return packageRowsFromGraph(graph.records, graph.reachable, auditSession.readFile(lockPath).toString('utf8'), join(profileRoot, 'node_modules'), auditSession)
}

function desktopProfileLayout(profile: string, session: HostAuditSession, carrierPnpm: string):
  { graph: DependencyAuditGraph; identityPath: string; kind: string } | undefined {
  return session.memo(`desktop-profile-layout:${profile}\0${carrierPnpm}`, () => {
    const modules = join(profile, 'node_modules'), mapPath = join(modules, '.package-map.json')
    if (session.exists(mapPath)) {
      const parsed = activeGraphRecords(session.readFile(mapPath).toString('utf8'))
      return { graph: { ...parsed, modules: session.realpath(modules), packages: new Map() }, identityPath: mapPath, kind: 'package-map' }
    }
    const metadataPath = join(modules, '.modules.yaml')
    if (!session.exists(metadataPath)) return undefined
    try {
      return { graph: desktopHoistedProfileGraph(profile, session, carrierPnpm), identityPath: metadataPath, kind: `pnpm-${carrierPnpm}-hoisted` }
    } catch {
      throw new HostProfileError('active_graph_invalid', 'Desktop physical importer index does not match its installed tree')
    }
  })
}

/** Complete Desktop composition: the official app bundle is the runtime half,
 * the Desktop-managed profile is the profile half. No structural discovery
 * grants authority — the installed asar bytes are verified against the same
 * qualification chain a CLI graph rebind uses. */
export function resolveDesktopProfileHostLock(
  appAsarPath: string,
  profileRoot: string,
  expectedPluginVersion: string,
  providedTrust?: HostRebindTrust,
): ActiveProfileHostLock {
  const profile = resolve(profileRoot)
  const runtime = readDesktopAppRuntime(appAsarPath)
  const trust = providedTrust ? qualifyHostTrust(providedTrust, profile) : undefined
  verifyDesktopPluginIdentity(profile, expectedPluginVersion)
  const evaluation = reevaluateDesktopCoreLock(appAsarPath, profileRoot, trust)
  if (evaluation.status !== 'supported') throw new HostProfileError('host_implementation_bytes_mismatch',
    'the Desktop graph does not match the qualified published implementation')
  writeDesktopRuntimeReceipt(profile, runtime)
  return { evaluation, runtimeRoot: runtime.asarRealpath, profileRoot: profile, pluginVersion: expectedPluginVersion, platform: process.platform === 'win32' ? 'windows' : 'posix', profileKind: 'desktop', ...(trust ? { trust } : {}) }
}

/** An active Desktop lock requires a real installed Guard importer. The
 * dependency-free application-owned profile has its own preinstall path. */
function verifyDesktopPluginIdentity(profileRoot: string, expectedPluginVersion: string): void {
  const importerMap = join(profileRoot, 'node_modules', '.package-map.json')
  if (!existsSync(importerMap) && !existsSync(join(profileRoot, 'node_modules', '.modules.yaml'))) {
    throw new HostProfileError('profile_plugin_unbound', 'the desktop profile has no installed plugin importer')
  }
  const profile = readJsonObject(join(profileRoot, 'package.json'), 'profile_manifest_invalid')
  const dsh = profile.dsh && typeof profile.dsh === 'object' ? profile.dsh as Record<string, unknown> : {}
  const settings = dsh.profile && typeof dsh.profile === 'object' ? dsh.profile as Record<string, unknown> : {}
  const bundles = Array.isArray(settings.bundles) ? settings.bundles : []
  const dependencies = profile.dependencies && typeof profile.dependencies === 'object' ? profile.dependencies as Record<string, unknown> : {}
  // The Desktop identity requires the official bundle tuple bound to the
  // installed plugin. Third-party profile plugins such as dshmarket are
  // ordinary profile imports: their package name neither conflicts with the
  // Desktop tuple nor grants any trust — graph, byte and route audits still
  // cover everything they introduce.
  if (profile.name !== DESKTOP_PROFILE_PACKAGE_NAME || typeof dependencies['dsh-completion-guard'] !== 'string'
    || !bundles.includes('dsh-completion-guard') || !bundles.includes('@deepseek-ai/dsh-base')
    || !bundles.includes('@deepseek-ai/dsh-web-app') || bundles.includes('@deepseek-ai/dsh-headless')) {
    throw new HostProfileError('profile_plugin_unbound', 'the desktop profile does not bind the installed plugin and official bundles')
  }
  const pluginManifestPath = join(profileRoot, 'node_modules', 'dsh-completion-guard', 'package.json')
  if (!existsSync(pluginManifestPath)) {
    throw new HostProfileError('profile_plugin_unbound', 'the desktop profile importer does not carry the dsh-completion-guard plugin')
  }
  const installedPlugin = readJsonObject(pluginManifestPath, 'installed_plugin_invalid')
  if (installedPlugin.name !== 'dsh-completion-guard' || installedPlugin.version !== expectedPluginVersion) {
    throw new HostProfileError('profile_plugin_version_mismatch', 'installed profile plugin identity does not match the generator version')
  }
}

/** One desktop evaluation: graph readback (app rows + profile importer rows),
 * qualification, and the installed-byte audit. Shared by inject and every
 * fresh runtime revalidation, so both compute the same digest. */
function reevaluateDesktopCoreLock(appAsarPath: string, profileRoot: string,
  trust: HostRebindTrust | undefined): HostLockEvaluation {
  const profile = resolve(profileRoot)
  const session = createHostAuditSession()
  // CG-083-PERF03: ONE operation-scoped audit session for the whole desktop
  // validation — runtime identity, byte audit, archive graph, physical layout
  // and renderer audit share the same memoized asar index/bytes/digests. The
  // session dies with this validation; no result crosses an entry boundary.
  const runtime = readDesktopAppRuntime(appAsarPath, session)
  const executable = session.memo('carrier:' + runtime.asarRealpath + ':' + runtime.headerSha256,
    () => verifyDesktopCarrier(runtime.asarRealpath, runtime.headerSha256))
  const pluginManifestPath = join(profile, 'node_modules', 'dsh-completion-guard', 'package.json')
  const installedPlugin = session.readJson(pluginManifestPath)
  verifyDesktopPluginIdentity(profile, String(installedPlugin.version))
  const profileRows = desktopProfileRows(profile, runtime.metadata.pnpm, session)
  const runtimeRows = asarRowsWithIntegrity(runtime, trust ? auditedRoots(trust) : cohortIntegrityRows(runtime))
  const runtimeKeys = new Set(runtimeRows.map((row) => `${row.name}\u0000${row.version ?? ''}\u0000${row.integrity ?? ''}`))
  const rows = [...runtimeRows, ...profileRows.filter((row) => !runtimeKeys.has(`${row.name}\u0000${row.version ?? ''}\u0000${row.integrity ?? ''}`))]
  const platform: HostPlatform = process.platform === 'win32' ? 'windows' : 'posix'
  const evaluation = evaluateConfiguredHostLock(rows, { platform, profileKind: 'desktop' }, trust ? JSON.stringify(trust) : undefined, profile)
  if (evaluation.status !== 'supported') return evaluation
  // RC3-D01: the default expectations follow the ACTUAL runtime version, so
  // an rc.3 app is audited against the rc.3 audited manifest instead of
  // failing desktop_runtime_unqualified on the rc.2 pin.
  const expectations = trust ? auditedRoots(trust) : auditedManifestFor(runtime.runtimeVersion).packages as unknown as readonly AuditedPackageExpectation[]
  if (!auditDesktopInstalledImplementation(runtime.asarRealpath, expectations, session, trust, runtime.headerSha256)) {
    return { ...evaluation, status: 'unsupported', goalAvailable: false, reasonCode: 'host_lock_installed_graph_drift' }
  }
  const archiveGraph = desktopDependencyGraph(runtime.asarRealpath, expectations, session, trust?.probeDependencies)
  const layout = desktopProfileLayout(profile, session, runtime.metadata.pnpm)!
  if (!auditedHostImplementation(join(runtime.asarRealpath, 'dsh'), profile, archiveGraph.session, expectations, archiveGraph.graph, layout.graph, Boolean(trust))) {
    return { ...evaluation, status: 'unsupported', goalAvailable: false, reasonCode: 'host_lock_installed_graph_drift' }
  }
  // Runtime and profile identity must survive fresh validation: a changed app
  // header, metadata, manifest, archive path or profile is a different lock.
  const profileManifest = session.fileDigest(join(profile, 'package.json'))
  const digest = createHash('sha256').update('dsh.desktop-core-host/v1\0')
    .update(evaluation.digest).update('\0').update(runtime.asarRealpath).update('\0')
    .update(runtime.headerSha256).update('\0').update(runtime.manifestSha256).update('\0')
    .update(runtime.metadataSha256).update('\0').update(executable).update('\0').update(session.fileDigest(executable)).update('\0')
    .update(runtime.distributionQualificationSha256 ? `dsh.desktop-distribution/v1\0${runtime.distributionQualificationSha256}\0` : '')
    .update(profile).update('\0').update(profileManifest).update('\0')
    .update(session.fileDigest(pluginManifestPath)).update('\0')
    .update(layout.kind).update('\0').update(session.fileDigest(layout.identityPath)).update('\0')
    .update(session.fileDigest(join(profile, 'pnpm-lock.yaml'))).digest('hex')
  const audited = auditedForegroundRenderers(runtime.asarRealpath, profile, session)
  return audited.length ? { ...evaluation, auditedForegroundRenderers: audited,
    digest: createHash('sha256').update(`dsh.core-host-renderer/v1\0${digest}\0${audited.join(',')}`).digest('hex') } : { ...evaluation, digest }
}

/** The audited cohort rows, used as the registry-derived expectation source
 * when no operator trust is supplied. A runtime row whose version the audited
 * cohort never registered cannot be attested this way and fails closed. */
function cohortIntegrityRows(runtime: DesktopAppRuntime): Array<{ name: string; version: string; integrity: string }> {
  // RC3-D01: select the audited manifest by the runtime's own version. An
  // rc.3 app matches the rc.3 audited rows; an unaudited version keeps the
  // fail-closed refusal (no manifest registered for it).
  if (!hasAuditedManifest(runtime.runtimeVersion)) {
    throw new HostProfileError('desktop_runtime_unqualified', `the app runtime version ${runtime.runtimeVersion} has no audited cohort manifest; acquire registry trust to qualify it`)
  }
  const manifest = auditedManifestFor(runtime.runtimeVersion)
  const auditRows = new Map(manifest.packages.map((row) => [row.name as string, row as unknown as { name: string; version: string; integrity: string }]))
  return runtime.rows.map((row) => {
    const audited = auditRows.get(row.name)
    if (!audited || audited.version !== row.version) {
      throw new HostProfileError('desktop_runtime_unqualified', `the app runtime row ${row.name}@${row.version} is not the audited cohort identity; acquire registry trust to qualify it`)
    }
    return audited
  })
}

/** Desktop pre-install inspection: the Desktop-owned dependency-free profile
 * plus the official app bundle, evaluated and byte-audited like any target. */
export function inspectDesktopTargetGraph(appAsarPath: string, profileRoot: string, trust?: HostRebindTrust): { packages: PackageRow[]; runtime: DesktopAppRuntime; profileGraph: { state: 'dependency_free_desktop'; manifestSha256: string; bundles: string[] } } {
  const target = readDesktopTargetGraph(appAsarPath, profileRoot)
  const audit = createHostAuditSession()
  audit.memo('carrier:' + target.runtime.asarRealpath + ':' + target.runtime.headerSha256,
    () => verifyDesktopCarrier(target.runtime.asarRealpath, target.runtime.headerSha256))
  const runtimeRows = asarRowsWithIntegrity(target.runtime, trust ? auditedRoots(trust) : cohortIntegrityRows(target.runtime))
  const evaluation = evaluateConfiguredHostLock(runtimeRows, {
    platform: process.platform === 'win32' ? 'windows' : 'posix',
    profileKind: 'desktop',
  }, trust ? JSON.stringify(trust) : undefined, profileRoot)
  // RC3-D01: preflight's default expectations follow the target runtime's
  // version; an rc.3 app is audited against the rc.3 audited manifest.
  const expectations = trust ? auditedRoots(trust) : auditedManifestFor(target.runtime.runtimeVersion).packages as unknown as readonly AuditedPackageExpectation[]
  if (evaluation.status !== 'supported' || !auditDesktopInstalledImplementation(target.runtime.asarRealpath, expectations, audit, trust, target.runtime.headerSha256)) {
    throw new HostProfileError('target_runtime_unsupported', 'desktop pre-install target fails host qualification or byte audit')
  }
  const archiveGraph = desktopDependencyGraph(target.runtime.asarRealpath, expectations, undefined, trust?.probeDependencies)
  if (!auditedHostImplementation(join(target.runtime.asarRealpath, 'dsh'), resolve(profileRoot), archiveGraph.session, expectations, archiveGraph.graph, undefined, Boolean(trust))) {
    throw new HostProfileError('target_runtime_unsupported', 'desktop pre-install target fails dependency route audit')
  }
  return { packages: runtimeRows, runtime: target.runtime, profileGraph: target.profileGraph }
}

/** Fresh runtime readback for an injected desktop lock: the same evaluation
 * chain the inject path used, so the digest the runtime compares against its
 * injected expectation is computed identically. */
export function revalidateDesktopCoreLock(appAsarPath: string, profileRoot: string,
  expected: HostLockEvaluation, trustText?: string): HostLockEvaluation {
  void expected
  const trust = trustText ? parseHostTrust(trustText, resolve(profileRoot)) : undefined
  return reevaluateDesktopCoreLock(appAsarPath, profileRoot, trust)
}

/** Registry acquisition for the Desktop graph: the app manifest pins exact
 * versions; the INTEGRITY comes from the registry metadata for exactly that
 * name@version, and the archive bytes are verified by the same acquisition
 * and host-contract probe a CLI rebind uses. */
export async function prepareDesktopHostTrust(appAsarPath: string, profileRoot: string,
  fetcher: typeof fetch = fetch): Promise<HostRebindTrust> {
  const session = createHostAuditSession()
  const runtime = readDesktopAppRuntime(appAsarPath, session)
  if (runtime.distributionQualificationSha256) verifyDesktopCarrier(runtime.asarRealpath, runtime.headerSha256)
  const deadline = AbortSignal.timeout(HOST_TRUST_DURATION_MS)
  const integrityCache = new Map<string, Promise<string>>()
  const integrityFor = (name: string, version: string): Promise<string> => {
    const key = `${name}@${version}`
    let value = integrityCache.get(key)
    if (!value) {
      value = desktopDependencyIntegrity(name, version, fetcher, deadline)
      integrityCache.set(key, value)
    }
    return value
  }
  const qualified = await mapRegistryRows(runtime.rows, async row => {
    if (!row.version) throw new HostTrustError('host_trust_identity_invalid')
    return { name: row.name, version: row.version, integrity: await integrityFor(row.name, row.version) }
  })
  return acquireHostTrust(qualified, fetcher, {
    profileRoot, signal: deadline,
    rootInstance: row => row.name,
    ...(runtime.distributionQualificationSha256 ? { signedDesktop: routes => {
      verifyDesktopLockstep(runtime.asarRealpath, { routes, version: runtime.hostVersion, headerSha256: runtime.headerSha256 }, session)
      return runtime.headerSha256
    } } : {}),
    dependencyIdentity: async (name, importer, _signal, importerIdentity) => {
      const identity = readDesktopProbeDependency(appAsarPath, name, session, importer,
        importerIdentity.instanceId, importerIdentity.version)
      if (!identity.version) throw new HostTrustError('host_trust_identity_invalid')
      return { ...identity, integrity: await integrityFor(identity.name, identity.version) }
    },
  })
}

/** The trusted registry SRI for one exact name@version read from the app
 * graph. The registry metadata must agree with the graph identity on both
 * fields before its dist.integrity is accepted; a missing or mismatching
 * identity fails closed instead of relaxing the integrity requirement. */
async function desktopDependencyIntegrity(name: string, version: string,
  fetcher: typeof fetch, deadline: AbortSignal): Promise<string> {
  const detail = `package ${name}@${version}: metadata request failed`
  const { response, signal } = await registryRequest(fetcher,
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, detail, deadline)
  const metadata = parseRegistryMetadata(await readBoundedResponse(response, 4 * 1024 * 1024, 'host_trust_registry_metadata_too_large', signal, detail), detail)
  const integrity = metadata.dist?.integrity
  if (metadata.name !== name || metadata.version !== version || typeof integrity !== 'string') {
    throw new HostTrustError('host_trust_registry_identity_mismatch')
  }
  return integrity
}

function readJsonObject(path: string, code: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // The bounded code below is the public diagnostic; parser details may
    // include paths or implementation-specific text and are not propagated.
  }
  throw new HostProfileError(code, `invalid JSON object: ${path}`)
}

function yamlQuote(value: string): string {
  return JSON.stringify(value)
}

function renderManagedPatch(
  rows: readonly PackageRow[],
  platform: HostPlatform,
  profileKind: HostProfileKind,
  activation?: PatchActivation,
  runtimeRoot?: string,
  profileRoot?: string,
  trust?: HostRebindTrust,
  desktopDigest?: string,
): string {
  const lines = [HOST_LOCK_MARKER_BEGIN, '- id: context-guard', '  name: dsh-completion-guard', '  config:']
  lines.push('    hostLockPolicy: "dsh-core/v1"')
  if (runtimeRoot) lines.push(`    hostLockRuntimeRoot: ${yamlQuote(runtimeRoot)}`)
  if (profileRoot) lines.push(`    hostLockProfileRoot: ${yamlQuote(profileRoot)}`)
  if (activation !== undefined) lines.push(`    activation: ${typeof activation === 'string' ? yamlQuote(activation) : `!!js ${yamlQuote(activation.__jsExpr)}`}`)
  lines.push(`    hostLockPlatform: ${yamlQuote(platform)}`)
  lines.push(`    hostLockProfile: ${yamlQuote(profileKind)}`)
  if (trust) lines.push(`    hostLockTrust: ${yamlQuote(JSON.stringify(trust))}`)
  if (profileKind === 'desktop' && desktopDigest) lines.push(`    hostLockDesktopDigest: ${yamlQuote(desktopDigest)}`)
  lines.push('    hostLockPackages:')
  for (const row of rows) {
    lines.push(`      - name: ${yamlQuote(row.name)}`)
    lines.push(`        version: ${yamlQuote(row.version ?? '')}`)
    lines.push(`        integrity: ${yamlQuote(row.integrity ?? '')}`)
  }
  lines.push(HOST_LOCK_MARKER_END)
  return `${lines.join('\n')}\n`
}

function stripManagedPatch(text: string): { base: string; prior?: string } {
  const begin = text.indexOf(HOST_LOCK_MARKER_BEGIN)
  const end = text.indexOf(HOST_LOCK_MARKER_END)
  if (begin < 0 && end < 0) return { base: text }
  if (begin < 0 || end < begin || text.indexOf(HOST_LOCK_MARKER_BEGIN, begin + 1) >= 0 || text.indexOf(HOST_LOCK_MARKER_END, end + 1) >= 0) {
    throw new HostProfileError('profile_patch_marker_invalid', 'managed host-lock marker is missing or duplicated')
  }
  const markerLines = text.split(/\r?\n/).filter((line) => line.includes(HOST_LOCK_MARKER_BEGIN) || line.includes(HOST_LOCK_MARKER_END))
  if (markerLines.length !== 2 || markerLines[0] !== HOST_LOCK_MARKER_BEGIN || markerLines[1] !== HOST_LOCK_MARKER_END) {
    throw new HostProfileError('profile_patch_marker_invalid', 'managed host-lock markers must be standalone lines')
  }
  const after = end + HOST_LOCK_MARKER_END.length
  const prior = text.slice(begin, after)
  return { base: `${text.slice(0, begin).trimEnd()}\n${text.slice(after).trimStart()}`, prior }
}

/** Preserve template comments while replacing a sole top-level `[]` sentinel. */
function normalizeEmptyPatchBase(text: string): string {
  const lines = text.split(/\r?\n/)
  const meaningful = lines.flatMap((line, index) => {
    const trimmed = line.trim()
    return trimmed && !trimmed.startsWith('#') ? [index] : []
  })
  if (meaningful.length !== 1 || lines[meaningful[0]].trim() !== '[]') return text
  return lines.filter((_line, index) => index !== meaningful[0]).join('\n')
}

type PatchEntry = Record<string, unknown>
type PatchExpression = { __jsExpr: string }
type PatchActivation = string | PatchExpression

// Match the official include's entryListSchema: !!js is data here, never code.
// Build this extension only for the explicit inject operation.
function parseProfilePatch(text: string): PatchEntry[] {
  if (text.split(/\r?\n/).every((line) => !line.trim() || line.trimStart().startsWith('#'))) return []
  let parsed: unknown
  try {
    const schema = JSON_SCHEMA.extend(new Type('tag:yaml.org,2002:js', {
      kind: 'scalar', resolve: (data) => typeof data === 'string',
      construct: (data) => ({ __jsExpr: data }),
    }))
    parsed = loadYaml(text, { schema })
  } catch {
    throw new HostProfileError('profile_patch_syntax_invalid', 'profile patch syntax is invalid; profile left unchanged')
  }
  // Missing/empty/comment-only patch files are the existing fresh-profile case.
  if (parsed === undefined) return []
  if (!Array.isArray(parsed) || parsed.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new HostProfileError('profile_patch_shape_invalid', 'profile patch must be an array of mappings; profile left unchanged')
  }
  return parsed as PatchEntry[]
}

function patchFormatError(): never {
  throw new HostProfileError('profile_patch_format_unsupported', 'profile patch cannot be injected without changing user entries; profile left unchanged')
}

function activationFromEntries(rows: readonly PatchEntry[], managed = false): PatchActivation | undefined {
  const targets = rows.filter((row) => row.id === 'context-guard' &&
    !(Object.keys(row).length === 2 && typeof row.disabled === 'boolean'))
  if (targets.length > 1) throw new HostProfileError('profile_patch_duplicate_target', 'multiple unmanaged context-guard configurations are ambiguous')
  const target = targets[0]
  if (!target) return undefined
  if (target.name !== undefined && target.name !== 'dsh-completion-guard') throw new HostProfileError('profile_patch_name_mismatch', 'context-guard patch targets a different package')
  if (target.config === undefined) return undefined
  if (!target.config || typeof target.config !== 'object' || Array.isArray(target.config)) return patchFormatError()
  const config = target.config as Record<string, unknown>
  if (!managed && 'hostLockPackages' in config) throw new HostProfileError('profile_patch_unmanaged_host_lock', 'unmanaged hostLockPackages must be removed before managed injection')
  const activation = config.activation
  if (activation === undefined || typeof activation === 'string') return activation
  if (activation && typeof activation === 'object' && Object.keys(activation).length === 1 &&
    typeof (activation as PatchExpression).__jsExpr === 'string') return activation as PatchExpression
  return patchFormatError()
}

function managedPatchEntry(input: ActiveProfileHostLock, activation?: PatchActivation): PatchEntry {
  return { id: 'context-guard', name: 'dsh-completion-guard', config: {
    hostLockPolicy: 'dsh-core/v1', hostLockRuntimeRoot: input.runtimeRoot, hostLockProfileRoot: input.profileRoot,
    ...(activation !== undefined ? { activation } : {}), hostLockPlatform: input.platform, hostLockProfile: input.profileKind,
    ...(input.trust ? { hostLockTrust: JSON.stringify(input.trust) } : {}),
    ...(input.profileKind === 'desktop' ? { hostLockDesktopDigest: input.evaluation.digest } : {}),
    hostLockPackages: input.evaluation.packages.filter((row) => row.version && row.integrity).map((row) => ({ name: row.name, version: row.version, integrity: row.integrity })),
  } }
}

/** Validate the same managed boundary before either install or injection. */
function inspectPatchBoundary(profileRoot: string) {
  const patchPath = join(profileRoot, 'cordis.patch.yml')
  const original = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const allRows = parseProfilePatch(original)
  const stripped = stripManagedPatch(original)
  const base = normalizeEmptyPatchBase(stripped.base)
  const rows = parseProfilePatch(base)
  const flow = base.split(/\r?\n/).find((line) => line.trim() && !line.trimStart().startsWith('#'))?.trimStart().startsWith('[') === true
  let priorActivation: PatchActivation | undefined
  let managedConfig: Record<string, unknown> | undefined
  if (stripped.prior) {
    const body = stripped.prior.split(/\r?\n/).slice(1, -1).join('\n').trim()
    const prior = flow ? parseProfilePatch(`[${body.replace(/^,/, '')}]`) : parseProfilePatch(body)
    const config = prior[0]?.config as Record<string, unknown> | undefined
    if (prior.length !== 1 || prior[0].id !== 'context-guard' || prior[0].name !== 'dsh-completion-guard' ||
      !config || config.hostLockPolicy !== 'dsh-core/v1' || !Array.isArray(config.hostLockPackages)) patchFormatError()
    if (!isDeepStrictEqual(allRows, [...rows, ...prior])) patchFormatError()
    managedConfig = config
    priorActivation = activationFromEntries(prior, true)
  }
  const activation = activationFromEntries(rows) ?? priorActivation
  return { patchPath, base, rows, flow, activation, managedConfig, managed: Boolean(stripped.prior) }
}

/** Read-only pre-install boundary check, independent of host/network state. */
export function inspectProfileHostLockPatch(profileRoot: string): { managed: boolean; unmanagedEntries: number } {
  if (!statSync(realpathSync(profileRoot)).isDirectory()) throw new HostProfileError('profile_root_invalid', 'profile root must be an existing directory')
  const result = inspectPatchBoundary(profileRoot)
  return { managed: result.managed, unmanagedEntries: result.rows.length }
}

/** Atomically inject a repeatable managed patch into the selected profile only. */
export function injectActiveProfileHostLock(input: ActiveProfileHostLock): string {
  if (input.evaluation.status !== 'supported') throw new HostProfileError('profile_host_lock_unsupported',
    'an unsupported host cannot replace the managed lock')
  const { patchPath, base, rows, flow, activation } = inspectPatchBoundary(input.profileRoot)
  const entry = managedPatchEntry(input, activation)
  let next: string
  if (flow) {
    // Keep the user sequence text. The comma belongs to the managed section,
    // so removing that section restores the original sequence for reinjection.
    const closing = /\](?:\s|#[^\r\n]*(?:\r?\n|$))*$/.exec(base)
    if (!closing || closing.index === undefined) patchFormatError()
    const prefix = base.slice(0, closing.index).trimEnd()
    const suffix = base.slice(closing.index + 1)
    next = `${prefix}\n${HOST_LOCK_MARKER_BEGIN}\n${rows.length ? ',' : ''}${JSON.stringify(entry, null, 2)}\n${HOST_LOCK_MARKER_END}\n]${suffix.endsWith('\n') ? suffix : `${suffix}\n`}`
  } else {
    const managed = renderManagedPatch(
      input.evaluation.packages.filter((row) => row.version && row.integrity),
      input.platform, input.profileKind, activation, input.runtimeRoot, input.profileRoot,
      input.trust, input.profileKind === 'desktop' ? input.evaluation.digest : undefined,
    )
    next = `${base.trimEnd()}${base.trim() ? '\n\n' : ''}${managed}`
  }
  // The same non-executing dialect checks the complete proposed output. This
  // rejects document boundaries or marker placement that would change entries.
  if (!isDeepStrictEqual(parseProfilePatch(next), [...rows, entry])) patchFormatError()
  const temporary = `${patchPath}.context-guard-${process.pid}.tmp`
  writeFileSync(temporary, next, { encoding: 'utf8', flag: 'wx' })
  renameSync(temporary, patchPath)
  return patchPath
}

function parseYamlScalar(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('"')) {
    try { return JSON.parse(trimmed) } catch { return '' }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'")
  return trimmed
}

function parseYamlField(entry: readonly string[], index: number, value: string): string {
  const indicator = value.trim()
  if (!['>', '>-', '>+', '|', '|-', '|+'].includes(indicator)) return parseYamlScalar(value)
  const parts: string[] = []
  for (let cursor = index + 1; cursor < entry.length; cursor += 1) {
    const indentation = (entry[index].match(/^\s*/)?.[0].length ?? 8) + 2
    const blockLine = entry[cursor].match(new RegExp(`^\\s{${indentation}}(.*)$`))
    if (!blockLine) break
    parts.push(blockLine[1])
  }
  return parts.join(indicator.startsWith('>') ? ' ' : '\n').trim()
}

/** Extract the bounded host tuple from DSH's composed YAML dump. */
export function hostLockRowsFromComposedDump(text: string): PackageRow[] {
  const lines = text.split(/\r?\n/)
  const starts: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (/^- id:\s*["']?context-guard["']?\s*$/.test(lines[index])) starts.push(index)
  }
  if (starts.length !== 1) return []
  const start = starts[0]
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('- ')) { end = index; break }
  }
  const entry = lines.slice(start, end)
  const name = entry.find((line) => /^\s{2}name:/.test(line))?.replace(/^\s{2}name:\s*/, '')
  if (!name || parseYamlScalar(name) !== 'dsh-completion-guard') return []
  const hostIndex = entry.findIndex((line) => /^\s{4}hostLockPackages:\s*$/.test(line))
  if (hostIndex < 0) return []
  const rows: PackageRow[] = []
  for (let index = hostIndex + 1; index < entry.length; index += 1) {
    const nameMatch = entry[index].match(/^\s{6}- name:\s*(.+?)\s*$/)
    if (!nameMatch) {
      if (/^\s{4}\S/.test(entry[index])) break
      continue
    }
    const row: PackageRow = { name: parseYamlScalar(nameMatch[1]) }
    for (let cursor = index + 1; cursor < entry.length; cursor += 1) {
      if (/^\s{6}- name:/.test(entry[cursor]) || /^\s{4}\S/.test(entry[cursor])) break
      const field = entry[cursor].match(/^\s{8}(version|integrity):\s*(.+?)\s*$/)
      if (field) row[field[1] as 'version' | 'integrity'] = parseYamlField(entry, cursor, field[2])
    }
    rows.push(row)
  }
  return rows
}

export function hostLockContextFromComposedDump(text: string): { platform?: HostPlatform; profileKind?: HostProfileKind } {
  const lines = text.split(/\r?\n/)
  const starts = lines.flatMap((line, index) => /^- id:\s*["']?context-guard["']?\s*$/.test(line) ? [index] : [])
  if (starts.length !== 1) return {}
  const start = starts[0]
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('- ')) { end = index; break }
  }
  const entry = lines.slice(start, end)
  const platformValue = entry.find((line) => /^\s{4}hostLockPlatform:/.test(line))?.replace(/^\s{4}hostLockPlatform:\s*/, '')
  const profileValue = entry.find((line) => /^\s{4}hostLockProfile:/.test(line))?.replace(/^\s{4}hostLockProfile:\s*/, '')
  const platform = platformValue ? parseYamlScalar(platformValue) : undefined
  const profileKind = profileValue ? parseYamlScalar(profileValue) : undefined
  return {
    ...(platform === 'posix' || platform === 'windows' ? { platform } : {}),
    ...(profileKind === 'headless' || profileKind === 'web' || profileKind === 'desktop' ? { profileKind } : {}),
  }
}

export function verifyComposedHostLockDump(
  text: string, expected: HostLockEvaluation,
  roots?: Pick<ActiveProfileHostLock, 'runtimeRoot' | 'profileRoot' | 'trust'>,
): HostLockEvaluation {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^- id:\s*["']?context-guard["']?\s*$/.test(line))
  const tail = lines.slice(start + 1)
  const end = tail.findIndex((line) => line.startsWith('- '))
  const entry = end < 0 ? tail : tail.slice(0, end)
  const settings: Record<string, string> = {}
  for (const key of ['hostLockPolicy', 'hostLockRuntimeRoot', 'hostLockProfileRoot']) {
    const matches = entry.flatMap((line, index) => line.startsWith(`    ${key}:`) ? [index] : [])
    if (matches.length !== 1) throw new HostProfileError('host_lock_readback_mismatch', 'composed config host lock does not match the active graph')
    const index = matches[0]
    settings[key] = parseYamlField(entry, index, entry[index].slice(entry[index].indexOf(':') + 1))
  }
  if (settings.hostLockPolicy !== 'dsh-core/v1'
    || !isAbsolute(settings.hostLockRuntimeRoot) || !isAbsolute(settings.hostLockProfileRoot)
    || (roots && (resolve(settings.hostLockRuntimeRoot) !== resolve(roots.runtimeRoot)
      || resolve(settings.hostLockProfileRoot) !== resolve(roots.profileRoot)))) {
    throw new HostProfileError('host_lock_readback_mismatch', 'composed config host lock does not match the active graph')
  }
  const context = hostLockContextFromComposedDump(text)
  const trustLines = entry.flatMap((line, index) => line.startsWith('    hostLockTrust:') ? [index] : [])
  if (trustLines.length > 1) throw new HostProfileError('host_lock_readback_mismatch', 'duplicate trust description')
  const trustIndex = trustLines[0]
  const trustText = trustIndex === undefined ? undefined : parseYamlField(entry, trustIndex, entry[trustIndex].slice(entry[trustIndex].indexOf(':') + 1))
  // Desktop also has a carrier digest. Checking that field alone would
  // let a dump silently drop the acquired binding on a reviewed version.
  if (roots && trustText !== (roots.trust ? JSON.stringify(roots.trust) : undefined)) {
    throw new HostProfileError('host_lock_readback_mismatch', 'composed trust differs from the active binding')
  }
  const actual = evaluateConfiguredHostLock(hostLockRowsFromComposedDump(text), context, trustText, settings.hostLockProfileRoot)
  if (context.profileKind === 'desktop') {
    const lines = entry.filter(line => line.startsWith('    hostLockDesktopDigest:'))
    const stored = lines.length === 1 ? parseYamlScalar(lines[0].slice(lines[0].indexOf(':') + 1)) : undefined
    const expectedRows = evaluateConfiguredHostLock(expected.packages, {
      platform: expected.platform, profileKind: 'desktop',
    }, trustText, settings.hostLockProfileRoot)
    if (!roots || actual.status !== 'supported' || actual.digest !== expectedRows.digest
      || stored !== expected.digest || !/^[a-f0-9]{64}$/.test(stored ?? '')) {
      throw new HostProfileError('host_lock_readback_mismatch', 'composed Desktop identity does not match the active graph')
    }
    return { ...actual, digest: expected.digest, auditedForegroundRenderers: expected.auditedForegroundRenderers }
  }
  if (actual.status !== 'supported' || actual.digest !== expected.digest) {
    throw new HostProfileError('host_lock_readback_mismatch', 'composed config host lock does not match the active graph')
  }
  return actual
}
