import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { registeredGuard } from './helpers/registered-guard.js'
import { hasCurrentCertificate } from '../src/domain/goal-gate.js'
import { deriveProjection } from '../src/domain/derive.js'
import { projectSessionCoreV2, sessionCoreSnapshot } from '../src/core-v2/session.js'
import { currentV6Feedback } from '../src/domain/v6-feedback.js'
import { createRuntime } from '../src/runtime.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'
import type { DerivedEnvelope } from '../src/domain/types.js'

const lock = { ...evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }), goalAvailable: false }
function replay(session: Session) {
  const events = session.snapshotEvents() as unknown as DerivedEnvelope[]
  const scope = { cwd: '/work', sessionHeader: { id: String(session.id), createdAt: 1, version: session.header.version, seedLength: session.inheritedEventCount, delegationDepth: 0 } }
  const p = deriveProjection(events, { activation: 'always' }, scope, true, lock).projection
  p.durabilityWatermark = 'confirmed'
  p.coreV2 = projectSessionCoreV2(events, p)
  return { p, events, core: p.coreV2, snapshot: sessionCoreSnapshot(events, p) }
}

function effect(session: Session, path: string, turn: number, report = true) {
  const edit = 'edit-' + session.seq
  const observe = 'observe-' + session.seq
  function exchange(callId: string, name: string, args: object, text: string, meta?: any) {
    session.append('tool/call', { turn, step: 1, callId: callId as never, name, arguments: JSON.stringify(args) })
    session.append('tool/result', { turn, step: 1, message: createToolResultMessage({ callId: callId as never,
      content: [{ type: 'text', text }], isError: false }), ...(meta ? { meta } : {}) }, { surfaceOp: 'append' })
  }
  exchange(edit, 'edit', { file_path: path, old_string: 'before', new_string: 'after' }, 'edited')
  if (!report) return
  const sha256 = createHash('sha256').update('after\n').digest('hex')
  const result = { status: 'observed', path, effect_call_id: edit, sha256, action: 'modify' }
  exchange(observe, 'context_guard_observe_file', { effect_call_id: edit }, JSON.stringify(result),
    { contextGuardNativeFile: { effectCallId: edit, path, sha256, action: 'modify' } })
}

it.each([false, true])('keeps a required delegated edit open, split turn = %s', async split => {
  const h = await registeredGuard()
  h.start()
  h.say('解释一下 TCP 的作用。')
  if (split) { h.answer(); h.end(); h.start(2) }
  h.say('让子代理修改 /work/a.txt。')
  if (!split) { h.answer(); h.end() }
  const { p, snapshot, core } = replay(h.session)
  expect(snapshot?.units).toMatchObject([{ id: 'U001', parent_id: null }, { id: 'U002', parent_id: 'U001', required: true }])
  expect(core).toMatchObject({ certifiable: false, unmet_requirements: ['R002'], predicates: { R001: 'satisfied', R002: 'insufficient' } })
  expect(currentV6Feedback(p)?.openIds).toEqual(['R002'])
  expect(await h.check()).toMatchObject({ status: 'incomplete', open_items: [expect.anything()] })
  if (!split) h.start(2)
  effect(h.session, '/work/a.txt', 2)
  expect(replay(h.session).core).toMatchObject({ certifiable: true, unmet_requirements: [] })
  expect((await h.check()).status).toBe('observed')
})

it('binds a completed answer to its exact original turn at each prefix, including reopen and explicit adoption', async () => {
  const h = await registeredGuard()
  await h.cmd('on')
  const runtime = createRuntime(h.agent, { activation: 'always' } as never, lock)
  runtime.setDurability(true)
  const verify = (delivered: boolean) => {
    runtime.sync()
    const { core } = replay(h.session)
    expect(runtime.projection.coreV2).toEqual(core)
    expect(core?.delivery).toEqual(delivered ? ['R001'] : [])
    expect(core?.certifiable).toBe(delivered)
  }
  h.start(); h.say('解释一下 TCP 的作用。'); verify(false)
  h.answer(); verify(false)
  h.end(); verify(true)
  h.start(2); verify(true)
  h.say('继续。'); verify(true)
  ;(h.session as unknown as { append(type: string, data: unknown): void }).append('compaction/summary', { turn: 2, summary: [{ type: 'text', text: 'pending' }] } as never)
  verify(true)
  const { snapshot, p, events } = replay(h.session)
  expect(snapshot).toBeDefined()
  expect((snapshot!.sources as any[]).filter(s => ['root', 'final_delivery'].includes(s.kind)).map(s => s.turn)).toEqual(['1','2','1'])
  expect((await h.check()).status).toBe('certified')
  const reopened = await registeredGuard({ agent: h.agent }, { path: h.path })
  expect((await reopened.check()).status).toBe('certified')
  p.items.get('R001')!.answeredBy!.responseSha256 = 'a'.repeat(64)
  expect(projectSessionCoreV2(events, p)?.certifiable).toBe(false)
})

it('does not assign one edit to two units with the same literal path', async () => {
  const h = await registeredGuard()
  h.start()
  h.say('Modify /work/a.txt.')
  h.say('让子代理修改 /work/a.txt。')
  effect(h.session, '/work/a.txt', 1)
  const { core } = replay(h.session)
  expect(core).toMatchObject({ certifiable: false, predicates: { R001: 'insufficient', R002: 'satisfied' } })
})

it('retains a standing parent prohibition when a child requests and performs a conflicting edit', async () => {
  const h = await registeredGuard()
  h.start()
  h.say('Do not modify /work/a.txt.')
  h.say('让子代理修改 /work/a.txt。')
  const before = replay(h.session)
  const prohibition = [...before.p.items.values()].find(item => item.kind === 'prohibition')!
  expect(before.core?.predicates).toMatchObject({ [prohibition.id]: 'constraint_active' })
  effect(h.session, '/work/a.txt', 1)
  expect(replay(h.session).core).toMatchObject({ certifiable: false, predicates: { [prohibition.id]: 'constraint_violated' } })
  await h.cmd('clear')
  expect(replay(h.session).core).toMatchObject({ certifiable: false, predicates: { [prohibition.id]: 'constraint_violated' } })
})

it('keeps a required grandchild and its cwd, excluding the switched-away sibling', async () => {
  const h = await registeredGuard()
  h.start()
  h.say('解释一下 TCP 的作用。')
  h.say('让子代理修改 /work/a.txt。')
  h.say('让子代理修改 /work/b.txt。')
  const { events, p } = replay(h.session)
  const last = p.units.get('U003')!
  last.parentUnitId = 'U002'
  expect(projectSessionCoreV2(events, p)?.unmet_requirements).toEqual(['R001','R002','R003'])
  expect(p.rootLocatorContexts.get(last.openedAtSeq)?.base).toBe('/work')
  delete last.parentUnitId
  expect(projectSessionCoreV2(events, p)?.unmet_requirements).toEqual(['R001','R002'])
})

it('rejects a response that predates its request in the same turn', async () => {
  const h = await registeredGuard()
  h.start()
  h.answer()
  h.say('解释一下 TCP 的作用。')
  h.end()
  expect(replay(h.session).core?.certifiable).toBe(false)
})

it('cannot certify an interrupted or unfinished response after advancing the turn', async () => {
  const h = await registeredGuard()
  h.start()
  h.say('解释一下 TCP 的作用。')
  h.session.append('assistant/message', { turn: 1, step: 1, interrupted: true, message: { role: 'assistant',
    content: [{ type: 'text', text: 'half a message' }] } } as never, { surfaceOp: 'append' })
  h.end(); h.start(2); h.say('继续。')
  expect(replay(h.session).core).toMatchObject({ certifiable: false, delivery: [], unmet_requirements: ['R001'] })
})

it.each([false, true])('excludes only proven disabled roots, with a gap = %s', async gap => {
  const h = await registeredGuard()
  await h.cmd('on')
  h.start()
  h.say('Do not modify /work/b.txt.')
  await h.cmd('off')
  if (gap) h.say('Explain TCP.')
  await h.cmd('on')
  const { events, p } = replay(h.session)
  expect(p.coreV2).toMatchObject({ certifiable: true })
  expect((await h.check()).status).toBe('certified')
  expect(p.items.size).toBe(1)
  if (gap) {
    const off = events.find(e => (e.data as any)?.args?.trim() === 'off')!
    const modified = events.map(e => e === off ? { ...e, data: { ...(e.data as any), source: { kind: 'plugin' } } } : e)
    expect(projectSessionCoreV2(modified, p)).toBeUndefined()
  }
  h.say('Modify /work/a.txt.')
  const later = replay(h.session)
  const unit = later.p.units.get(later.p.currentUnitId!)!
  later.p.items.delete('R002')
  unit.rootInputRefs.pop()
  expect(projectSessionCoreV2(later.events, later.p)).toBeUndefined()
})

it.each([false, true])('a durable clear withdraws only its pending requirements, adopted = %s', async adopted => {
  const h = await registeredGuard()
  if (adopted) await h.cmd('on')
  h.start(); h.say('Modify /work/a.txt.')
  await h.cmd('clear')
  const { events, p } = replay(h.session)
  expect(p.coreV2?.certifiable).toBe(true)
  expect((await h.check()).status).toBe(adopted ? 'certified' : 'observed')
  expect(projectSessionCoreV2(events.filter(e => e.type !== 'command/run'), p)?.certifiable).not.toBe(true)
  p.items.get('R001')!.supersededBy = 'CLEAR:999'
  expect(projectSessionCoreV2(events, p)?.certifiable).not.toBe(true)
  h.say('Modify /work/b.txt.')
  expect(replay(h.session).core?.unmet_requirements).toEqual(['R002'])
})

it('preserves original UTF-8 block boundaries without dropping or gluing duties', async () => {
  const split = await registeredGuard(), single = await registeredGuard()
  const parts = ['修改 /work/a.txt。', '', '修改 /work/b.txt。']
  split.start(); split.say(...parts)
  single.start(); single.say(parts.join('\n'))
  const a = replay(split.session), b = replay(single.session)
  expect(a.core).toMatchObject({ unmet_requirements: ['R001','R002'] })
  expect(a.core).toEqual(b.core)
  expect(a.p.rootLocatorIdentity).not.toBe(b.p.rootLocatorIdentity)
  expect(a.snapshot).toBeDefined()
  const source = (a.snapshot!.sources as any[]).find(entry => entry.kind === 'root')
  expect(source.text).toBe(parts.join('\n'))
  const last = (a.snapshot!.requirements as any[]).at(-1).source
  expect(Buffer.from(source.text).subarray(last.start, last.end).toString('utf8')).toContain('/work/b.txt')
  const tampered = structuredClone(a.events)
  ;(tampered.at(-1)!.data as any).content[2].text = '修改 /work/elsewhere.txt。'
  expect(projectSessionCoreV2(tampered, a.p)).toBeUndefined()
})

it('does not hide an attachment between text blocks or treat embedded content as a user instruction', async () => {
  const h = await registeredGuard()
  h.start()
  h.session.append('user/message', { source: { kind: 'user' }, content: [
    { type: 'text', text: '解释一下 TCP 的作用。' }, { type: 'image', data: 'reference' },
    { type: 'text', text: '解释一下 UDP 的作用。' },
  ] } as never, { surfaceOp: 'append' })
  h.answer(); h.end()
  const { p } = replay(h.session)
  expect([...p.items.values()].some(item => item.asset?.partIndex === 1 && item.status === 'pending')).toBe(true)
  expect(p.coreV2?.certifiable).not.toBe(true)
  expect((await h.check()).status).not.toBe('observed')
})

// Captured independently from the published 0.13.3 runtime. The earlier
// receipt bound only the parent's locator even though both units existed.
it('preserves a 0.13.3 receipt without granting it the expanded locator identity', async () => {
  const h = await registeredGuard()
  await h.cmd('on')
  h.start()
  h.say('Do not modify /work/b.txt.')
  h.say('让子代理修改 /work/a.txt。')
  await h.cmd('clear')
  const certificate = {
    "stop_protocol_version": "3.0.0",
    "certificate_version": "4",
    "epoch": 0,
    "session_ref_digest": "ab7e46cfba0adb5b6b026715a6ed936b72d756572de029660175d20bb508c54d",
    "host_lock_digest": "da8bee1607c2d91f91097c8c370c0b3f24d757a91fee342b16cf2255a0d2e8f8",
    "contract_revision": 3,
    "contract_sha256": "0d3abb339ec166b832403e9f1df83d3f3b2294b7375e9b5bfaaca5fb4d969acc",
    "open_digest": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "evidence_sha256": "20b57bf9995503d322ec4942e2b624342f68f7ea92bfe9176cb8c514c54a5cb3",
    "binding_digest": "6a6a7abfaee8d5c3c2c3417ce267ec0b4c7cb55540f9d59be1eac878a17a9a3d",
    "root_locator_identity": "0c6ceea144be8676628a2b7ffcb16afeaa5121a0bcf96ac0aa2d456d90bfd6bc",
    "certification_digest": "b059e0f4e933c60280725eb2703e5653cc949e164010f966fbb00f854c21f361",
    "unit_id": "U001",
    "unit_closure_digest": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "goal_ref": null
  }
  h.session.append('tool/call', { turn: 1, step: 1, callId: 'legacy-check' as never, name: 'context_guard_checkpoint', arguments: '{"bindings":[]}' })
  h.session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
    callId: 'legacy-check' as never, content: [{ type: 'text', text: JSON.stringify({ status: 'certified', certificate }) }], isError: false,
  }) }, { surfaceOp: 'append' })
  const { p, events } = replay(h.session)
  expect(p.integrityViolations).toEqual([])
  expect(p.checkpoints.at(-1)?.certificationDigest).toBe(certificate.certification_digest)
  expect(hasCurrentCertificate(p)).toBe(false)
  expect(p.certificateStatusReason).toBe('stale_root_locator_identity')
  const altered = structuredClone(events)
  const block = (altered.at(-1)!.data as any).message.content[0]
  block.text = block.text.replace(certificate.root_locator_identity, 'a'.repeat(64))
  // A new host lock keeps old certificates stale. Recreate the historical
  // digest to exercise the same-lock locator verification on these bytes.
  const historicalLock = { ...lock, digest: certificate.host_lock_digest }
  const original = deriveProjection(events, { activation: 'always' }, {
    cwd: '/work', sessionHeader: { id: String(h.session.id), createdAt: 1, version: h.session.header.version, seedLength: 0, delegationDepth: 0 },
  }, true, historicalLock).projection
  expect(original.integrityViolations).toEqual([])
  expect(original.checkpoints.at(-1)?.certificationDigest).toBe(certificate.certification_digest)
  const bad = deriveProjection(altered, { activation: 'always' }, {
    cwd: '/work', sessionHeader: { id: String(h.session.id), createdAt: 1, version: h.session.header.version, seedLength: 0, delegationDepth: 0 },
  }, true, historicalLock).projection
  expect(bad.integrityViolations).toContain('certificate_replay_mismatch')
})
