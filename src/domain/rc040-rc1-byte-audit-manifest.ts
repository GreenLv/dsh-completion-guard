import audit from '../../manifests/rc040-rc1-byte-audit.json' with { type: 'json' }
import type { ByteAuditManifest } from './byte-audit-manifest.js'

/** Registry-authenticated 0.4.0-rc.1 bytes, independently retained from older hosts. */
export default audit as unknown as ByteAuditManifest
