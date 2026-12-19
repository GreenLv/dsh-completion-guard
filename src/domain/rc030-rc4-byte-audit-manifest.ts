import audit from '../../manifests/rc030-rc4-byte-audit.json' with { type: 'json' }
import type { ByteAuditManifest } from './byte-audit-manifest.js'

/** Registry-authenticated 0.3.0-rc.4 bytes, independently retained from older hosts. */
export default audit as unknown as ByteAuditManifest
