import audit from './rc040-rc2-byte-audit-manifest.js'
import type { PackageRow } from './digest.js'

/** Exact published 0.4.0-rc.2 core identities. Native acceptance is separate. */
export const RC040_RC2_HOST_PACKAGES: PackageRow[] = audit.packages.map(({ name, version, integrity }) => ({ name, version, integrity }))
