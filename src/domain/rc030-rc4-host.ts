import audit from './rc030-rc4-byte-audit-manifest.js'
import type { PackageRow } from './digest.js'

/** Exact published 0.3.0-rc.4 core identities. Native acceptance is separate. */
export const RC030_RC4_HOST_PACKAGES: PackageRow[] = audit.packages.map(({ name, version, integrity }) => ({ name, version, integrity }))
