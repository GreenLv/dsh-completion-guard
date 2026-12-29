import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { evaluateGraphDerivedHostLock, evaluateHostLock, HOST_COHORTS } from '../src/domain/host-lock.js'
import { evaluateConfiguredHostLock } from '../src/domain/host-resolver.js'
import type { PackageRow } from '../src/domain/digest.js'
import {
  evaluateMinimumHostVersion,
  HOST_VALIDATED_VERSIONS,
  MIN_SUPPORTED_HOST_VERSION,
  satisfiesSupportedHostRange,
  SUPPORTED_HOST_RANGE,
} from '../src/domain/host-version.js'
import { RC022_RC1_HOST_PACKAGES } from '../src/domain/rc022-rc1-host.js'
import { RC022_RC2_HOST_PACKAGES } from '../src/domain/rc022-rc2-host.js'
import { RC022_RC5_HOST_PACKAGES } from '../src/domain/rc022-rc5-host.js'
import { RC040_RC2_HOST_PACKAGES } from '../src/domain/rc040-rc2-host.js'
import { RC021_RC5_HOST_PACKAGES } from '../src/domain/rc021-rc5-host.js'
import { RC020_RC2_HOST_PACKAGES } from '../src/domain/rc020-rc2-host.js'

describe('0.16.1 floor-admission host version policy', () => {
  // Independent row-verifier oracle for the pure helper (not provenance acquisition): a row's integrity is valid
  // only when the install lockfile declares the same package@version with the
  // same SRI (production must additionally acquire registry metadata and archive bytes).
  const lockYaml = [
    "lockfileVersion: '9.0'", '', 'packages:',
    ...RC040_RC2_HOST_PACKAGES.map((row) => [
      `  '${row.name}@0.4.1-rc.1':`,
      `    resolution: {integrity: ${row.integrity}}`,
      '',
    ]).flat(),
    'snapshots:', '',
  ].join('\n')
  const verifyFromLock = (row: PackageRow): boolean =>
    row.integrity !== undefined && lockYaml.includes(`'${row.name}@${row.version}':`)
    && lockYaml.includes(row.integrity!)
  it('version admission: floor, later same-tuple RC, stable, patch/minor RC and higher major admit; below-floor refuses', () => {
    expect(SUPPORTED_HOST_RANGE).toBe('>=0.4.0-rc.2')
    for (const version of ['0.4.0-rc.2', '0.4.0-rc.2+build.7', '0.4.0-rc.3', '0.4.0-rc.10', '0.4.0', '0.4.1-rc.1', '0.4.1', '0.5.0-rc.1', '0.5.0', '1.0.0', '9.9.9']) {
      expect(satisfiesSupportedHostRange(version), version).toBe(true)
      expect(evaluateMinimumHostVersion(version)).toMatchObject({ status: 'supported', reasonCode: 'host_version_supported' })
    }
    for (const version of ['0.1.7-rc.2', '0.1.8', '0.2.0-alpha.9', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.0', '0.2.1-rc.0', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.3', '0.2.2-beta.1', '0.2.2-rc.0', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.2+build.7', '0.2.2-rc.3', '0.2.2-rc.3+build.7', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.2-rc.5+build.7', '0.2.2-rc.10', '0.2.2', '0.2.3-rc.1', '0.2.3', '0.3.0-alpha.3', '0.3.0-beta.1', '0.3.0-rc.0', '0.3.0-rc.1', '0.3.0-rc.1+build.7', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.3+build.7', '0.3.0-rc.4', '0.3.0-rc.4+build.7', '0.3.0-rc.5', '0.3.0-rc.5+build.7', '0.3.0-rc.6', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.3.1', '0.4.0-alpha.1', '0.4.0-beta.1', '0.4.0-rc.0', '0.4.0-rc.1']) {
      expect(satisfiesSupportedHostRange(version), version).toBe(false)
      expect(evaluateMinimumHostVersion(version)).toMatchObject({ status: 'below_minimum', reasonCode: 'host_version_below_minimum' })
    }
    for (const bad of ['01.2.0', '0.2.1-rc.01', '0.2.1+bad..meta', '0.2.1-', 'v0.2.2']) expect(evaluateMinimumHostVersion(bad).status, bad).toBe('unparseable')
    expect(evaluateMinimumHostVersion('nonsense-v')).toMatchObject({ status: 'unparseable' })
  })

  it('the validated-versions list is an evidence ledger, not an admission whitelist', () => {
    // The new floor is admitted without fabricating a first-hand native
    // validation row; evidence rows are appended only from actual validation.
    expect(HOST_VALIDATED_VERSIONS).toContain(MIN_SUPPORTED_HOST_VERSION)
    // A future version admits even though it has NO evidence row…
    expect(satisfiesSupportedHostRange('9.9.9')).toBe(true)
    expect(HOST_VALIDATED_VERSIONS).not.toContain('9.9.9')
    // …and the ledger name/shape states evidence, not admission. The
    // pre-floor rows keep their historical standing below the current floor.
    expect(HOST_VALIDATED_VERSIONS).toContain('0.2.0-rc.2')
    expect(HOST_VALIDATED_VERSIONS).toContain('0.2.1-rc.5')
    expect(HOST_VALIDATED_VERSIONS).toContain('0.2.2-rc.2')
    expect(HOST_VALIDATED_VERSIONS).toContain('0.2.2-rc.3')
    expect(HOST_VALIDATED_VERSIONS).toContain('0.3.0-rc.5')
    expect(HOST_VALIDATED_VERSIONS.at(-1)).toBe('0.4.0-rc.2')
    expect(new Set(HOST_VALIDATED_VERSIONS).size).toBe(HOST_VALIDATED_VERSIONS.length)
  })

  it('the pure evaluator binds a verified future graph rebinds to a graph-derived cohort', () => {
    // Future manifests: same audited package names, version 0.4.1-rc.1, real
    // byte digests in the lockfile (install-time evidence).
    const rows = RC040_RC2_HOST_PACKAGES.map((row) => ({ ...row, version: '0.4.1-rc.1' }))
    const rebound = evaluateGraphDerivedHostLock(rows, { platform: 'posix', profileKind: 'web' }, verifyFromLock)
    expect(rebound.status).toBe('supported')
    expect(rebound.auditProvenance).toBe('graph-derived-rebind-pending-native-audit')
    expect(rebound.cohortId).toMatch(/^graph-derived-/)
    expect(rebound.packages.every((row) => row.version === '0.4.1-rc.1')).toBe(true)
    expect(rebound.hostVersion).toMatchObject({ status: 'supported', version: '0.4.1-rc.1' })
    // The registered rc.5 cohort is now below the raised floor and refuses at
    // the version gate; the retained 0.2.2-rc.2 and 0.2.2-rc.1 rows match no
    // active cohort any more (the version floor decides last in the production
    // combination, as for every retired cohort row).
    expect(evaluateHostLock(RC022_RC5_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_mismatch',
    })
    expect(evaluateConfiguredHostLock(RC022_RC5_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
    })
    expect(evaluateHostLock(RC022_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_mismatch',
    })
    // The retained rc.1 graph matches no active cohort either: the graph
    // verdict is reported on its own (the version floor decides last in the
    // production combination, as for every retired cohort row).
    expect(evaluateHostLock(RC022_RC1_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_mismatch',
    })
    // The formerly audited 0.2.2-rc.2 and 0.2.1-rc.5 cohorts are historical
    // evidence below the raised floor and refuse at the version gate (the
    // configured-lock entry checks the version gate before the graph identity).
    expect(evaluateConfiguredHostLock(RC022_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
    })
    expect(evaluateConfiguredHostLock(RC021_RC5_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })).toMatchObject({
      status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
    })
    // The superseded 0.2.0-rc.2 graph keeps its published identity but no
    // longer matches any cohort: the graph verdict is reported on its own
    // (the version floor decides last in the production combination).
    for (const platform of ['posix', 'windows'] as const) {
      const evaluation = evaluateHostLock(RC020_RC2_HOST_PACKAGES, { platform })
      expect(evaluation.status).toBe('unsupported')
      expect(evaluation.reasonCode).toBe('host_lock_version_mismatch')
    }
  })

  it('a future graph whose lockfile lacks the claimed SRI never rebinds', () => {
    // Integrity self-reported by rows but ABSENT from the install lockfile:
    // self-report is not install-time evidence.
    const rows = RC040_RC2_HOST_PACKAGES.map((row) => ({ ...row, version: '0.4.1-rc.1' }))
    const rebound = evaluateGraphDerivedHostLock(rows, { platform: 'posix', profileKind: 'web' }, () => false)
    expect(rebound.status).toBe('unsupported')
    expect(rebound.reasonCode).toBe('host_lock_integrity_mismatch')
    // A forged integrity value fails the same evidence check: the real
    // verifier (production wiring reads the install lockfile) does not find
    // the forged digest, so self-report never proves identity.
    const forged = evaluateGraphDerivedHostLock(
      RC040_RC2_HOST_PACKAGES.map((row) => ({ ...row, integrity: 'sha512-forged' })),
      { platform: 'posix', profileKind: 'web' }, verifyFromLock,
    )
    expect(forged.status).toBe('unsupported')
    expect(forged.reasonCode).toBe('host_lock_integrity_mismatch')
  })

  it('below-floor future-shaped graphs refuse at the version gate inside the rebind', () => {
    const rows = RC040_RC2_HOST_PACKAGES.map((row) => ({ ...row, version: '0.3.0-rc.1' }))
    const rebound = evaluateGraphDerivedHostLock(rows, { platform: 'posix', profileKind: 'web' }, () => true)
    expect(rebound.status).toBe('unsupported')
    expect(rebound.reasonCode).toBe('host_lock_version_below_minimum')
    expect(HOST_COHORTS.map((cohort) => cohort.id)).toEqual(['dsh-0.4.0-rc.2-core-v1'])
  })

  it('the floor SemVer matrix matches the recorded consumer evidence', () => {
    // The v120 matrix stays the recorded 0.12.x consumer evidence for the
    // 0.2.1-rc.3 floor; the v130 matrix below carries the 0.13.0 floor.
    const matrix = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v120.json', import.meta.url), 'utf8'))
    expect(matrix.range).toBe('>=0.2.1-rc.3')
    // includePrerelease:true reproduces the declared floor; the PLAIN npm
    // range does NOT admit later-tuple RCs (0.2.2-rc.1, 0.3.0-rc.1) — the
    // recorded consumer limitation.
    for (const c of matrix.cases as Array<{ version: string; plain_satisfies: boolean; includePrerelease_true: boolean }>) {
      if (c.version === '0.2.2-rc.1' || c.version === '0.3.0-rc.1') {
        expect(c.plain_satisfies, `${c.version} plain`).toBe(false)
        expect(c.includePrerelease_true, `${c.version} includePrerelease`).toBe(true)
      }
    }
    const v130 = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v130.json', import.meta.url), 'utf8'))
    expect(v130.range).toBe('>=0.2.2-rc.1')
    // The v130 row is FROZEN 0.13.0 consumer evidence: it records the floor
    // as it was, so its 0.2.2-rc.1 admissions are historical facts, not
    // current runtime verdicts. Its internal plain/includePrerelease split
    // stays the recorded limitation; the runtime comparison runs on v134.
    for (const c of v130.cases as Array<{ version: string; plain_satisfies: boolean; includePrerelease_true: boolean }>) {
      if (c.version === '0.2.3-rc.1' || c.version === '0.3.0-rc.1') {
        expect(c.plain_satisfies, `${c.version} plain`).toBe(false)
        expect(c.includePrerelease_true, `${c.version} includePrerelease`).toBe(true)
      }
    }
    const v131 = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v131.json', import.meta.url), 'utf8'))
    expect(v131.range).toBe('>=0.2.2-rc.2')
    // The v131 row is FROZEN 0.13.1 consumer evidence; the runtime comparison
    // for the current floor runs on v134 below.
    for (const c of v131.cases as Array<{ version: string; plain_satisfies: boolean; includePrerelease_true: boolean }>) {
      if (c.version === '0.2.3-rc.1' || c.version === '0.3.0-rc.1') {
        expect(c.plain_satisfies, `${c.version} plain`).toBe(false)
        expect(c.includePrerelease_true, `${c.version} includePrerelease`).toBe(true)
      }
    }
    const v132 = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v132.json', import.meta.url), 'utf8'))
    expect(v132.range).toBe('>=0.2.2-rc.3')
    expect(v132.cases.find((row: { version: string }) => row.version === '0.2.2-rc.3').includePrerelease_true).toBe(true)
    const v134 = JSON.parse(readFileSync(new URL('../benchmarks/incidents/acceptance/semver-matrix-v134.json', import.meta.url), 'utf8'))
    expect(v134.range).toBe('>=0.2.2-rc.5')
    // The v134 matrix stays frozen 0.13.4 evidence; the current >=0.4.0-rc.2
    // floor boundary is asserted directly above without rewriting history.
  })
})
