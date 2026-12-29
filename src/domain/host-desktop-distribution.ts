import { createHash } from 'node:crypto'
import { satisfiesSupportedHostRange } from './host-version.js'
import qualification from './desktop-distribution-manifest.js'

export interface DesktopDistributionIdentity {
  headerSha256: string
  platform: string
  arch: string
  hostVersion: string
  runtimeVersion: string
  desktopVersion: string
  pnpmVersion: string
  desktopManifestSha256: string
  manifest: Record<string, unknown>
}

export interface DesktopDistributionSupplement {
  digest: string
  electronLauncher?: (typeof qualification.distributions)[number]['electronLauncher']
  files: readonly { package: string; version: string; path: string; bytes: number; sha256: string }[]
}

/** A local ASAR table cannot authorize executable bytes. These independently
 * acquired release/header and historical-source pins are the only supplement
 * to the registry inventory, and only inside the signed Desktop adapter.
 * OS carrier verification remains mandatory at every public resolver entry.
 */
export function hasDesktopDistributionHeader(header: string, platform: string): boolean {
  return qualification.distributions.some(row => row.asarHeaderSha256 === header && row.platform === platform)
}

export function desktopDistributionSupplement(identity: DesktopDistributionIdentity): DesktopDistributionSupplement | undefined {
  const row = qualification.distributions.find(row => row.asarHeaderSha256 === identity.headerSha256
    && row.platform === identity.platform && row.arch === identity.arch
    && row.version === identity.hostVersion && row.version === identity.desktopVersion
    && row.runtimeVersion === identity.runtimeVersion && row.pnpmVersion === identity.pnpmVersion
    && row.desktopManifestSha256 === identity.desktopManifestSha256
    && identity.manifest.name === '@deepseek-ai/dsh-desktop' && identity.manifest.version === row.version
    && identity.manifest.dshBuildCommit === row.buildCommit && identity.manifest.dshBuildDirty === row.buildDirty)
  if (!row) return undefined
  // Supplement sets are per distribution row: the historical rows keep
  // consuming the shared rc.2(0.2.1)-era Desktop-only list, while a row with
  // its own `files` binds exactly the set its acquisition derived (the
  // 0.2.2-rc.2 bundle needs no extra supplement files beyond the reviewed
  // registry inventories; signed manifest handling is checked separately).
  const files = row.files ?? qualification.files
  return { digest: createHash('sha256').update('dsh.desktop-distribution/v1\0')
    .update(JSON.stringify({ provenance: qualification.provenance, files, distribution: row })).digest('hex'),
  files, ...(row.electronLauncher ? { electronLauncher: row.electronLauncher } : {}) }
}

/** Candidate for a signed Desktop build with no release-specific entry.
 * Only the previously reviewed Electron transformation can transfer. The
 * resolver authenticates the actual header before using this qualification. */
export function reusableDesktopLauncher(identity: DesktopDistributionIdentity): DesktopDistributionSupplement | undefined {
  const { platform, arch, hostVersion, runtimeVersion, desktopVersion, manifest } = identity
  if (!((platform === 'darwin' && arch === 'arm64') || (platform === 'win32' && arch === 'x64'))
    || !satisfiesSupportedHostRange(hostVersion) || hostVersion !== runtimeVersion || hostVersion !== desktopVersion
    || manifest.name !== '@deepseek-ai/dsh-desktop' || manifest.version !== hostVersion
    || manifest.dshBuildDirty !== false || typeof manifest.dshBuildCommit !== 'string'
    || !/^[a-f0-9]{40}$/.test(manifest.dshBuildCommit) || /^0+$/.test(manifest.dshBuildCommit)
    || !/^[a-f0-9]{64}$/.test(identity.headerSha256) || !/^[a-f0-9]{64}$/.test(identity.desktopManifestSha256)
    || !/^11[.]\d+[.]\d+$/.test(identity.pnpmVersion)
    || qualification.distributions.some(row => row.asarHeaderSha256 === identity.headerSha256)) return undefined
  const electronLauncher = qualification.reviewedElectronLauncher
  if (!electronLauncher) return undefined
  const digest = createHash('sha256').update('dsh.desktop-electron-launcher/v1\0')
    .update(JSON.stringify([platform, arch, hostVersion, identity.headerSha256, identity.desktopManifestSha256,
      identity.pnpmVersion, manifest.dshBuildCommit, electronLauncher])).digest('hex')
  return { digest, files: [], electronLauncher }
}
