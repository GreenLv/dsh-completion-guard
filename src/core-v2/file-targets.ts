import type { GuardItem } from '../domain/types.js'

/** Same-unit named paths used only to classify a possible physical alias. */
export function permittedFileTargets(items: readonly GuardItem[]): ReadonlySet<string> {
  const targets = new Set<string>()
  for (const item of items) {
    if (item.kind === 'prohibition' || (item.semanticAction !== 'modify' && item.semanticAction !== 'create')) continue
    const path = item.requestedTarget?.artifact_id
    if (typeof path === 'string') targets.add(path)
  }
  return targets
}
