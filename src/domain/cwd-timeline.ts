import type { CwdEpoch, CwdHostSelection, DerivedEnvelope } from './types.js'

/** The legacy model-movable transition event. The current host ignores it. */
export const WORKING_DIRECTORY_CHANGE_EVENT = 'working-directory/change'

/** The 0.3.0 durable workspace-root transition event type. */
export const WORKSPACE_ROOT_CHANGE_EVENT = 'workspace-root/change'

/** Absolute directory identities; preserve spelling and case, never normalize a bound path. */
export function isAbsoluteWorkingDirectory(value: unknown, base?: string): value is string {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  // Windows UNC needs both a server and share. Device namespaces are not UNC.
  if (value.startsWith('//') && base?.startsWith('/') && !base.startsWith('//')) return true
  if (value.startsWith('\\\\') || value.startsWith('//')) {
    const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/].*)?$/.exec(value)
    return !!unc && [unc[1]!, unc[2]!].every((part) => !['.', '..', '?'].includes(part) && !/[<>:"|?*]/.test(part))
  }
  const windowsBase = !!base && (/^[A-Za-z]:/.test(base) || base.startsWith('\\\\') || base.startsWith('//'))
  return !windowsBase && value.startsWith('/')
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Whether two host selections name the same execution-host state. */
export function sameCwdHost(left: CwdHostSelection | undefined, right: CwdHostSelection | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.id === right.id && left.cwd === right.cwd
}

export interface CwdTimelineState {
  cwd: string
  /** Present only when a non-local execution host is selected. */
  host?: CwdHostSelection
}

/** Validate one workspace-root transition without trusting a remote path as a local base. */
export function parseWorkspaceRootChange(event: DerivedEnvelope, base?: string): CwdTimelineState | undefined {
  if (event.type !== WORKSPACE_ROOT_CHANGE_EVENT) return undefined
  const data = asRecord(event.data)
  const cwd = data?.cwd
  if (!isAbsoluteWorkingDirectory(cwd, base)) return undefined
  if (!data || !Object.hasOwn(data, 'host') || data.host === undefined) return { cwd }
  const host = asRecord(data.host)
  const id = host?.id
  const hostCwd = host?.cwd
  if (typeof id !== 'string' || id.length === 0 || id.includes('\0')) return undefined
  if (!isAbsoluteWorkingDirectory(hostCwd)) return undefined
  return { cwd, host: { id, cwd: hostCwd } }
}

/**
 * Build the current trusted cwd epoch timeline of one log. The header cwd
 * governs from the start; every VALID `workspace-root/change` replaces the
 * effective local directory (and any non-local execution-host selection) from
 * its sequence on. Legacy `working-directory/change` records have no writer
 * and no switching authority. A host selection change is a boundary even when
 * the local directory spelling stays identical.
 *
 * Returns `undefined` when a current change event carries a shape this reader
 * cannot interpret (non-string, empty, non-absolute cwd, or an invalid host):
 * callers must fail closed instead of guessing an epoch boundary.
 */
export function cwdEpochsFromEvents(events: readonly DerivedEnvelope[], headerCwd: string | undefined): CwdEpoch[] | undefined {
  if (typeof headerCwd !== 'string' || headerCwd.length === 0) return undefined
  const epochs: CwdEpoch[] = []
  let current: CwdTimelineState = { cwd: headerCwd }
  for (const event of events) {
    if (event.type !== WORKSPACE_ROOT_CHANGE_EVENT) continue
    const change = parseWorkspaceRootChange(event, headerCwd)
    if (!change) return undefined
    if (change.cwd === current.cwd && sameCwdHost(change.host, current.host)) continue
    epochs.push({ seq: event.seq, cwd: change.cwd, ...(change.host ? { host: change.host } : {}) })
    current = change
  }
  return epochs
}

/** The effective directory and execution-host selection at one sequence. */
export function effectiveCwdStateAt(
  epochs: readonly CwdEpoch[] | undefined,
  headerCwd: string | undefined,
  seq: number,
): CwdTimelineState | undefined {
  if (typeof headerCwd !== 'string' || headerCwd.length === 0) return undefined
  let state: CwdTimelineState = { cwd: headerCwd }
  for (const epoch of epochs ?? []) {
    if (epoch.seq > seq) break
    state = { cwd: epoch.cwd, ...(epoch.host ? { host: epoch.host } : {}) }
  }
  return state
}

/** The effective cwd at one sequence of the timeline's own log. */
export function effectiveCwdAt(epochs: readonly CwdEpoch[] | undefined, headerCwd: string | undefined, seq: number): string | undefined {
  return effectiveCwdStateAt(epochs, headerCwd, seq)?.cwd
}

/** Whether a directory history event belongs to either writer era. */
export function isDirectoryChangeEvent(event: DerivedEnvelope): boolean {
  return event.type === WORKSPACE_ROOT_CHANGE_EVENT || event.type === WORKING_DIRECTORY_CHANGE_EVENT
}
