import { afterEach, describe, expect, it, vi } from 'vitest'

// vitest 4 registers mocks in source order relative to imports: keep every
// vi.hoisted/vi.mock above the first import that (transitively) loads the
// mocked module.
vi.mock('../src/domain/desktop-distribution-manifest.js', async original => {
  const source = await original<{ default: typeof distributionPins }>()
  return { default: structuredClone(source.default) }
})
vi.mock('../src/domain/host-desktop-identity.js', () => ({
  verifyDesktopCarrier: vi.fn((archive: string) => archive),
}))
vi.mock('../src/domain/rc022-rc3-byte-audit-manifest.js', async (original) => {
  const { createHash } = await import('node:crypto')
  const source = await original<{ default: { packages: Array<Record<string, unknown>> }; [key: string]: unknown }>()
  const libDigest = createHash('sha256').update('export const synthetic = true\n').digest('hex')
  const packages = source.default.packages.map((row) => ({
    ...row,
    modules: {
      'package.json': createHash('sha256').update(JSON.stringify({ name: row.name, version: row.version, type: 'module', main: 'lib/index.js' }) + '\n', 'utf8').digest('hex'),
      'lib/index.js': libDigest,
    },
  }))
  return { default: { ...source.default, packages } }
})
vi.mock('../src/domain/rc040-rc2-byte-audit-manifest.js', async (original) => {
  const { createHash } = await import('node:crypto')
  const source = await original<{ default: { packages: Array<Record<string, unknown>> }; [key: string]: unknown }>()
  const libDigest = createHash('sha256').update('export const synthetic = true\n').digest('hex')
  const packages = source.default.packages.map((row) => ({
    ...row,
    modules: {
      'package.json': createHash('sha256').update(JSON.stringify({ name: row.name, version: row.version, type: 'module', main: 'lib/index.js' }) + '\n', 'utf8').digest('hex'),
      'lib/index.js': libDigest,
    },
  }))
  return { default: { ...source.default, packages } }
})
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { verifyDesktopCarrier } from '../src/domain/host-desktop-identity.js'
import { RC040_RC2_HOST_PACKAGES } from '../src/domain/rc040-rc2-host.js'
import {
  auditDesktopInstalledImplementation,
  verifyDesktopLockstep,
  readAsarIndex,
  readAsarFile,
  memoizedAsarIndex,
  memoizedAsarFile,
  readDesktopAppRuntime,
  readDesktopDependency,
  readDesktopTargetGraph,
  hasDesktopImporterState,
  DESKTOP_PROFILE_PACKAGE_NAME,
} from '../src/domain/host-desktop.js'
import { createHostAuditSession } from '../src/domain/host-audit-session.js'
import { desktopDependencyGraph } from '../src/domain/host-desktop-graph.js'
import { desktopDistributionSupplement, hasDesktopDistributionHeader } from '../src/domain/host-desktop-distribution.js'
import { evaluateConfiguredHostLock, injectActiveProfileHostLock, inspectDesktopTargetGraph, resolveActiveProfileHostLock, revalidateDesktopCoreLock, verifyComposedHostLockDump } from '../src/domain/host-resolver.js'
import { evaluateHostCapability, evaluateHostLock, type HostProfileKind } from '../src/domain/host-lock.js'
import { resolveConfig } from '../src/config.js'
import { revalidateCoreLock } from '../src/runtime.js'
// F10/vitest-4: import the wrapper (the mocked instance src shares), not the
// raw JSON, so fixture mutations of the pins are visible to src audits.
import distributionPins from '../src/domain/desktop-distribution-manifest.js'
import { fileSymlinkOrSkip } from './helpers/file-symlink.js'

// Portable supplement fixtures use an explicitly mocked qualification, never
// production admission of synthetic headers or ASAR self-attested programs.

// ---------------------------------------------------------------------------
// Synthetic official app bundle. The asar container is fully specified: a
// 16-byte pickle prefix, the JSON index, then the file bytes at
// (8 + headerSize) + offset.
// ---------------------------------------------------------------------------

const SYNTHETIC_LIB_BYTES = 'export const synthetic = true\n'
// These portable fixtures exercise graph/audit logic, not OS signature trust.
const SYNTHETIC_MODULES: Record<string, string> = {
  'package.json': 'SYNTHETIC_PACKAGE_JSON_PLACEHOLDER',
  'lib/index.js': createHash('sha256').update(SYNTHETIC_LIB_BYTES).digest('hex'),
}

function syntheticManifestBytes(name: string, version: string): Buffer {
  // The exact bytes hashed into the synthetic module inventory.
  return Buffer.from(JSON.stringify({ name, version, type: 'module', main: 'lib/index.js' }) + '\n', 'utf8')
}

interface AsarFileSpec { path: string; content: Buffer; signed?: boolean }

function buildAsar(files: readonly AsarFileSpec[]): Buffer {
  const root: Record<string, Record<string, unknown>> = {}
  let offset = 0
  for (const file of files) {
    const parts = file.path.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) node = (node[part] ??= { files: {} } as Record<string, unknown>).files as Record<string, Record<string, unknown>>
    node[parts.at(-1)!] = { size: file.content.length, offset: String(offset),
      ...(file.signed ? { integrity: { algorithm: 'SHA256', hash: createHash('sha256').update(file.content).digest('hex') } } : {}) }
    offset += file.content.length
  }
  const json = Buffer.from(JSON.stringify({ files: root }), 'utf8')
  const padding = Buffer.alloc((4 - (json.length % 4)) % 4)
  const headerSize = 8 + json.length + padding.length
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerSize, 4)
  prefix.writeUInt32LE(headerSize - 4, 8)
  prefix.writeUInt32LE(json.length, 12)
  const body = Buffer.concat(files.map((file) => file.content))
  return Buffer.concat([prefix, json, padding, body])
}

/** The current admitted Desktop graph: DSH 0.4.0-rc.2 (floor `>=0.4.0-rc.2`),
 * built from the 0.4.0-rc.2 audited cohort rows (Cordis 4.3.0). */
const RC_VERSION = '0.4.0-rc.2'
/** Historical evidence below the raised floor: the formerly admitted rc.5 and
 * the 0.13.1-era rc.2 upgrade source, used here only to assert sub-floor
 * refusal. */
const RETIRED_RC5_VERSION = '0.2.1-rc.5'
const RETIRED_RC2_VERSION = '0.2.2-rc.2'
// The official per-file digest table attests every installed byte; the
// synthetic table covers exactly the synthetic bundle's files.
function makeDesktopMetadata(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    release: { schemaVersion: 1, version: RC_VERSION, hostProtocolVersion: 4, nodeVersion: '24.21.0', pnpmVersion: '11.7.0' },
    platform: 'darwin',
    arch: 'arm64',
    sharedPackages: [],
    files: RC040_RC2_HOST_PACKAGES.flatMap((row) => [
      { path: `node_modules/${row.name}/package.json`, bytes: 10, sha256: createHash('sha256').update(syntheticManifestBytes(row.name, row.version as string)).digest('hex'), executable: false },
      { path: `node_modules/${row.name}/lib/index.js`, bytes: 30, sha256: SYNTHETIC_MODULES['lib/index.js'], executable: false },
    ]),
  }
}

function bundleFileSpecs(options?: { hostVersion?: string; metadata?: Record<string, unknown>; carrier?: boolean }): AsarFileSpec[] {
  const hostVersion = options?.hostVersion ?? RC_VERSION
  const metadata = options?.metadata ?? makeDesktopMetadata()
  const manifest = {
    name: '@deepseek-ai/dsh-desktop-runtime',
    private: true,
    version: hostVersion,
    type: 'module',
    dependencies: Object.fromEntries(RC040_RC2_HOST_PACKAGES.map((row) => [row.name, row.version])),
  }
  const files: AsarFileSpec[] = [
    { path: 'dsh/package.json', content: Buffer.from(JSON.stringify(manifest), 'utf8') },
    { path: 'dsh/desktop-runtime.json', content: Buffer.from(JSON.stringify(metadata), 'utf8') },
  ]
  if (options?.carrier !== false) {
    files.push({ path: 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js', content: Buffer.from('export {}\n', 'utf8') })
  }
  for (const row of RC040_RC2_HOST_PACKAGES) {
    files.push({ path: `dsh/node_modules/${row.name}/package.json`, content: syntheticManifestBytes(row.name, row.version as string) })
    files.push({ path: `dsh/node_modules/${row.name}/lib/index.js`, content: Buffer.from(SYNTHETIC_LIB_BYTES, 'utf8') })
  }
  return files
}

function writeAsar(files: readonly AsarFileSpec[], directory: string): string {
  const path = join(directory, 'app.asar')
  writeFileSync(path, buildAsar(files))
  return path
}

// The synthetic bundle's module digests are bound into the mocked audit, so
// the byte audit below verifies the exact files the test wrote.

const temporaryRoots: string[] = []
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cg-desktop-'))
  temporaryRoots.push(root)
  return root
}
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeDesktopProfile(root: string, options?: {
  name?: string
  bundles?: string[]
  dependencies?: Record<string, string>
  withModules?: boolean
  pluginVersion?: string
}): string {
  const profile = join(root, 'profiles', 'desktop')
  mkdirSync(profile, { recursive: true })
  const manifest: Record<string, unknown> = {
    name: options?.name ?? DESKTOP_PROFILE_PACKAGE_NAME,
    private: true,
    dependencies: options?.dependencies ?? {},
    dsh: { profile: { bundles: options?.bundles ?? [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-experimental-auto-review', '@deepseek-ai/dsh-experimental-schedule-bundle',
      ...(options?.withModules ? ['dsh-completion-guard'] : []),
    ] } },
  }
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest, null, 2))
  if (options?.withModules) {
    const modules = join(profile, 'node_modules')
    mkdirSync(join(modules, 'dsh-completion-guard'), { recursive: true })
    writeFileSync(join(modules, 'dsh-completion-guard', 'package.json'), JSON.stringify({ name: 'dsh-completion-guard', version: options.pluginVersion }))
    writeFileSync(join(profile, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages: {}\nsnapshots:\n")
    writeFileSync(join(modules, '.package-map.json'), JSON.stringify({ packages: { '.': { url: '..', dependencies: { 'dsh-completion-guard': 'dsh-completion-guard' } }, 'dsh-completion-guard': { url: './dsh-completion-guard', dependencies: {} } } }))
  }
  return profile
}

// ---------------------------------------------------------------------------

describe('desktop asar adapter', () => {
  it('shares verified archive bytes across auditors only within one operation', () => {
    const root = temporaryRoot()
    const files = bundleFileSpecs()
    const asar = writeAsar(files, root)
    const audit = createHostAuditSession()
    const index = memoizedAsarIndex(audit, asar)
    const entry = 'dsh/node_modules/@deepseek-ai/dsh-session/package.json'
    const original = memoizedAsarFile(audit, asar, index, entry)
    const graph = desktopDependencyGraph(asar, [], audit)
    expect(graph.session.readFile(join(asar, ...entry.split('/')))).toBe(original)
    expect(memoizedAsarIndex(audit, asar)).toBe(index)

    // A later validation must observe same-length byte replacement, even
    // when the archive path and package name/version have not changed.
    writeAsar(files.map(file => file.path === entry
      ? { ...file, content: Buffer.from(file.content.toString().replace('index.js', 'other.js')) }
      : file), root)
    const next = desktopDependencyGraph(asar, [], createHostAuditSession())
    expect(next.session.readFile(join(asar, ...entry.split('/')))).not.toEqual(original)
    writeFileSync(asar, Buffer.from('truncated'))
    expect(() => desktopDependencyGraph(asar, [], createHostAuditSession())).toThrow()
  })

  it('reads the official runtime identity in place from the app bundle', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const runtime = readDesktopAppRuntime(asar)
    expect(runtime.hostVersion).toBe(RC_VERSION)
    expect(runtime.runtimeVersion).toBe(RC_VERSION)
    // The fixture emits exactly package.json and lib/index.js per critical package.
    expect(runtime.metadata.fileTableEntries).toBe(RC040_RC2_HOST_PACKAGES.length * 2)
    expect(runtime.rows.map((row) => row.name).sort()).toEqual(RC040_RC2_HOST_PACKAGES.map((row) => row.name).sort())
    expect(runtime.rows.every((row) => row.integrity === undefined)).toBe(true)
    // The exact bundle bytes are bound, and a tampered header is a new identity.
    expect(runtime.headerSha256).toBe(readAsarIndex(asar).headerSha256)
  })

  it('reads a dependency manifest entry through the bounded asar reader', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    expect(readDesktopDependency(asar, '@deepseek-ai/dsh-session')).toEqual({ name: '@deepseek-ai/dsh-session', version: RC_VERSION })
    expect(() => readDesktopDependency(asar, '@deepseek-ai/dsh-nonexistent')).toThrow()
  })

  it('fails closed on a bundle without the official carrier, manifest, or metadata', () => {
    const root = temporaryRoot()
    const withoutCarrier = writeAsar(bundleFileSpecs({ carrier: false }), root)
    expect(() => readDesktopAppRuntime(withoutCarrier)).toThrowError(/carrier/)
    const foreign = writeAsar(bundleFileSpecs().map((file) => file.path === 'dsh/package.json'
      ? { ...file, content: Buffer.from(JSON.stringify({ name: '@evil/desktop-runtime', version: RC_VERSION, dependencies: {} }), 'utf8') }
      : file), root)
    expect(() => readDesktopAppRuntime(foreign)).toThrowError(/official desktop runtime/)
    const stale = writeAsar(bundleFileSpecs({ hostVersion: '0.2.0-rc.1' }), root)
    expect(() => readDesktopAppRuntime(stale)).toThrowError(/admitted host version/)
    // The formerly admitted rc.5 runtime is historical evidence below the
    // raised floor (`>=0.4.0-rc.2`): it refuses at the version gate exactly
    // like any other sub-floor host, before any cohort or byte audit runs.
    const retired = writeAsar(bundleFileSpecs({ hostVersion: RETIRED_RC5_VERSION }), root)
    expect(() => readDesktopAppRuntime(retired)).toThrowError(expect.objectContaining({ code: 'desktop_host_version_below_minimum' }))
    // The 0.13.1-era rc.2 graph is the documented upgrade source below the
    // 0.16.1 floor (`>=0.4.0-rc.2`): its recorded historical identity never
    // reopens admission, so it refuses at the version gate like rc.5.
    const retiredRc2 = writeAsar(bundleFileSpecs({ hostVersion: RETIRED_RC2_VERSION }), root)
    expect(() => readDesktopAppRuntime(retiredRc2)).toThrowError(expect.objectContaining({ code: 'desktop_host_version_below_minimum' }))
    const incomplete = writeAsar(bundleFileSpecs({ metadata: { ...makeDesktopMetadata(), release: { schemaVersion: 1, version: 'not-a-version', hostProtocolVersion: 4, nodeVersion: '24.21.0', pnpmVersion: '11.7.0' } } }), root)
    expect(() => readDesktopAppRuntime(incomplete)).toThrowError(/metadata/)
    const noFileTable = writeAsar(bundleFileSpecs({ metadata: { ...makeDesktopMetadata(), files: [] } }), root)
    expect(() => readDesktopAppRuntime(noFileTable)).toThrowError(/metadata/)
    expect(() => readDesktopAppRuntime(join(root, 'missing.asar'))).toThrowError(/not found/)
  })
})

describe('independently qualified Desktop-only supplements', () => {
  const original = structuredClone(distributionPins)
  afterEach(() => Object.assign(distributionPins, structuredClone(original)))
  function reattest(files: AsarFileSpec[], target: string): AsarFileSpec[] {
    const digest = createHash('sha256').update(files.find(file => file.path === target)!.content).digest('hex')
    return files.map(file => {
      if (file.path !== 'dsh/desktop-runtime.json') return file
      const metadata = JSON.parse(file.content.toString())
      metadata.files.find((row: { path: string }) => row.path === target.slice('dsh/'.length)).sha256 = digest
      return { ...file, content: Buffer.from(JSON.stringify(metadata)) }
    })
  }
  function fixture() {
    const root = temporaryRoot(), metadata = makeDesktopMetadata()
    metadata.platform = process.platform
    metadata.arch = 'synthetic'
    ;(metadata.release as Record<string, unknown>).pnpmVersion = '11.28.5'
    const desktop = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: RC_VERSION,
      dshBuildCommit: original.distributions.find(row => row.version === RC_VERSION)!.buildCommit, dshBuildDirty: false }))
    const extras = original.files.map(row => {
      const content = Buffer.from(`export const retired = '${row.package}'\n`)
      return { row: { ...row, version: RC_VERSION, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }, content }
    })
    distributionPins.files = extras.map(x => x.row)
    ;(metadata.files as unknown[]).push(...extras.map(({ row }) => ({ path: `node_modules/${row.package}/${row.path}`, sha256: row.sha256 })))
    const files = [...bundleFileSpecs({ metadata }), { path: 'package.json', content: desktop },
      ...extras.map(({ row, content }) => ({ path: `dsh/node_modules/${row.package}/${row.path}`, content }))]
    const asar = writeAsar(files, root)
    distributionPins.distributions = [{ ...original.distributions.find(row => row.version === RC_VERSION)!, platform: process.platform, arch: 'synthetic',
      asarHeaderSha256: readAsarIndex(asar).headerSha256, desktopManifestSha256: createHash('sha256').update(desktop).digest('hex'),
      // Supplement sets are per distribution row since the rc.2 acquisition:
      // this synthetic row binds the eight synthetic extras directly.
      files: distributionPins.files } as typeof distributionPins.distributions[number]]
    const expectations = RC040_RC2_HOST_PACKAGES.map(row => ({ name: row.name, version: row.version!, modules: {
      'package.json': createHash('sha256').update(syntheticManifestBytes(row.name, row.version!)).digest('hex'),
      'lib/index.js': SYNTHETIC_MODULES['lib/index.js']!,
    } }))
    return { root, files, asar, expectations }
  }
  function launcherFixture() {
    const f = fixture()
    const row = distributionPins.distributions[0]!
    const pin = row.electronLauncher!
    const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
    const npm = Buffer.from('original launcher')
    const launcher = Buffer.from('electron launcher')
    const flock = Buffer.from('file lock')
    const selector = Buffer.from('platform selector')
    const manifest = Buffer.from(JSON.stringify({ name: pin.package, version: pin.version }))
    const prefix = 'dsh/node_modules/' + pin.package + '/'
    const added = [
      { path: prefix + 'package.json', content: manifest },
      { path: prefix + 'lib/flock.js', content: flock },
      { path: prefix + 'lib/index.js', content: launcher },
      { path: 'dsh/node_modules/@deepseek-ai/dsh-sandbox-local/lib/index.js', content: selector },
    ]
    const table = f.files.find(file => file.path === 'dsh/desktop-runtime.json')!
    const metadata = JSON.parse(table.content.toString())
    for (const entry of added) metadata.files.push({ path: entry.path.slice(4), sha256: sha(entry.content) })
    table.content = Buffer.from(JSON.stringify(metadata))
    f.files.push(...added)
    const asar = writeAsar(f.files, f.root)
    row.asarHeaderSha256 = readAsarIndex(asar).headerSha256
    pin.registryModules = { 'package.json': sha(manifest), 'lib/index.js': sha(npm), 'lib/flock.js': sha(flock) }
    pin.installedManifestSha256 = sha(manifest)
    pin.sandboxSelectorSha256 = sha(selector)
    pin.bytes = launcher.length
    pin.sha256 = sha(launcher)
    const aux = { name: pin.package, version: pin.version, integrity: pin.integrity, modules: { ...pin.registryModules } }
    const expectations = [...f.expectations, aux]
    return { ...f, asar, expectations, row, aux, pin }
  }
  it('rechecks signed lockstep routes against the actual importer and refuses nested shadows', () => {
    const root = temporaryRoot()
    const files = bundleFileSpecs().map(file => ({ ...file, signed: true }))
    const archive = writeAsar(files, root)
    const edge = { importer: '@deepseek-ai/dsh', dependency: '@deepseek-ai/dsh-session', version: RC_VERSION }
    const proof = { routes: [edge], version: RC_VERSION, headerSha256: readAsarIndex(archive).headerSha256 }
    expect(() => verifyDesktopLockstep(archive, proof)).not.toThrow()
    expect(() => verifyDesktopLockstep(archive, { ...proof, routes: [] })).toThrow()
    expect(() => verifyDesktopLockstep(archive, { ...proof, version: '0.5.0' })).toThrow()
    expect(() => verifyDesktopLockstep(archive, { ...proof, headerSha256: '0'.repeat(64) })).toThrow()
    files.push({ path: 'dsh/node_modules/' + edge.importer + '/node_modules/' + edge.dependency + '/package.json',
      content: syntheticManifestBytes(edge.dependency, RC_VERSION), signed: true })
    writeAsar(files, root)
    expect(() => verifyDesktopLockstep(archive, { ...proof, headerSha256: readAsarIndex(archive).headerSha256 })).toThrow()
  })
  it('checks a new signed header independently and never transfers old extra-file allowances', () => {
    const f = launcherFixture()
    distributionPins.reviewedElectronLauncher = structuredClone(f.pin)
    const table = f.files.find(file => file.path === 'dsh/desktop-runtime.json')!
    const metadata = JSON.parse(table.content.toString())
    metadata.arch = process.arch
    table.content = Buffer.from(JSON.stringify(metadata))
    const extras = new Set(distributionPins.files.map(row => 'dsh/node_modules/' + row.package + '/' + row.path))
    const files = f.files.filter(file => !extras.has(file.path)).map(file => ({ ...file, signed: true }))
    const archive = writeAsar(files, f.root)
    const audit = () => auditDesktopInstalledImplementation(archive, f.expectations, undefined, undefined, readAsarIndex(archive).headerSha256)
    expect(auditDesktopInstalledImplementation(archive, f.expectations)).toBe(false)
    vi.mocked(verifyDesktopCarrier).mockImplementationOnce(() => { throw Error('signature refused') })
    expect(audit()).toBe(false)
    const supported = (process.platform === 'darwin' && process.arch === 'arm64') || (process.platform === 'win32' && process.arch === 'x64')
    expect(audit()).toBe(supported)
    if (!supported) return
    const launcher = files.find(file => file.path === 'dsh/node_modules/' + f.pin.package + '/lib/index.js')!
    launcher.signed = false
    writeAsar(files, f.root)
    expect(audit()).toBe(false)
    launcher.signed = true
    writeAsar([...files, ...f.files.filter(file => extras.has(file.path))], f.root)
    expect(audit()).toBe(false)
    launcher.content = Buffer.from('changed launcher')
    writeAsar(reattest(files, launcher.path), f.root)
    expect(audit()).toBe(false)
  })
  it('authenticates the same-path Electron change only on the audited distribution and only for the exact npm inventory', () => {
    const f = launcherFixture()
    expect(auditDesktopInstalledImplementation(f.asar, f.expectations)).toBe(true)
    const digest = readDesktopAppRuntime(f.asar).distributionQualificationSha256
    delete f.row.electronLauncher
    expect(readDesktopAppRuntime(f.asar).distributionQualificationSha256).not.toBe(digest)
    expect(auditDesktopInstalledImplementation(f.asar, f.expectations)).toBe(false)
  })
  it.each(['header', 'source', 'integrity', 'module set', 'length', 'target', 'path', 'manifest', 'selector', 'flock'])
  ('refuses a different Electron %s even when other fields match', change => {
    const { row, pin, aux, asar, expectations } = launcherFixture()
    const other = '1'.repeat(64)
    switch (change) {
      case 'header': row.asarHeaderSha256 = other; break
      case 'source': aux.modules['lib/index.js'] = other; break
      case 'integrity': aux.integrity += 'x'; break
      case 'module set': Object.assign(aux.modules, { 'lib/other.js': other }); break
      case 'length': pin.bytes++; break
      case 'target': pin.sha256 = other; break
      case 'path': pin.path = 'lib/flock.js'; break
      case 'manifest': pin.installedManifestSha256 = other; break
      case 'selector': pin.sandboxSelectorSha256 = other; break
      case 'flock': aux.modules['lib/flock.js'] = other; break
    }
    expect(auditDesktopInstalledImplementation(asar, expectations)).toBe(false)
  })
  it('allows separate entry points only for authenticated auxiliary rows, never critical names or copies', () => {
    const { aux, asar, expectations } = launcherFixture()
    const critical = expectations[0]!
    const rows = [critical, aux]
    const routes = desktopDependencyGraph(asar, rows, undefined, rows).graph.packages
    expect(routes.get(critical.name)?.independentLanes).toBe(false)
    expect(routes.get(aux.name)?.independentLanes).toBe(true)
    expect(desktopDependencyGraph(asar, rows, undefined, [{ ...aux }]).graph.packages.get(aux.name)?.independentLanes).toBe(false)
  })
  it('admits all eight exact supplemental tuples without adding them to registry expectations', () => {
    const f = fixture()
    expect(f.expectations.every(row => !Object.hasOwn(row.modules, 'lib/types/invariant.js'))).toBe(true)
    expect(auditDesktopInstalledImplementation(f.asar, f.expectations)).toBe(true)
    expect(readDesktopAppRuntime(f.asar).distributionQualificationSha256).toMatch(/^[a-f0-9]{64}$/)
    distributionPins.distributions = []
    expect(auditDesktopInstalledImplementation(f.asar, f.expectations)).toBe(false)
    expect(readDesktopAppRuntime(f.asar).distributionQualificationSha256).toBeUndefined()
  })
  it('still rejects nested critical-package ambiguity beside qualified supplements', () => {
    const f = fixture()
    f.files.push({ path: 'dsh/node_modules/other/node_modules/@deepseek-ai/dsh-session/package.json', content: Buffer.from('{}') })
    const asar = writeAsar(f.files, f.root)
    distributionPins.distributions[0]!.asarHeaderSha256 = readAsarIndex(asar).headerSha256
    expect(readDesktopAppRuntime(asar).distributionQualificationSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(() => auditDesktopInstalledImplementation(asar, f.expectations)).toThrowError(/nested/)
  })
  it.each(original.files.map(row => row.package))('rejects a changed supplemental byte for %s even with the same synthetic header', name => {
    const f = fixture(), target = `dsh/node_modules/${name}/lib/types/invariant.js`
    const files = reattest(f.files.map(file => file.path === target ? { ...file, content: Buffer.from(file.content.toString().replace('retired', 'altered')) } : file), target)
    const next = writeAsar(files, f.root)
    expect(readAsarIndex(next).headerSha256).toBe(distributionPins.distributions[0]!.asarHeaderSha256)
    expect(auditDesktopInstalledImplementation(next, f.expectations)).toBe(false)
  })
  it.each(['unknown-extra', 'missing-extra', 'wrong-version', 'active-route', 'active-module', 'missing-attestation', 'unsigned-metadata-claim', 'wrong-platform', 'wrong-build'])
  ('rejects unqualified supplement input: %s', change => {
    const f = fixture(), packagePath = 'dsh/node_modules/@deepseek-ai/dsh-session/', extra = packagePath + 'lib/types/invariant.js'
    let files = f.files
    if (change === 'unknown-extra') files = [...files, { path: packagePath + 'lib/unknown.js', content: Buffer.from('export {}\n') }]
    if (change === 'missing-extra') files = files.filter(file => file.path !== extra)
    if (change === 'wrong-version') files = files.map(file => file.path === packagePath + 'package.json'
      ? { ...file, content: Buffer.from(file.content.toString().replace(RC_VERSION, '0.2.1-rc.1')) } : file)
    if (change === 'active-route') files = files.map(file => file.path === packagePath + 'package.json'
      ? { ...file, content: Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-session', version: RC_VERSION, main: 'lib/types/invariant.js' })) } : file)
    if (change === 'active-module') files = files.map(file => file.path === packagePath + 'lib/index.js'
      ? { ...file, content: Buffer.from(file.content.toString().replace('true', 'null')) } : file)
    if (change === 'active-module') files = reattest(files, packagePath + 'lib/index.js')
    if (change === 'missing-attestation') files = files.map(file => {
      if (file.path !== 'dsh/desktop-runtime.json') return file
      const metadata = JSON.parse(file.content.toString())
      metadata.files = metadata.files.filter((row: { path: string }) => row.path !== extra.slice('dsh/'.length))
      return { ...file, content: Buffer.from(JSON.stringify(metadata)) }
    })
    if (change === 'unsigned-metadata-claim') distributionPins.distributions[0]!.asarHeaderSha256 = 'a'.repeat(64)
    if (change === 'wrong-platform') distributionPins.distributions[0]!.platform = 'unsupported-platform'
    if (change === 'wrong-build') distributionPins.distributions[0]!.buildCommit = '0'.repeat(40)
    const next = writeAsar(files, f.root)
    if (change === 'active-module') expect(readDesktopAppRuntime(next).distributionQualificationSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(auditDesktopInstalledImplementation(next, f.expectations)).toBe(false)
  })
})

describe('0.2.2-rc.3 desktop distribution registration', () => {
  it('binds the verified darwin-arm64 rc.3 row to the exact acquired identity', () => {
    // The row recorded during the 0.13.2 acquisition study: the installed,
    // vendor-signed app bound byte-for-byte to the official distribution
    // archive. These exact values are the only legal desktop carrier for
    // the rc.3 darwin-arm64 release.
    expect(distributionPins.distributions.find(row => row.version === '0.2.2-rc.3')).toMatchObject({
      id: 'desktop-0.2.2-rc.3-darwin-arm64', platform: 'darwin', arch: 'arm64',
      version: '0.2.2-rc.3', runtimeVersion: '0.2.2-rc.3', pnpmVersion: '11.28.5',
      asarHeaderSha256: 'a7765c467a2e0a9c047609bd6522db22f20abe82c970075aaed71fd381e15406',
      desktopManifestSha256: '09a24f154710583949e37c38ed6ae6509340538133bab8320ea5dbff424dceaf',
      buildCommit: '6b729fedde0c8fd03af7afdf5a711aa64fe87c3b', buildDirty: false,
      releaseUrl: 'https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.3-mac-arm64.zip',
      releaseSha512: 'UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==',
      vendorTeam: 'NAN929V4UM', vendorIdentifier: 'com.deepseek.dsh', files: [],
    })
    expect(hasDesktopDistributionHeader('a7765c467a2e0a9c047609bd6522db22f20abe82c970075aaed71fd381e15406', 'darwin')).toBe(true)
  })

  it('binds the independently acquired win32 rc.3 tuple and rejects altered fields', () => {
    const observed = { headerSha256: 'd814508655669477e6c435091f4104d62c7b9a1461bba4c4d1e59a08cc77cb5b', platform: 'win32', arch: 'x64', hostVersion: '0.2.2-rc.3', runtimeVersion: '0.2.2-rc.3', desktopVersion: '0.2.2-rc.3', pnpmVersion: '11.28.5', desktopManifestSha256: '09a24f154710583949e37c38ed6ae6509340538133bab8320ea5dbff424dceaf', manifest: { name: '@deepseek-ai/dsh-desktop', version: '0.2.2-rc.3', dshBuildCommit: '6b729fedde0c8fd03af7afdf5a711aa64fe87c3b', dshBuildDirty: false } }
    expect(hasDesktopDistributionHeader(observed.headerSha256, 'win32')).toBe(true)
    expect(desktopDistributionSupplement(observed)?.files).toEqual([])
    for (const changed of [{ arch: 'arm64' }, { platform: 'darwin' }, { hostVersion: '0.2.2-rc.2' }, { headerSha256: '0'.repeat(64) }, { manifest: { ...observed.manifest, dshBuildDirty: true } }]) {
      expect(desktopDistributionSupplement({ ...observed, ...changed })).toBeUndefined()
    }
  })
})

describe('desktop installed-byte audit', () => {
  it('refuses an extra executable even when a replacement table self-attests it', () => {
    const root = temporaryRoot()
    const path = 'node_modules/@deepseek-ai/dsh-session/lib/redirect.js'
    const content = Buffer.from('export const redirected = true\n')
    const metadata = makeDesktopMetadata()
    ;(metadata.files as Array<unknown>).push({ path, sha256: createHash('sha256').update(content).digest('hex') })
    const files = bundleFileSpecs({ metadata })
    files.push({ path: `dsh/${path}`, content })
    const expectations = RC040_RC2_HOST_PACKAGES.map((row) => ({
      name: row.name, version: row.version, modules: {
        'package.json': createHash('sha256').update(syntheticManifestBytes(row.name, row.version as string)).digest('hex'),
        'lib/index.js': SYNTHETIC_MODULES['lib/index.js'],
      },
    }))
    expect(auditDesktopInstalledImplementation(writeAsar(files, root), expectations)).toBe(false)
  })
  it('verifies the closed module inventory of every critical package', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const expectations = RC040_RC2_HOST_PACKAGES.map((row) => ({
      name: row.name, version: row.version, modules: {
        'package.json': createHash('sha256').update(syntheticManifestBytes(row.name, row.version as string)).digest('hex'),
        'lib/index.js': SYNTHETIC_MODULES['lib/index.js'],
      },
    }))
    expect(auditDesktopInstalledImplementation(asar, expectations)).toBe(true)
    // One changed byte anywhere in an audited package is a failed audit.
    const tampered = writeAsar(bundleFileSpecs().map((file) => file.path === 'dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js'
      ? { ...file, content: Buffer.from(SYNTHETIC_LIB_BYTES.replace('true', 'false'), 'utf8') }
      : file), root)
    expect(auditDesktopInstalledImplementation(tampered, expectations)).toBe(false)
    // A missing package fails closed.
    const shortExpectations = expectations.slice(0, -1)
    expect(auditDesktopInstalledImplementation(asar, shortExpectations)).toBe(false)
  })

  it('refuses a critical package that also exists nested inside the app graph', async () => {
    const root = temporaryRoot()
    const files = bundleFileSpecs()
    files.push({ path: 'dsh/node_modules/@deepseek-ai/dsh-tool-jobs/node_modules/@deepseek-ai/dsh-session/package.json', content: Buffer.from('{}\n', 'utf8') })
    files.push({ path: 'dsh/node_modules/@deepseek-ai/dsh-tool-jobs/node_modules/@deepseek-ai/dsh-session/lib/index.js', content: Buffer.from('shadow\n', 'utf8') })
    const asar = writeAsar(files, root)
    const expectations = RC040_RC2_HOST_PACKAGES.map((row) => ({
      name: row.name, version: row.version, modules: {
        'package.json': createHash('sha256').update(syntheticManifestBytes(row.name, row.version as string)).digest('hex'),
        'lib/index.js': SYNTHETIC_MODULES['lib/index.js'],
      },
    }))
    expect(() => auditDesktopInstalledImplementation(asar, expectations)).toThrowError(/nested/)
  })
})

describe('desktop profile identity and preflight', () => {
  it.each(['node_modules', '.dsh-module-fallback', 'pnpm-lock.yaml'])
  ('refuses even dangling importer state at %s before granting pre-install admission', (name) => {
    const root = temporaryRoot(), profile = writeDesktopProfile(root)
    expect(hasDesktopImporterState(profile)).toBe(false)
    const target = join(root, 'disposable-target')
    mkdirSync(target)
    symlinkSync(target, join(profile, name), 'junction')
    rmSync(target, { recursive: true })
    expect(hasDesktopImporterState(profile)).toBe(true)
    expect(() => readDesktopTargetGraph(join(root, 'app.asar'), profile)).toThrow(/importer state/)
  })
  it('inspects the dependency-free desktop profile against the official bundle', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = writeDesktopProfile(root)
    const target = inspectDesktopTargetGraph(asar, profile)
    expect(target.profileGraph.state).toBe('dependency_free_desktop')
    expect(target.packages.map((row) => row.name).sort()).toEqual(RC040_RC2_HOST_PACKAGES.map((row) => row.name).sort())
  })

  it('fails closed on a foreign profile name, conflicting bundles, or declared dependencies', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    expect(() => inspectDesktopTargetGraph(asar, writeDesktopProfile(root, { name: 'dsh-profile-web' }))).toThrowError(/not the Desktop-owned/)
    expect(() => inspectDesktopTargetGraph(asar, writeDesktopProfile(root, { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless'] }))).toThrowError(/headless-only bundle/)
    expect(() => inspectDesktopTargetGraph(asar, writeDesktopProfile(root, { dependencies: { 'dsh-completion-guard': '0.8.2' } }))).toThrowError(/without an importer/)
  })

  it('keeps the official market a third-party bundle that does not conflict with the Desktop tuple', () => {
    // 0.8.3 misread dshmarket as a web/headless-only bundle and refused the
    // official Desktop profile (DSH-2026-10-03 desktop-market report); a
    // legal market bundle must pass the pre-install target inspection like
    // any other third-party profile plugin, without granting extra trust.
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const market = inspectDesktopTargetGraph(asar, writeDesktopProfile(root, { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshmarket'] }))
    expect(market.profileGraph.state).toBe('dependency_free_desktop')
    expect(market.profileGraph.bundles).toContain('dshmarket')
    expect(market.packages.map((row) => row.name).sort()).toEqual(RC040_RC2_HOST_PACKAGES.map((row) => row.name).sort())
  })
})

describe('desktop runtime attach (revalidation)', () => {
  it('keeps the managed lock readable after inserting the signed Desktop probe', async () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root), profile = importerProfile(root)
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    const patch = injectActiveProfileHostLock(active)
    const { createRequire } = await import('node:module')
    const shell = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tool-bash'))
    const boot = createRequire(shell.resolve('@deepseek-ai/dsh-shell-env'))('@deepseek-ai/dsh-app-boot')
    const rows = boot.loadOverlayPatches('dsh', patch)
    const probe = { insert: [{ id: 'native-guard-probe', name: 'file:///probe.mjs', config: {} }] }
    const { desktopProbePatch } = await import(new URL('../scripts/native_desktop_tools.mjs', import.meta.url).href)
    const original = readFileSync(patch, 'utf8')
    const offline = () => resolveActiveProfileHostLock(asar, profile, '0.8.2', undefined, true)
    writeFileSync(patch, JSON.stringify([...rows, probe]))
    expect(offline).toThrowError(expect.objectContaining({ code: 'profile_patch_unmanaged_host_lock' }))
    writeFileSync(patch, desktopProbePatch(original, rows, probe))
    const loaded = boot.loadOverlayPatches('dsh', patch)
    expect(loaded).toContainEqual(probe)
    expect(loaded).toContainEqual({ id: 'goal-round-driver', disabled: true })
    expect(loaded.at(-1).config.activation).toBeUndefined()
    expect(loaded.at(-1).config.hostLockPackages).toEqual(rows.at(-1).config.hostLockPackages)
    expect(offline().evaluation.digest).toBe(active.evaluation.digest)
    expect(() => desktopProbePatch(JSON.stringify(rows), rows, probe)).toThrow()
  })

  it('carries the full injected identity through composition and the production runtime entry', () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root), profile = importerProfile(root)
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    const patch = injectActiveProfileHostLock(active)
    const text = readFileSync(patch, 'utf8')
    expect(text).toContain(`hostLockDesktopDigest: "${active.evaluation.digest}"`)
    expect(verifyComposedHostLockDump(text, active.evaluation, active).digest).toBe(active.evaluation.digest)
    const unexpected = text.replace('    hostLockPackages:', '    hostLockTrust: ""\n    hostLockPackages:')
    expect(() => verifyComposedHostLockDump(unexpected, active.evaluation, active)).toThrow(/composed trust/)
    const rebound = { ...active, trust: {} as NonNullable<typeof active.trust> }
    expect(() => verifyComposedHostLockDump(text, active.evaluation, rebound)).toThrow(/composed trust/)
    const config = resolveConfig({ activation: 'always', hostLockPackages: active.evaluation.packages,
      hostLockPlatform: active.platform, hostLockProfile: 'desktop', hostLockPolicy: 'dsh-core/v1',
      hostLockRuntimeRoot: asar, hostLockProfileRoot: profile, hostLockDesktopDigest: active.evaluation.digest })
    const expected = evaluateConfiguredHostLock(config.hostLockPackages!, { platform: active.platform, profileKind: 'desktop' })
    expect(revalidateCoreLock(config, expected)).toMatchObject({ status: 'supported', digest: active.evaluation.digest })
    expect(revalidateCoreLock({ ...config, hostLockDesktopDigest: undefined }, expected)).toMatchObject({
      status: 'unavailable', reasonCode: 'host_lock_migration_required' })
    expect(revalidateCoreLock({ ...config, hostLockDesktopDigest: 'a'.repeat(64) }, expected)).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_installed_graph_drift' })
    const changedRows = config.hostLockPackages!.map(row => row.name === '@deepseek-ai/dsh-session'
      ? { ...row, integrity: 'sha512-untrusted' } : row)
    expect(revalidateCoreLock({ ...config, hostLockPackages: changedRows }, expected).status).not.toBe('supported')
    for (const altered of [text.replace(active.evaluation.digest, 'a'.repeat(64)),
      text.replace(/^    hostLockDesktopDigest:.*\n/m, ''),
      text.replace(/^    hostLockDesktopDigest:(.*)$/m, '    hostLockDesktopDigest:$1\n    hostLockDesktopDigest:$1')]) {
      expect(() => verifyComposedHostLockDump(altered, active.evaluation, active)).toThrow(/Desktop identity/)
    }
    writeAsar(bundleFileSpecs({ metadata: { ...makeDesktopMetadata(), arch: 'x64' } }), root)
    expect(revalidateCoreLock(config, expected)).toMatchObject({ status: 'unsupported', reasonCode: 'host_lock_installed_graph_drift' })
  })
  function importerProfile(root: string): string {
    const profile = writeDesktopProfile(root, {
      withModules: true, pluginVersion: '0.8.2',
      dependencies: { 'dsh-completion-guard': '0.8.2' },
    })
    return profile
  }

  function physicalImporterProfile(root: string): string {
    const profile = importerProfile(root)
    rmSync(join(profile, 'node_modules', '.package-map.json'))
    writeFileSync(join(profile, 'node_modules', '.modules.yaml'), JSON.stringify({
      nodeLinker: 'hoisted', layoutVersion: 5, packageManager: 'pnpm@11.7.0',
      hoistedLocations: { 'dsh-completion-guard@file:../guard.tgz': ['node_modules/dsh-completion-guard'] },
    }))
    const guard = join(profile, 'node_modules', 'dsh-completion-guard')
    mkdirSync(join(guard, 'dist'))
    writeFileSync(join(guard, 'dist', 'index.js'), 'export const name = "context-guard"\n')
    writeFileSync(join(guard, 'package.json'), JSON.stringify({ name: 'dsh-completion-guard', version: '0.8.2',
      main: 'dist/index.js', peerDependencies: { '@deepseek-ai/dsh-session': '>=0.2.0-rc.2' } }))
    return profile
  }

  it.each(['11.7.0', '11.28.5'])('accepts qualified pnpm %s and freshly binds its index', pnpm => {
    const root = temporaryRoot(), metadata = makeDesktopMetadata()
    ;(metadata.release as Record<string, unknown>).pnpmVersion = pnpm
    const asar = writeAsar(bundleFileSpecs({ metadata }), root)
    const profile = physicalImporterProfile(root)
    const path = join(profile, 'node_modules', '.modules.yaml')
    const index = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...index, packageManager: `pnpm@${pnpm}` }, null, 2))
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).digest).toBe(active.evaluation.digest)
    const installed = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...installed, prunedAt: 'different index bytes' }))
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).digest).not.toBe(active.evaluation.digest)
  })

  it.each(['manager-disagrees', 'duplicate-key', 'escaped-duplicate-key', 'yaml', 'unsupported-carrier'])
  ('refuses unqualified physical index format or carrier disagreement: %s', change => {
    const root = temporaryRoot(), metadata = makeDesktopMetadata(), profile = physicalImporterProfile(root)
    if (change === 'unsupported-carrier') (metadata.release as Record<string, unknown>).pnpmVersion = '11.29.0'
    const asar = writeAsar(bundleFileSpecs({ metadata }), root), path = join(profile, 'node_modules', '.modules.yaml')
    const text = readFileSync(path, 'utf8')
    if (change === 'manager-disagrees') writeFileSync(path, text.replace('11.7.0', '11.28.5'))
    if (change === 'duplicate-key') writeFileSync(path, text.replace('{', '{"nodeLinker":"isolated",'))
    if (change === 'escaped-duplicate-key') writeFileSync(path, text.replace('{', '{"node\\u004cinker":"isolated",'))
    if (change === 'yaml') writeFileSync(path, 'nodeLinker: hoisted\nlayoutVersion: 5\n')
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrowError(expect.objectContaining({ code: 'active_graph_invalid' }))
  })

  it.skipIf(process.platform !== 'win32')('audits the official Windows backslash importer through the active resolver', () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root), profile = physicalImporterProfile(root)
    const path = join(profile, 'node_modules', '.modules.yaml')
    const metadata = JSON.parse(readFileSync(path, 'utf8'))
    metadata.hoistedLocations['dsh-completion-guard@file:../guard.tgz'] = ['node_modules\\dsh-completion-guard']
    writeFileSync(path, JSON.stringify(metadata))
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    expect(active.evaluation.status).toBe('supported')
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).digest).toBe(active.evaluation.digest)
  })

  it('refuses duplicate Windows-normalized index locations without granting another identity', () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root), profile = physicalImporterProfile(root)
    const path = join(profile, 'node_modules', '.modules.yaml'), metadata = JSON.parse(readFileSync(path, 'utf8'))
    metadata.hoistedLocations['dsh-completion-guard@file:../guard.tgz'] = [
      'node_modules/dsh-completion-guard', 'node_modules\\dsh-completion-guard',
    ]
    writeFileSync(path, JSON.stringify(metadata))
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrowError(expect.objectContaining({ code: 'active_graph_invalid' }))
  })

  it.each(['unsupported-manager', 'wrong-linker', 'omitted-package', 'invented-package', 'escaped-location', 'missing-index'])
  ('refuses an invalid physical importer: %s', (change) => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root)
    const profile = physicalImporterProfile(root)
    const path = join(profile, 'node_modules', '.modules.yaml')
    const metadata = JSON.parse(readFileSync(path, 'utf8'))
    if (change === 'unsupported-manager') metadata.packageManager = 'pnpm@99.0.0'
    if (change === 'wrong-linker') metadata.nodeLinker = 'isolated'
    if (change === 'omitted-package') metadata.hoistedLocations = {}
    if (change === 'invented-package') metadata.hoistedLocations['absent@1.0.0'] = ['node_modules/absent']
    if (change === 'escaped-location') metadata.hoistedLocations['dsh-completion-guard@file:../guard.tgz'] = ['node_modules/../outside']
    writeFileSync(path, JSON.stringify(metadata))
    if (change === 'missing-index') rmSync(path)
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow()
  })

  it('audits local critical bytes and rejects nested duplicates in a physical importer', () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root)
    const profile = physicalImporterProfile(root)
    const row = RC040_RC2_HOST_PACKAGES.find(row => row.name === '@deepseek-ai/dsh-session')!
    const local = join(profile, 'node_modules', row.name)
    mkdirSync(join(local, 'lib'), { recursive: true })
    writeFileSync(join(local, 'package.json'), syntheticManifestBytes(row.name, row.version!))
    writeFileSync(join(local, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    // A nearer package omitted from pnpm's index must never become fallback.
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow()
    const path = join(profile, 'node_modules', '.modules.yaml')
    const metadata = JSON.parse(readFileSync(path, 'utf8'))
    metadata.hoistedLocations[`${row.name}@${row.version}`] = ['node_modules/' + row.name]
    writeFileSync(path, JSON.stringify(metadata))
    writeFileSync(join(profile, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\npackages:\n  '${row.name}@${row.version}':\n    resolution: {integrity: ${row.integrity}}\nsnapshots: {}\n`)
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    writeFileSync(join(local, 'lib', 'index.js'), 'export const synthetic = false\n')
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).status).toBe('unsupported')
    writeFileSync(join(local, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    const nestedId = 'dsh-completion-guard/node_modules/' + row.name
    const nested = join(profile, 'node_modules', nestedId)
    mkdirSync(join(nested, 'lib'), { recursive: true })
    writeFileSync(join(nested, 'package.json'), syntheticManifestBytes(row.name, row.version!))
    writeFileSync(join(nested, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    metadata.hoistedLocations[`${row.name}@${row.version}`].push('node_modules/' + nestedId)
    writeFileSync(path, JSON.stringify(metadata))
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow()
  })

  it('rejects a nearer critical shadow below the physical Guard entrypoint', () => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root)
    const profile = physicalImporterProfile(root)
    const shadow = join(profile, 'node_modules/dsh-completion-guard/dist/node_modules/@deepseek-ai/dsh-session')
    mkdirSync(join(shadow, 'lib'), { recursive: true })
    writeFileSync(join(shadow, 'package.json'), syntheticManifestBytes('@deepseek-ai/dsh-session', RC_VERSION))
    writeFileSync(join(shadow, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow()
  })

  it('rejects a physical importer index redirected outside its profile', context => {
    const root = temporaryRoot(), asar = writeAsar(bundleFileSpecs(), root)
    const profile = physicalImporterProfile(root), path = join(profile, 'node_modules/.modules.yaml')
    const outside = join(root, 'external-index.json')
    writeFileSync(outside, readFileSync(path))
    rmSync(path)
    fileSymlinkOrSkip(outside, path, context)
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow()
  })

  it('does not treat a pre-install profile as an active protected installation', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    expect(() => resolveActiveProfileHostLock(asar, writeDesktopProfile(root), '0.8.2')).toThrow(/importer/)
  })

  it('rejects a changed package entry route despite matching package version and module bytes', () => {
    const root = temporaryRoot()
    const files = bundleFileSpecs().map((file) => file.path === 'dsh/node_modules/@deepseek-ai/dsh-session/package.json'
      ? { ...file, content: Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-session', version: RC_VERSION, type: 'module', main: 'lib/missing.js' }) + '\n') }
      : file)
    const metadata = makeDesktopMetadata()
    const table = metadata.files as Array<{ path: string; sha256: string }>
    const manifest = files.find(file => file.path === 'dsh/node_modules/@deepseek-ai/dsh-session/package.json')!
    table.find(row => row.path === 'node_modules/@deepseek-ai/dsh-session/package.json')!.sha256 = createHash('sha256').update(manifest.content).digest('hex')
    const asar = writeAsar(files.map(file => file.path === 'dsh/desktop-runtime.json' ? { ...file, content: Buffer.from(JSON.stringify(metadata)) } : file), root)
    expect(() => resolveActiveProfileHostLock(asar, importerProfile(root), '0.8.2')).toThrow(/qualified published implementation/)
  })

  it('authenticates locally selected critical peers rather than deduplicating their claimed identity', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = importerProfile(root)
    const row = RC040_RC2_HOST_PACKAGES.find(row => row.name === '@deepseek-ai/dsh-session')!
    const packageRoot = join(profile, 'node_modules', row.name)
    mkdirSync(join(packageRoot, 'lib'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), syntheticManifestBytes(row.name, row.version!))
    writeFileSync(join(packageRoot, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    manifest.dependencies[row.name] = row.version
    writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(profile, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\npackages:\n  '${row.name}@${row.version}':\n    resolution: {integrity: ${row.integrity}}\nsnapshots: {}\n`)
    const mapPath = join(profile, 'node_modules', '.package-map.json')
    const map = JSON.parse(readFileSync(mapPath, 'utf8'))
    map.packages['.'].dependencies[row.name] = row.name
    map.packages[row.name] = { url: './' + row.name, dependencies: { [row.name]: row.name } }
    writeFileSync(mapPath, JSON.stringify(map))
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    expect(active.evaluation.status).toBe('supported')
    writeFileSync(join(packageRoot, 'lib', 'index.js'), 'export const synthetic = false\n')
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).status).toBe('unsupported')
    writeFileSync(join(packageRoot, 'lib', 'index.js'), SYNTHETIC_LIB_BYTES)
    expect(revalidateDesktopCoreLock(asar, profile, active.evaluation).digest).toBe(active.evaluation.digest)
  })

  it('refuses a receipt directory symlink before writing outside the profile', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = importerProfile(root)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(profile, '.dsh-completion-guard'), 'junction')
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrow(/physical directory/)
    expect(() => readFileSync(join(outside, 'desktop'))).toThrow()
  })

  it('inject-shape resolution and fresh revalidation agree on the digest', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = importerProfile(root)
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    expect(active.profileKind).toBe('desktop')
    expect(realpathSync(active.runtimeRoot)).toBe(realpathSync(asar))
    expect(active.evaluation.status).toBe('supported')
    const revalidated = revalidateDesktopCoreLock(asar, profile, active.evaluation)
    expect(revalidated.status).toBe('supported')
    expect(revalidated.digest).toBe(active.evaluation.digest)
  })

  it('binds archive metadata changes into the injected identity', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = importerProfile(root)
    const active = resolveActiveProfileHostLock(asar, profile, '0.8.2')
    const metadata = { ...makeDesktopMetadata(), arch: 'x64' }
    writeAsar(bundleFileSpecs({ metadata }), root)
    const changed = revalidateDesktopCoreLock(asar, profile, active.evaluation)
    expect(changed.status !== 'supported' || changed.digest !== active.evaluation.digest).toBe(true)
  })

  it('a plugin version mismatch in the profile importer refuses the desktop lock', () => {
    const root = temporaryRoot()
    const asar = writeAsar(bundleFileSpecs(), root)
    const profile = writeDesktopProfile(root, {
      withModules: true, pluginVersion: '0.8.1',
      dependencies: { 'dsh-completion-guard': '0.8.1' },
    })
    expect(() => resolveActiveProfileHostLock(asar, profile, '0.8.2')).toThrowError(/plugin identity/)
  })
})

describe('desktop host-lock identity', () => {
  it('desktop is an accepted injected profile kind and is bound into the digest', () => {
    const resolved = resolveConfig({
      hostLockPackages: RC040_RC2_HOST_PACKAGES,
      hostLockPlatform: 'posix',
      hostLockProfile: 'desktop',
    })
    expect(resolved.hostLockProfile).toBe('desktop')
    const desktop = evaluateHostLock(RC040_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'desktop' })
    const web = evaluateHostLock(RC040_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
    const headless = evaluateHostLock(RC040_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'headless' })
    expect(new Set([desktop.digest, web.digest, headless.digest]).size).toBe(3)
    expect(desktop.status).toBe('supported')
  })

  it('a desktop profile never receives the web restart capability', () => {
    const desktop = evaluateHostLock(RC040_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'desktop' })
    const web = evaluateHostLock(RC040_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
    expect(evaluateHostCapability(web, { action: 'restart', platform: 'posix', profileKind: 'web' }).status).toBe('supported')
    const restart = evaluateHostCapability(desktop, { action: 'restart', platform: 'posix', profileKind: 'desktop' })
    expect(restart.status).toBe('unavailable')
    expect(restart.reasonCode).toBe('host_capability_request_unsupported')
  })

  it('an unknown injected profile kind is still rejected by the config schema', () => {
    expect(() => resolveConfig({
      hostLockPackages: RC040_RC2_HOST_PACKAGES, hostLockPlatform: 'posix',
      hostLockProfile: 'electron' as unknown as HostProfileKind,
    })).toThrow(/hostLockProfile/)
  })
})
