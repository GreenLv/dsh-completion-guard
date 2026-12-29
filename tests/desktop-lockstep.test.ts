import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import qualification from '../src/domain/desktop-distribution-manifest.js'
import { reusableDesktopLauncher } from '../src/domain/host-desktop-distribution.js'
import { identicalReleaseFiles } from '../src/domain/host-trust.js'
import audit from '../src/domain/rc040-rc2-byte-audit-manifest.js'

function identity(version = '0.4.0-rc.3') {
  return { platform: 'darwin', arch: 'arm64', hostVersion: version, desktopVersion: version, runtimeVersion: version,
    pnpmVersion: '11.28.5', headerSha256: '1'.repeat(64), desktopManifestSha256: '2'.repeat(64),
    manifest: { name: '@deepseek-ai/dsh-desktop', version, dshBuildCommit: '3'.repeat(40), dshBuildDirty: false } }
}

it.each(['0.4.0-rc.2', '0.4.0-rc.3', '0.4.0', '0.5.0'])('binds only the reviewed launcher to a new %s carrier', version => {
  const first = identity(version)
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64']]) {
    const build = { ...first, platform, arch }
    const rule = reusableDesktopLauncher(build)
    expect(rule?.files).toEqual([])
    expect(rule?.electronLauncher).toEqual(qualification.reviewedElectronLauncher)
    expect(rule?.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(reusableDesktopLauncher({ ...build, headerSha256: 'a'.repeat(64) })?.digest).not.toBe(rule?.digest)
  }
})

it('cannot rescue a failed registered build or a conflicting identity', () => {
  for (const entry of qualification.distributions) {
    expect(reusableDesktopLauncher({ ...identity(), headerSha256: entry.asarHeaderSha256 })).toBeUndefined()
  }
  const clean = identity()
  for (const patch of [{ arch: 'x64' }, { platform: 'linux' }, { runtimeVersion: '0.5.0' },
    { desktopVersion: '0.4.0' }, { headerSha256: '' }, { desktopManifestSha256: 'missing' }, { pnpmVersion: '12.0.0' }]) {
    expect(reusableDesktopLauncher({ ...clean, ...patch })).toBeUndefined()
  }
  for (const patch of [{ name: 'other' }, { version: '0.4.0' }, { dshBuildCommit: '0'.repeat(40) },
    { dshBuildCommit: 'main' }, { dshBuildDirty: undefined }, { dshBuildDirty: true }]) {
    expect(reusableDesktopLauncher({ ...clean, manifest: { ...clean.manifest, ...patch } })).toBeUndefined()
  }
  expect(reusableDesktopLauncher(identity('0.4.0-rc.1'))).toBeUndefined()
})

it('only permits literal internal version changes, even when an unrelated field equals the release number', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const name = '@deepseek-ai/dsh', version = '0.5.0'
  const json = (v: string, external = audit.hostVersion) => JSON.stringify({
    name, version: v, dependencies: { '@deepseek-ai/dsh-session': v, other: external }, description: 'fixture',
  })
  const files = { 'package.json': sha(json(audit.hostVersion)), 'lib/index.js': sha('code') }
  const baseline = { ...audit, packages: [{ ...audit.packages[0], name, version: audit.hostVersion, modules: files }] }
  const check = (text: string, extra = {}) => identicalReleaseFiles({
    name, version, integrity: 'changed', modules: { ...files, 'package.json': sha(text), ...extra },
  }, Buffer.from(text), baseline, version)
  expect(check(json(version))).toBe(true)
  expect(check(json(version, version))).toBe(false)
  expect(check(json(version) + ' ')).toBe(false)
  expect(check(json(version), { 'lib/index.js': sha('changed') })).toBe(false)
  expect(check(json(version), { 'extra.json': sha('{}') })).toBe(false)
})
