import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { registeredGuard } from './helpers/registered-guard.js'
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
  expect((snapshot?.sources as any[]).filter(s => ['root', 'final_delivery'].includes(s.kind)).map(s => s.turn)).toEqual(['1','2','1'])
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
