import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

// CG021-07: the version-admission VECTOR is judged by the OFFICIAL production
// consumer (`evaluatePluginCompatibility` from the pinned DSH app-boot
// dsh-app-boot in this repository's own dependency closure), not only by
// Guard's own floor helper. This is the same function the market/plugin
// carrier runs; the native market card remains a separate Codex acceptance.
function loadAppBoot(): { evaluatePluginCompatibility: (manifest: unknown, exemptions?: unknown, runtimeVersion?: string) => { requirements: Record<string, string>; exempted?: boolean } | undefined } {
  // Follow the actual locked producer -> shell-env -> app-boot dependency
  // route. pnpm may hash virtual-store directory names on Windows.
  const root = createRequire(import.meta.url)
  const producer = createRequire(root.resolve('@deepseek-ai/dsh-tool-bash'))
  const shellEnv = createRequire(producer.resolve('@deepseek-ai/dsh-shell-env'))
  const entry = shellEnv.resolve('@deepseek-ai/dsh-app-boot')
  const actual = JSON.parse(readFileSync(shellEnv.resolve('@deepseek-ai/dsh-app-boot/package.json'), 'utf8'))
  // The installed build baseline moved to 0.4.0-rc.2; every audited cohort
  // stays a legitimate pin source, so select the manifest matching the
  // resolved version (older rows remain historical evidence).
  const rc2Audit = JSON.parse(readFileSync(new URL('../manifests/rc021-rc2-byte-audit.json', import.meta.url), 'utf8')) as {
    packages: Array<{ name: string; version: string; modules: Record<string, string> }>
  }
  const rc3Audit = JSON.parse(readFileSync(new URL('../manifests/rc021-rc3-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc5Audit = JSON.parse(readFileSync(new URL('../manifests/rc021-rc5-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc022rc1Audit = JSON.parse(readFileSync(new URL('../manifests/rc022-rc1-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc022rc2Audit = JSON.parse(readFileSync(new URL('../manifests/rc022-rc2-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc022rc3Audit = JSON.parse(readFileSync(new URL('../manifests/rc022-rc3-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc022rc5Audit = JSON.parse(readFileSync(new URL('../manifests/rc022-rc5-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc030rc5Audit = JSON.parse(readFileSync(new URL('../manifests/rc030-rc5-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc040rc2Audit = JSON.parse(readFileSync(new URL('../manifests/rc040-rc2-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const rc040rc1Audit = JSON.parse(readFileSync(new URL('../manifests/rc040-rc1-byte-audit.json', import.meta.url), 'utf8')) as typeof rc2Audit
  const audit = actual.version === '0.4.0-rc.2' ? rc040rc2Audit
    : actual.version === '0.4.0-rc.1' ? rc040rc1Audit
    : actual.version === '0.3.0-rc.5' ? rc030rc5Audit
    : actual.version === '0.2.2-rc.5' ? rc022rc5Audit
    : actual.version === '0.2.2-rc.3' ? rc022rc3Audit
    : actual.version === '0.2.2-rc.2' ? rc022rc2Audit
    : actual.version === '0.2.2-rc.1' ? rc022rc1Audit
    : actual.version === '0.2.1-rc.5' ? rc5Audit : actual.version === '0.2.1-rc.3' ? rc3Audit : rc2Audit
  const pinned = audit.packages.find(row => row.name === '@deepseek-ai/dsh-app-boot')
  if (!pinned || actual.name !== pinned.name || actual.version !== pinned.version
    || !readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8').includes(`'${pinned.name}@${pinned.version}':`)
    || createHash('sha256').update(readFileSync(entry)).digest('hex') !== pinned.modules['lib/index.js']) {
    throw new Error('fixture: resolved official app-boot identity differs from pinned lock/audit')
  }
  return shellEnv('@deepseek-ai/dsh-app-boot')
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string
  engines: Record<string, string>
  dsh: { engines: Record<string, string> }
  peerDependencies: Record<string, string>
}

describe('CG021-07: official app-boot admission over the 0.4.0-rc.2 floor', () => {
  const { evaluatePluginCompatibility } = loadAppBoot()

  it('keeps the shipped dual-layer declaration consistent', () => {
    expect(manifest.engines.dsh).toBe('>=0.4.0-rc.2')
    expect(manifest.dsh.engines.dsh).toBe('>=0.4.0-rc.2')
    expect(manifest.peerDependencies['@deepseek-ai/cordis']).toBe('>=4.3.0')
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (name === '@deepseek-ai/cordis') continue
      expect(range, name).toBe('>=0.4.0-rc.2')
    }
  })

  it('admits the floor, later RCs, stable and future versions through the REAL consumer', () => {
    for (const version of ['0.4.0-rc.2', '0.4.0-rc.2+build.7', '0.4.0-rc.3', '0.4.0-rc.10', '0.4.0', '0.4.1-rc.1', '0.4.1', '0.5.0-rc.1', '0.5.0', '1.0.0']) {
      expect(evaluatePluginCompatibility(manifest, {}, version), version).toBeUndefined()
    }
  })

  it('refuses the previous DSH line and earlier 0.4.0 prereleases with the declared engines range', () => {
    for (const version of ['0.2.0-rc.2', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.2+build.7', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.1', '0.2.2-rc.0', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.2+build.7', '0.2.2-rc.3', '0.2.2-rc.3+build.7', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.2-rc.5+build.7', '0.2.2-rc.10', '0.2.2', '0.2.3-rc.1', '0.2.3', '0.2.2-alpha.3', '0.2.2-beta.1', '0.3.0-alpha.3', '0.3.0-beta.1', '0.3.0-rc.0', '0.3.0-rc.1', '0.3.0-rc.1+build.7', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.3+build.7', '0.3.0-rc.4', '0.3.0-rc.4+build.7', '0.3.0-rc.5', '0.3.0-rc.5+build.7', '0.3.0-rc.6', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.3.1', '0.4.0-alpha.1', '0.4.0-beta.1', '0.4.0-rc.0', '0.4.0-rc.1']) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      expect(issue, version).toMatchObject({ requirements: { 'engines.dsh': '>=0.4.0-rc.2' }, exempted: false })
    }
  })

  it('reproduces recorded historical and current SemVer rows with the pinned semver and official consumer', () => {
    const root = createRequire(import.meta.url)
    const producer = createRequire(root.resolve('@deepseek-ai/dsh-tool-bash'))
    const shellEnv = createRequire(producer.resolve('@deepseek-ai/dsh-shell-env'))
    const boot = createRequire(shellEnv.resolve('@deepseek-ai/dsh-app-boot'))
    const semver = boot('semver') as { satisfies: (version: string, range: string, options?: { includePrerelease: boolean }) => boolean }
    const semverPackage = boot('semver/package.json') as { version: string }
    const matrix = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v134.json', import.meta.url), 'utf8')) as {
      range: string; semver_version: string; cases: Array<{ version: string; plain_satisfies: boolean; includePrerelease_true: boolean }>
    }
    // The v134 matrix stays frozen 0.13.4 evidence; the current manifest
    // floor is checked directly below without rewriting the archive.
    expect(matrix.range).toBe('>=0.2.2-rc.5')
    expect(matrix.semver_version).toBe('7.8.5')
    for (const row of matrix.cases) {
      expect(semver.satisfies(row.version, matrix.range), row.version).toBe(row.plain_satisfies)
      expect(semver.satisfies(row.version, matrix.range, { includePrerelease: true }), row.version).toBe(row.includePrerelease_true)
    }
    const v151 = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v151.json', import.meta.url), 'utf8')) as typeof matrix
    expect(v151.range).toBe('>=0.3.0-rc.5')
    expect(semverPackage.version).toBe(v151.semver_version)
    for (const row of v151.cases) {
      expect(semver.satisfies(row.version, v151.range), row.version).toBe(row.plain_satisfies)
      expect(semver.satisfies(row.version, v151.range, { includePrerelease: true }), row.version).toBe(row.includePrerelease_true)
    }
    const cases = [
      ['0.3.0-rc.5', false, false], ['0.3.99', false, false], ['0.4.0-beta.1', false, false],
      ['0.4.0-rc.1', false, false], ['0.4.0-rc.2', true, true], ['0.4.0-rc.3', true, true], ['0.4.0', true, true],
      ['0.4.1-rc.1', false, true], ['0.5.0-rc.1', false, true], ['1.0.0', true, true],
    ] as const
    for (const [version, plain, includePrerelease] of cases) {
      expect(semver.satisfies(version, manifest.engines.dsh), version).toBe(plain)
      expect(semver.satisfies(version, manifest.engines.dsh, { includePrerelease: true }), version).toBe(includePrerelease)
      expect(evaluatePluginCompatibility(manifest, {}, version) === undefined, version).toBe(includePrerelease)
    }
  })

  it('fails closed on an unparseable runtime version instead of admitting it', () => {
    expect(() => evaluatePluginCompatibility(manifest, {}, 'nonsense-v')).toThrow()
    expect(() => evaluatePluginCompatibility(manifest, {}, '01.2.0')).toThrow()
  })

  it('without top-level engines the dsh peers decide; workspace peer ranges refer to the running runtime', () => {
    const { engines: _engines, ...peersOnly } = manifest
    expect(evaluatePluginCompatibility(peersOnly, {}, '0.4.0-rc.2')).toBeUndefined()
    const below = evaluatePluginCompatibility(peersOnly, {}, '0.2.1-rc.1')
    expect(below?.requirements).toMatchObject({ '@deepseek-ai/dsh-session': '>=0.4.0-rc.2' })
    // The peers-only surface accepts workspace ranges the way production
    // carriers emit them: they resolve against the CURRENT runtime — i.e. a
    // workspace peer always satisfies whatever runtime is running, which is
    // exactly why the shipped manifest declares explicit ranges instead.
    const workspacePeers = {
      ...peersOnly,
      peerDependencies: Object.fromEntries(Object.entries(peersOnly.peerDependencies)
        .map(([name, range]) => [name, name === '@deepseek-ai/cordis' ? range : 'workspace:^'])),
    }
    expect(evaluatePluginCompatibility(workspacePeers, {}, '0.2.2-rc.2')).toBeUndefined()
    expect(evaluatePluginCompatibility(workspacePeers, {}, '0.2.0-rc.2')).toBeUndefined()
  })

  it('a top-level engines.dsh decides ALONE: the nested dsh.engines field is not the consumer gate', () => {
    // This documents why both layers must carry the SAME range in the real
    // manifest: a consumer that only reads the top-level field must not be
    // silently stricter or looser than one reading the nested one.
    const strictNested = { ...manifest, dsh: { ...manifest.dsh, engines: { dsh: '>=9.9.9' } } }
    expect(evaluatePluginCompatibility(strictNested, {}, '0.4.0-rc.2')).toBeUndefined()
    const strictTop = { ...manifest, engines: { ...manifest.engines, dsh: '>=9.9.9' } }
    expect(evaluatePluginCompatibility(strictTop, {}, '0.4.0-rc.2')?.requirements['engines.dsh']).toBe('>=9.9.9')
  })

  it('a nested-only declaration still admits through the peers at the floor', () => {
    const nestedOnly = { ...manifest, engines: { node: manifest.engines.node } }
    delete (nestedOnly as Record<string, unknown>).engines
    ;(nestedOnly as Record<string, unknown>).dsh = manifest.dsh
    expect(evaluatePluginCompatibility(nestedOnly, {}, '0.4.0-rc.2')).toBeUndefined()
    expect(evaluatePluginCompatibility(nestedOnly, {}, '0.2.1-rc.1')).toBeDefined()
  })
})
