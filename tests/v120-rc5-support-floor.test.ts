import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACTIVE_HOST_COHORT_ID, EXPECTED_HOST_PACKAGES, evaluateGraphDerivedHostLock } from '../src/domain/host-lock.js'
import { evaluateConfiguredHostLock } from '../src/domain/host-resolver.js'
import { auditedManifestFor } from '../src/domain/audited-cohort-selection.js'
import { RC021_RC3_HOST_PACKAGES } from '../src/domain/rc021-rc3-host.js'
import { RC021_RC2_HOST_PACKAGES } from '../src/domain/rc021-rc2-host.js'
import { RC021_RC5_HOST_PACKAGES } from '../src/domain/rc021-rc5-host.js'
import { RC022_RC1_HOST_PACKAGES } from '../src/domain/rc022-rc1-host.js'
import { RC022_RC2_HOST_PACKAGES } from '../src/domain/rc022-rc2-host.js'
import { RC022_RC3_HOST_PACKAGES } from '../src/domain/rc022-rc3-host.js'
import { RC022_RC5_HOST_PACKAGES } from '../src/domain/rc022-rc5-host.js'
import { RC030_RC2_HOST_PACKAGES } from '../src/domain/rc030-rc2-host.js'
import { RC030_RC4_HOST_PACKAGES } from '../src/domain/rc030-rc4-host.js'
import { RC030_RC5_HOST_PACKAGES } from '../src/domain/rc030-rc5-host.js'
import { RC040_RC1_HOST_PACKAGES } from '../src/domain/rc040-rc1-host.js'
import { RC040_RC2_HOST_PACKAGES } from '../src/domain/rc040-rc2-host.js'

describe('0.16.1 >=0.4.0-rc.2 floor and default production contract', () => {
  it('admits 0.4.0-rc.2 and preserves the exact historical cohorts', () => {
    const manifest = JSON.parse(readFileSync('manifests/supported-host.v1.json', 'utf8'))
    expect(manifest.cohorts.map((row: { id: string }) => row.id)).toEqual(['dsh-0.4.0-rc.2-core-v1'])
    expect(manifest.cohorts[0].packages).toEqual(RC040_RC2_HOST_PACKAGES)
    expect(manifest.historicalCohorts.map((row: { id: string }) => row.id)).toEqual([
      'dsh-0.4.0-rc.1-core-v1',
      'dsh-0.3.0-rc.5-core-v1', 'dsh-0.3.0-rc.4-core-v1', 'dsh-0.3.0-rc.2-core-v1', 'dsh-0.2.2-rc.5-core-v1', 'dsh-0.2.2-rc.3-core-v1', 'dsh-0.2.2-rc.2-core-v1', 'dsh-0.2.2-rc.1-core-v1',
      'dsh-0.2.1-rc.5-core-v1', 'dsh-0.2.1-rc.3-core-v1', 'dsh-0.2.1-rc.2-core-v1',
    ])
    expect(manifest.historicalCohorts.map((row: { packages: unknown }) => row.packages)).toEqual([
      RC040_RC1_HOST_PACKAGES,
      RC030_RC5_HOST_PACKAGES, RC030_RC4_HOST_PACKAGES, RC030_RC2_HOST_PACKAGES, RC022_RC5_HOST_PACKAGES, RC022_RC3_HOST_PACKAGES, RC022_RC2_HOST_PACKAGES, RC022_RC1_HOST_PACKAGES,
      RC021_RC5_HOST_PACKAGES, RC021_RC3_HOST_PACKAGES, RC021_RC2_HOST_PACKAGES,
    ])
    expect(ACTIVE_HOST_COHORT_ID).toBe('dsh-0.4.0-rc.2')
    expect(EXPECTED_HOST_PACKAGES).toEqual(RC040_RC2_HOST_PACKAGES)
    expect(auditedManifestFor('0.3.0-rc.2').hostVersion).toBe('0.3.0-rc.2')
    expect(auditedManifestFor('0.3.0-rc.4').hostVersion).toBe('0.3.0-rc.4')
    expect(auditedManifestFor(undefined).hostVersion).toBe('0.4.0-rc.2')
    expect(auditedManifestFor('0.3.0-rc.5').hostVersion).toBe('0.3.0-rc.5')
    expect(auditedManifestFor('0.4.0-rc.1').hostVersion).toBe('0.4.0-rc.1')
    expect(auditedManifestFor('0.4.0-rc.2').hostVersion).toBe('0.4.0-rc.2')
    expect(auditedManifestFor('0.2.2-rc.5').hostVersion).toBe('0.2.2-rc.5')
    expect(auditedManifestFor('0.2.2-rc.3').hostVersion).toBe('0.2.2-rc.3')
    expect(auditedManifestFor('0.2.2-rc.2').hostVersion).toBe('0.2.2-rc.2')
    // The rc.1 audited manifest keeps its historical evidence identity; it is
    // byte/contract reference material, never an admission fallback.
    expect(auditedManifestFor('0.2.2-rc.1').hostVersion).toBe('0.2.2-rc.1')
    expect(auditedManifestFor('0.2.1-rc.3').hostVersion).toBe('0.2.1-rc.3')
    expect(auditedManifestFor('0.2.1-rc.5').hostVersion).toBe('0.2.1-rc.5')
    expect(auditedManifestFor('0.2.1-rc.2').hostVersion).toBe('0.2.1-rc.2')
  })

  for (const platform of ['posix', 'windows'] as const) {
    for (const profileKind of ['web', 'headless'] as const) {
      it(`admits the exact 0.4.0-rc.2 cohort, refuses older graphs, and fails closed on mixed or altered graphs on ${platform}/${profileKind}`, () => {
        const context = { platform, profileKind }
        expect(evaluateConfiguredHostLock(RC040_RC2_HOST_PACKAGES, context)).toMatchObject({
          status: 'supported', cohortId: 'dsh-0.4.0-rc.2-core-v1',
          hostVersion: { status: 'supported', version: '0.4.0-rc.2', minimum: '0.4.0-rc.2' },
        })
        // The retained rc.2 graph refuses at the version gate: it is the
        // documented upgrade source, not an admission channel.
        expect(evaluateConfiguredHostLock(RC022_RC2_HOST_PACKAGES, context)).toMatchObject({
          status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
          hostVersion: { status: 'below_minimum', version: '0.2.2-rc.2', minimum: '0.4.0-rc.2' },
        })
        const altered = RC040_RC2_HOST_PACKAGES.map(row => row.name === '@deepseek-ai/dsh-session' ? { ...row, integrity: 'sha512-forged' } : row)
        expect(evaluateConfiguredHostLock(altered, context).status).toBe('unsupported')
        // The earlier 0.2.2 and 0.2.1 cohorts are historical evidence
        // below the raised floor: their exact reviewed graphs no longer admit,
        // and no receipt, cohort or receipt digest from them reopens the door.
        for (const [rows, version] of [[RC040_RC1_HOST_PACKAGES, '0.4.0-rc.1'], [RC030_RC5_HOST_PACKAGES, '0.3.0-rc.5'], [RC030_RC4_HOST_PACKAGES, '0.3.0-rc.4'], [RC030_RC2_HOST_PACKAGES, '0.3.0-rc.2'], [RC022_RC5_HOST_PACKAGES, '0.2.2-rc.5'], [RC022_RC3_HOST_PACKAGES, '0.2.2-rc.3'], [RC021_RC3_HOST_PACKAGES, '0.2.1-rc.3'], [RC021_RC5_HOST_PACKAGES, '0.2.1-rc.5'], [RC022_RC1_HOST_PACKAGES, '0.2.2-rc.1'], [RC022_RC2_HOST_PACKAGES, '0.2.2-rc.2']] as const) {
          expect(evaluateConfiguredHostLock(rows, context)).toMatchObject({
            status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
            hostVersion: { status: 'below_minimum', version, minimum: '0.4.0-rc.2' },
          })
        }
        const mixed = RC040_RC2_HOST_PACKAGES.map(row => row.name === '@deepseek-ai/dsh-session' ? RC030_RC5_HOST_PACKAGES.find(other => other.name === row.name)! : row)
        expect(evaluateConfiguredHostLock(mixed, context).status).toBe('unsupported')
        expect(evaluateConfiguredHostLock(RC021_RC2_HOST_PACKAGES, context)).toMatchObject({
          status: 'unsupported', reasonCode: 'host_lock_version_below_minimum',
          hostVersion: { status: 'below_minimum', version: '0.2.1-rc.2' },
        })
        let rowVerificationCalls = 0
        const retired = evaluateGraphDerivedHostLock(RC022_RC3_HOST_PACKAGES, context, () => {
          rowVerificationCalls++
          return true
        })
        expect(retired).toMatchObject({ status: 'unsupported', reasonCode: 'host_lock_version_below_minimum' })
        expect(rowVerificationCalls).toBe(0)
      })
    }
  }
})
