import type { PackageRow } from './digest.js'

/** An archive identity may have multiple installed instances with different peers. */
export interface HostProbeIdentity extends PackageRow {
  instanceId?: string
}

export interface HostProbeNode {
  id: string
  name: string
  version: string
  integrity: string
}

export interface HostProbeEdge {
  from: string
  dependency: string
  to: string
}

export interface DesktopLockstep {
  headerSha256: string
  version: string
  routes: Array<{ importer: string; dependency: string; version: string }>
}

export interface HostProbeGraph {
  desktopLockstep?: DesktopLockstep
  roots: Record<string, string>
  nodes: HostProbeNode[]
  edges: HostProbeEdge[]
}

export const MAX_PROBE_PACKAGES = 1024
export const MAX_PROBE_EDGES = 8192

export const probePackageName: RegExp = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
export const probeInstanceId: RegExp = /^[A-Za-z0-9_.:@+/-]{1,256}$/

export function probeArchiveKey(row: PackageRow): string {
  return JSON.stringify([row.name, row.version, row.integrity])
}
