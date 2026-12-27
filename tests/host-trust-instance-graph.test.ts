import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

vi.mock('../src/domain/host-contract-probe.js', async original => ({
  ...await original<typeof import('../src/domain/host-contract-probe.js')>(),
  runHostContractProbe: () => ({ schema: 'guard-host-contract/v2', checks: ['controlled_probe'], failures: [] }),
}))
vi.mock('../src/domain/audited-cohort-selection.js', async original => {
  const { auditedManifestFor } = await original<typeof import('../src/domain/audited-cohort-selection.js')>()
  const { hostManifestLoadingDigest } = await import('../src/domain/host-contract-program.js')
  return { auditedManifestFor: (version: string | undefined) => {
    if (version !== '2.0.0') return auditedManifestFor(version)
    const old = { name: '@deepseek-ai/dsh-session', version: '1.9.0', dependencies: { '@deepseek-ai/dsh-probe-leaf': '1.9.0' } }
    return { ...auditedManifestFor(undefined), hostVersion: '1.9.0', packages: [
      { name: '@deepseek-ai/dsh', version: '1.9.0', modules: { 'package.json': '0'.repeat(64) } },
      { name: old.name, version: '1.9.0', loadingDigest: hostManifestLoadingDigest(JSON.stringify(old)),
        modules: { 'package.json': '0'.repeat(64) } },
    ] }
  } }
})
import { acquireHostTrust, parseHostTrust, qualifyHostTrust, type HostProbeIdentity } from '../src/domain/host-trust.js'

function packageRow(name: string, version = '1.0.0', dependencies: Record<string, string> = {}) {
  const manifest = Buffer.from(JSON.stringify({ name, version, dependencies }))
  const header = Buffer.alloc(512)
  header.write('package/package.json')
  header.write(manifest.length.toString(8).padStart(11, '0') + '\0', 124)
  header[156] = 48
  header.fill(32, 148, 156)
  header.write([...header].reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  const bytes = gzipSync(Buffer.concat([header, manifest, Buffer.alloc((512 - manifest.length % 512) % 512), Buffer.alloc(1024)]))
  return { name, version, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), bytes }
}

function fixture() {
  const session = packageRow('@deepseek-ai/dsh-session', '1.0.0', { middle: '1.0.0' })
  const agent = packageRow('@deepseek-ai/dsh-agent', '1.0.0', { middle: '1.0.0' })
  const middle = packageRow('middle', '1.0.0', { leaf: '*' })
  const first = packageRow('leaf', '1.0.0')
  const second = packageRow('leaf', '2.0.0')
  const rows = [session, agent]
  const byIdentity = new Map([session, agent, middle, first, second].map(row => [row.name + '@' + row.version, row]))
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const [name, version, archive] = url.pathname.slice(1).split('/').map(decodeURIComponent)
    const row = byIdentity.get(name + '@' + version)
    if (!row) return new Response('', { status: 404 })
    if (archive) return new Response(new Uint8Array(row.bytes))
    return Response.json({ name, version, dist: { integrity: row.integrity, tarball: url.href + '/archive' } })
  })
  const rootInstance = (row: HostProbeIdentity) => row.name === session.name ? 'session' : 'agent'
  const dependencyIdentity = (name: string, _importer: string, _signal: AbortSignal, caller: HostProbeIdentity) => {
    const same = caller.instanceId === 'session' || caller.instanceId === 'first-middle'
    if (name === middle.name) return { ...middle, instanceId: same ? 'first-middle' : 'second-middle' }
    return { ...same ? first : second, instanceId: same ? 'first-leaf' : 'second-leaf' }
  }
  return { rows, fetcher, rootInstance, dependencyIdentity }
}

it('binds multiple versions and peer instances, deduplicates archive downloads and serializes a compact receipt reference', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-trust-instances-')))
  try {
    const { rows, fetcher, ...options } = fixture()
    const trust = await acquireHostTrust(rows, fetcher, { profileRoot: root, ...options })
    expect(trust.probeGraph?.nodes.map(node => node.id)).toEqual(['session', 'agent', 'first-middle', 'second-middle', 'first-leaf', 'second-leaf'])
    expect(trust.probeGraph?.edges).toEqual([
      { from: 'session', dependency: 'middle', to: 'first-middle' },
      { from: 'agent', dependency: 'middle', to: 'second-middle' },
      { from: 'first-middle', dependency: 'leaf', to: 'first-leaf' },
      { from: 'second-middle', dependency: 'leaf', to: 'second-leaf' },
    ])
    expect(trust.probeDependencies?.map(row => row.name + '@' + row.version)).toEqual(['middle@1.0.0', 'leaf@1.0.0', 'leaf@2.0.0'])
    expect(fetcher).toHaveBeenCalledTimes(10)
    const reference = JSON.stringify(trust)
    expect(reference).not.toContain('probeGraph')
    expect(reference).not.toContain('"modules"')
    expect(parseHostTrust(reference, root).probeGraph).toEqual(trust.probeGraph)
    expect(JSON.stringify(parseHostTrust(reference, root))).toBe(reference)
    const modified = { ...trust, probeGraph: { ...trust.probeGraph!, edges: trust.probeGraph!.edges.slice(1) } }
    expect(() => qualifyHostTrust(modified, root)).toThrow(/host_trust_contract_binding_mismatch/)
    const stripped = JSON.stringify({ ...JSON.parse(reference), binding: undefined })
    expect(() => parseHostTrust(stripped, root)).toThrow(/host_trust_contract/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(['no-instance', 'shared-critical', 'alias-instance'] as const)('refuses invalid instance binding %s', async (mode) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-trust-instances-refuse-')))
  try {
    const { rows, fetcher, rootInstance, dependencyIdentity } = fixture()
    const resolve = (...args: Parameters<typeof dependencyIdentity>) => {
      const row = dependencyIdentity(...args)
      if (mode === 'no-instance') return { ...row, instanceId: undefined }
      if (mode === 'alias-instance' && row.name === 'leaf') return { ...row, instanceId: 'same-leaf' }
      return row
    }
    await expect(acquireHostTrust(rows, fetcher, { profileRoot: root,
      rootInstance: mode === 'shared-critical' ? () => 'same-identity' : rootInstance, dependencyIdentity: resolve,
    })).rejects.toMatchObject({ code: mode === 'no-instance' ? 'host_contract_probe_dependency_unbound' : 'host_contract_probe_dependency_conflict' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('refuses a second installed instance for the same normalized importer edge', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-trust-normalized-edge-')))
  try {
    const launcher = packageRow('@deepseek-ai/dsh', '2.0.0')
    const session = packageRow('@deepseek-ai/dsh-session', '2.0.0', { '@deepseek-ai/dsh-probe-leaf': '2.0.0' })
    const leaf = packageRow('@deepseek-ai/dsh-probe-leaf', '2.0.0')
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input))
      const [name, version, archive] = url.pathname.slice(1).split('/').map(decodeURIComponent)
      const row = [launcher, session, leaf].find(item => item.name === name && item.version === version)!
      if (archive) return new Response(new Uint8Array(row.bytes))
      return Response.json({ name, version, dist: { integrity: row.integrity, tarball: url.href + '/archive' } })
    }
    let calls = 0
    await expect(acquireHostTrust([launcher, session], fetcher, { profileRoot: root,
      rootInstance: row => row.name, dependencyIdentity: () => ({ ...leaf, instanceId: 'variant-' + ++calls }),
    })).rejects.toMatchObject({ code: 'host_contract_probe_dependency_conflict' })
    expect(calls).toBe(2)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
