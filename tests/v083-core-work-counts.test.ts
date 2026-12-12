import { expect, it, vi } from 'vitest'
import * as stopPolicy from '../src/domain/stop-policy.js'
import { deriveProjection, PROTOCOL_V6_NOTICE } from '../src/domain/derive.js'
import { sessionCoreSnapshot } from '../src/core-v2/session.js'
import * as digest from '../src/domain/digest.js'
import { extractToolSubject } from '../src/domain/evidence.js'
import { evaluateHostLock, evaluateToolSurfaceCapability, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'

it('rechecks tool packages on each replay without computing unused capability digests', () => {
  const host = evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
  const read = () => extractToolSubject(
    { callId: 'r', name: 'read_file', arguments: '{"file_path":"/work/a.txt"}' },
    { seq: 3, textContent: 'ok' }, '/work', host,
  )
  const row = host.packages.find((entry) => entry.name === '@deepseek-ai/dsh-tool-fs')!
  const original = row.integrity
  const hash = vi.spyOn(digest, 'hostLockDigest')
  try {
    expect(read().capabilities).toEqual(['filesystem-read'])
    row.integrity = 'drift'
    expect(read()).toMatchObject({ capabilities: [], reasonCode: 'host_filesystem_capability_integrity_mismatch' })
    row.integrity = original
    expect(read().capabilities).toEqual(['filesystem-read'])
    expect(hash).not.toHaveBeenCalled()
    expect(evaluateToolSurfaceCapability(host, 'filesystem').digest).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).toHaveBeenCalledTimes(1)
  } finally { hash.mockRestore() }
})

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
