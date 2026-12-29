import rc2 from './byte-audit-manifest.js'
import rc3 from './rc3-byte-audit-manifest.js'
import rc5 from './rc5-byte-audit-manifest.js'
import rc022rc1 from './rc022-rc1-byte-audit-manifest.js'
import rc022rc2 from './rc022-rc2-byte-audit-manifest.js'
import rc022rc3 from './rc022-rc3-byte-audit-manifest.js'
import rc022rc5 from './rc022-rc5-byte-audit-manifest.js'
import rc030rc2 from './rc030-rc2-byte-audit-manifest.js'
import rc030rc4 from './rc030-rc4-byte-audit-manifest.js'
import rc030rc5 from './rc030-rc5-byte-audit-manifest.js'
import rc040rc1 from './rc040-rc1-byte-audit-manifest.js'
import rc040rc2 from './rc040-rc2-byte-audit-manifest.js'
import type { ByteAuditManifest } from './byte-audit-manifest.js'

/** Each audited release retains its own module and manifest digests.
 * Only the current baseline supplies expectations for unlisted graphs. */
export const AUDITED_HOST_MANIFESTS: readonly ByteAuditManifest[] = [rc2, rc3, rc5, rc022rc1, rc022rc2, rc022rc3, rc022rc5, rc030rc2, rc030rc4, rc030rc5, rc040rc1, rc040rc2]

/** The audited manifest whose hostVersion matches, defaulting to the
 * 0.4.0-rc.2 baseline for callers whose graph version is not one of the
 * audited releases (those fail closed downstream on the version mismatch).
 * The rows below the current floor remain available as historical
 * evidence sources; they never reopen admission. */
export function auditedManifestFor(version: string | undefined | null): ByteAuditManifest {
  return AUDITED_HOST_MANIFESTS.find((manifest) => manifest.hostVersion === version) ?? rc040rc2
}

/** True when the version has a registered audited manifest. */
export function hasAuditedManifest(version: string | undefined | null): boolean {
  return AUDITED_HOST_MANIFESTS.some((manifest) => manifest.hostVersion === version)
}

/** Alternation regex covering every audited host version, for id matchers.
 * Wrapped in a non-capturing group: callers splice it into larger anchored
 * patterns, and a bare alternation would break their `^` anchoring. */
export const AUDITED_HOST_VERSIONS_REGEX: string = `(?:${AUDITED_HOST_MANIFESTS
  .map((manifest) => manifest.hostVersion.replaceAll('.', '\\.'))
  .join('|')})`

export default auditedManifestFor
