import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { createCliProbeResolver, verifyCliProbeGraph } from '../src/domain/host-cli-probe.js'
import type { HostProbeIdentity, HostProbeNode } from '../src/domain/host-probe-graph.js'
import type { HostRebindTrust, HostTrustedPackage } from '../src/domain/host-trust.js'

const launcher = '@deepseek-ai/dsh'
const firstName = '@deepseek-ai/dsh-session'
const secondName = '@deepseek-ai/dsh-agent'
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64')
const digest = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex')

function fixture(layout: 'isolated' | 'hoisted') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-cli-instances-')))
  const runtime = join(root, 'runtime'), profile = join(root, 'profile')
  const modules = join(runtime, 'node_modules')
  mkdirSync(profile)
  const records: Record<string, { url: string; dependencies: Record<string, string> }> = {}
  const make = (name: string, version: string, location: string, dependencies: Record<string, string> = {}) => {
    const path = join(modules, ...location.split('/'))
    const key = layout === 'hoisted' ? location : name + '@' + version
    mkdirSync(join(path, 'lib'), { recursive: true })
    const manifest = JSON.stringify({ name, version, type: 'module', main: './lib/index.js', dependencies })
    const source = 'export const example = true\n'
    writeFileSync(join(path, 'package.json'), manifest)
    writeFileSync(join(path, 'lib/index.js'), source)
    records[key] = { url: './' + location, dependencies: { [name]: key } }
    return { path, key, identity: { name, version, integrity,
      modules: { 'package.json': digest(manifest), 'lib/index.js': digest(source) } } }
  }
  const host = make(launcher, '2.0.0', launcher)
  const first = make(firstName, '2.0.0', firstName, { shared: '^1' })
  const second = make(secondName, '2.0.0', secondName, { shared: '^2' })
  const firstShared = make('shared', '1.0.0', firstName + '/node_modules/shared')
  const secondShared = make('shared', '2.0.0', 'shared')
  if (layout === 'isolated') {
    records[first.key].dependencies.shared = firstShared.key
    records[second.key].dependencies.shared = secondShared.key
  }
  records['.'] = { url: '..', dependencies: { [launcher]: host.key, [firstName]: first.key, [secondName]: second.key,
    shared: secondShared.key } }
  const writeMap = () => writeFileSync(join(modules, '.package-map.json'), JSON.stringify({ packages: records }))
  writeMap()
  const packages = [host, first, second, firstShared, secondShared]
  writeFileSync(join(runtime, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\npackages:\n"
    + packages.map(({ identity: row }) => `  '${row.name}@${row.version}':\n    resolution: {integrity: ${integrity}}\n`).join(''))
  return { root, runtime, profile, records, writeMap, host, first, second, firstShared, secondShared }
}

function obtain(f: ReturnType<typeof fixture>) {
  const resolver = createCliProbeResolver(f.runtime, f.profile)
  const signal = AbortSignal.timeout(10_000)
  const root = (pkg: HostTrustedPackage) => ({ ...pkg, instanceId: resolver.rootInstance(pkg) })
  const left = root(f.first.identity), right = root(f.second.identity)
  const dependency = (name: string, row: HostProbeIdentity) => resolver.dependencyIdentity(name, row.name, signal, row)
  const first = dependency('shared', left)
  const second = dependency('shared', right)
  const rootNodes = [root(f.host.identity), left, right]
  const node = (row: HostProbeIdentity): HostProbeNode => ({
    id: row.instanceId!, name: row.name, version: row.version!, integrity: row.integrity!,
  })
  const trust: HostRebindTrust = { schema: 'dsh-host-registry-trust/v1', source: 'https://registry.npmjs.org/',
    qualification: 'guard-host-contract/v2', binding: 'instance-graph/v1',
    contract: { schema: 'guard-host-contract/v2', receiptDigest: '', bindingDigest: '', conditionsDigest: '' },
    packages: [f.host.identity, f.first.identity, f.second.identity],
    probeDependencies: [f.firstShared.identity, f.secondShared.identity],
    probeGraph: { roots: Object.fromEntries(rootNodes.map(row => [row.name, row.instanceId!])), nodes: [...rootNodes, first, second].map(node),
      edges: [{ from: left.instanceId, dependency: 'shared', to: first.instanceId! },
        { from: right.instanceId, dependency: 'shared', to: second.instanceId! }] } }
  return { trust, first, second }
}

it.each(['isolated', 'hoisted'] as const)('revalidates two versions scoped to different callers in %s installations', (layout) => {
  const f = fixture(layout)
  try {
    const result = obtain(f)
    expect(result.first.version).toBe('1.0.0')
    expect(result.second.version).toBe('2.0.0')
    expect(result.first.instanceId).not.toBe(result.second.instanceId)
    expect(() => verifyCliProbeGraph(f.runtime, f.profile, result.trust)).not.toThrow()
    const body = join(f.firstShared.path, 'lib/index.js')
    const original = readFileSync(body)
    writeFileSync(body, 'export const modified = true\n')
    expect(() => verifyCliProbeGraph(f.runtime, f.profile, result.trust)).toThrow(/host_lock_installed_graph_drift/)
    writeFileSync(body, original)
    expect(() => verifyCliProbeGraph(f.runtime, f.profile, result.trust)).not.toThrow()

    const shadow = join(f.second.path, 'lib/node_modules/shared')
    mkdirSync(dirname(shadow), { recursive: true })
    symlinkSync(f.firstShared.path, shadow, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => verifyCliProbeGraph(f.runtime, f.profile, result.trust)).toThrow(/host_contract_probe_dependency_conflict/)
  } finally { rmSync(f.root, { force: true, recursive: true }) }
})

it('rejects a physical nested package that disagrees with an isolated map edge', () => {
  const f = fixture('isolated')
  try {
    f.records[f.first.key].dependencies.shared = f.secondShared.key
    f.records['.'].dependencies.alternate = f.firstShared.key
    f.writeMap()
    expect(() => obtain(f)).toThrow(/host_contract_probe_dependency_conflict/)
  } finally { rmSync(f.root, { force: true, recursive: true }) }
})

it('rejects a hoisted profile shadow that is missing from its installation index', () => {
  const f = fixture('hoisted')
  try {
    delete f.records[f.firstShared.key]
    f.writeMap()
    expect(() => obtain(f)).toThrow(/host_contract_probe_dependency_unbound/)
  } finally { rmSync(f.root, { force: true, recursive: true }) }
})

it('detects an instance edge redirected to another already installed version', () => {
  const f = fixture('hoisted')
  try {
    const { trust } = obtain(f)
    const [first, second] = trust.probeGraph!.edges
    first.to = second.to
    expect(() => verifyCliProbeGraph(f.runtime, f.profile, trust)).toThrow(/host_contract_probe_dependency_conflict/)
  } finally { rmSync(f.root, { force: true, recursive: true }) }
})
