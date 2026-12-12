import { expect, it, vi } from 'vitest'
import * as stopPolicy from '../src/domain/stop-policy.js'
import { deriveProjection, PROTOCOL_V6_NOTICE } from '../src/domain/derive.js'
import { sessionCoreSnapshot } from '../src/core-v2/session.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'

it('constructs current action bases once per snapshot, independent of item count', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice' },
      content: [{ type: 'text', text: PROTOCOL_V6_NOTICE }] } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' },
      content: [{ type: 'text', text: Array.from({ length: 80 }, (_, i) => `修改 src/file${i}.ts。`).join('\n') }] } },
  ]
  const host = evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
  const projection = deriveProjection(events as never, { activation: 'always' }, { cwd: '/fixture' }, true, host).projection
  projection.durabilityWatermark = 'confirmed'
  expect(projection.items.size).toBeGreaterThanOrEqual(80)
  const bases = vi.spyOn(stopPolicy, 'currentActionBases')
  try {
    expect(sessionCoreSnapshot(events as never, projection)).toBeDefined()
    expect(bases).toHaveBeenCalledTimes(1)
  } finally { bases.mockRestore() }
})

import * as fileTargets from '../src/core-v2/file-targets.js'

it('constructs the alias-check set lazily once per unit and never across snapshots', () => {
  const events = [
    { seq: 0, type: 'user/message', data: { source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice' },
      content: [{ type: 'text', text: PROTOCOL_V6_NOTICE }] } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' },
      content: [{ type: 'text', text: 'Modify /work/a.txt.' }] } },
  ]
  const project = () => {
    const p = deriveProjection(events as never, { activation: 'always' }, { cwd: '/work' }, true).projection
    p.durabilityWatermark = 'confirmed'
    expect(sessionCoreSnapshot(events as never, p)).toBeDefined()
  }
  const build = vi.spyOn(fileTargets, 'permittedFileTargets')
  try {
    project()
    expect(build).not.toHaveBeenCalled()
    for (const text of ['Do not modify /work/one.txt.', 'Do not modify /work/two.txt.', '让子代理修改 /work/other.txt。']) {
      events.push({ seq: events.length, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    }
    project()
    expect(build).toHaveBeenCalledTimes(1)
    expect([...build.mock.results[0]!.value]).toEqual(['/work/a.txt'])
    project()
    expect(build).toHaveBeenCalledTimes(2)
  } finally { build.mockRestore() }
})
