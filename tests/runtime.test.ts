import { applyWithFixtureActivation as apply, fixtureActivationReader } from './activation-fixture.js'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { type Session, SESSION_FORMAT_VERSION, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { boundContextSummary, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { apply as applyPinnedGoalTool } from '@deepseek-ai/dsh-tool-goal'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import {
  authorizeMutationFromProjection,
  createRuntime,
  handleGuardTurnStopping,
  hasPinnedUpdateGoalTool,
  PROTOCOL_CORRECTION_NOTICE,
  type GuardRuntime,
} from '../src/runtime.js'
import { deriveProjection, PROTOCOL_V3_NOTICE } from '../src/domain/derive.js'
import { certifyCheckpoint } from '../src/domain/checkpoint.js'
import { goalCompletionDenial, hasCurrentCertificate } from '../src/domain/goal-gate.js'
import { recoveryDigest, renderRecoveryPacket } from '../src/domain/recovery.js'
import { captureClause } from '../src/domain/capture.js'
import { createProjection } from '../src/domain/types.js'
import { progressFingerprint } from '../src/domain/stop-policy.js'
import { createContextGuardCommand } from '../src/commands/context-guard.js'
import { qualifyBoundary } from '../src/domain/boundary.js'
import { createBoundaryTool } from '../src/tools/boundary.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES, type HostLockEvaluation } from '../src/domain/host-lock.js'


import { announceTestAgent, createTestSession, createTestSystemPrompt, ensureTestSessionData, restoreTestSession } from './helpers/session-factory.js'

function fakeAgent(session: Session): Agent {
  return { session } as unknown as Agent
}

/**
 * A V3 session view with a rewritten durable header, used to model the JSONL
 * persistence roundtrip. Guard reads only the V3 surface, so the view must
 * carry the same `snapshotEvents()` capability and the Session-owned inherited
 * prefix length; a bare `{ header, events }` object is a V2 shape and is
 * refused by the production reader.
 */
function v3SessionView(session: Session, headerPatch: Record<string, unknown>): Session {
  return {
    header: { ...session.header, ...headerPatch },
    inheritedEventCount: session.inheritedEventCount,
    snapshotEvents: () => session.snapshotEvents(),
  } as unknown as Session
}

function rawAppend(session: Session): (type: string, data: unknown, opts?: unknown) => unknown {
  return (session as unknown as { append: (type: string, data: unknown, opts?: unknown) => unknown }).append.bind(session)
}

const OPT_IN = { activation: 'opt-in' as const }
const ALWAYS = { activation: 'always' as const }
// CG-DSH-001: the audited cohort is one indivisible whole-graph contract;
// test locks carry the complete audited rc.2 graph.
const TEST_HOST_ROWS = EXPECTED_HOST_PACKAGES
const TEST_HOST_LOCK = evaluateHostLock(TEST_HOST_ROWS, { platform: 'posix', profileKind: 'web' })

function enableCommand(session: Session, subcommand = 'on') {
  rawAppend(session)('command/run', { commandId: `cmd-${session.seq}`, name: 'context-guard', args: subcommand, source: { kind: 'user' } })
}

function userText(session: Session, text: string) {
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
}

function toolCall(session: Session, callId: string, name: string, argumentsJson: string) {
  rawAppend(session)('tool/call', { turn: 1, step: 1, callId, name, arguments: argumentsJson })
}

function toolResult(session: Session, callId: string, text: string, meta?: unknown, error?: unknown) {
  rawAppend(session)('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: callId as never, content: [{ type: 'text', text }], isError: error !== undefined }),
    ...(meta !== undefined ? { meta } : {}),
    ...(error !== undefined ? { error } : {}),
  }, { surfaceOp: 'append' })
}

describe('runtime derivation', () => {
  it('authorizes a mutation only for the exact pending root-owned action and target', () => {
    const session = createTestSession(SessionId('mutation-root-authority'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('mutation-root-authority'), createdAt: 1, cwd: '/work',
    })
    enableCommand(session, 'on')
    userText(session, 'Install package fixture@2.0.0 in profile web.')
    const projection = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true).projection
    const item = [...projection.items.values()].find((entry) => entry.semanticAction === 'install')!
    const target = { package_id: 'fixture', version: '2.0.0', integrity_digest: 'sha512-fixture', profile: 'web' }
    const request = { action: 'install' as const, contractItemId: item.id, contractItemRevision: item.revision, resolvedTarget: target }
    expect(authorizeMutationFromProjection(projection, request)).toEqual({
      status: 'authorized', reasonCode: 'mutation_root_contract_authorized',
    })
    item.authority = 'root_adoption'
    expect(authorizeMutationFromProjection(projection, request).status).toBe('authorized')

    const denied = (mutate: () => void, reasonCode: string) => {
      const enabled = projection.enabled
      const integrity = projection.integrity
      const hostStatus = projection.hostStatus
      mutate()
      expect(authorizeMutationFromProjection(projection, request)).toMatchObject({ status: 'denied', reasonCode })
      item.status = 'pending'
      item.kind = 'requirement'
      item.verification.enforced = true
      item.authority = 'root_adoption'
      item.legacyFlags = undefined
      item.semanticAction = 'install'
      item.targetCaptureStatus = 'resolved'
      projection.enabled = enabled
      projection.integrity = integrity
      projection.hostStatus = hostStatus
    }
    denied(() => { projection.enabled = false }, 'mutation_guard_disabled')
    denied(() => { projection.integrity = 'unknown' }, 'mutation_integrity_unavailable')
    denied(() => { projection.hostStatus = 'unavailable' }, 'mutation_host_lock_unavailable')
    expect(authorizeMutationFromProjection(projection, { ...request, contractItemId: 'R999' })).toMatchObject({ reasonCode: 'mutation_contract_item_missing' })
    expect(authorizeMutationFromProjection(projection, { ...request, contractItemRevision: item.revision + 1 })).toMatchObject({ reasonCode: 'mutation_contract_item_revision_mismatch' })
    denied(() => { item.status = 'passed' }, 'mutation_contract_item_not_pending')
    denied(() => { item.status = 'superseded' }, 'mutation_contract_item_not_pending')
    denied(() => { item.kind = 'prohibition'; item.verification.enforced = false }, 'mutation_contract_item_not_authorizing')
    denied(() => { item.authority = 'legacy_authority_unclassified' }, 'mutation_root_authority_unavailable')
    denied(() => { item.authority = 'root_instruction'; item.legacyFlags = ['legacy_generic_run'] }, 'mutation_legacy_rebind_required')
    denied(() => { item.semanticAction = 'apply' }, 'mutation_semantic_action_mismatch')
    denied(() => { item.targetCaptureStatus = 'clarification_required' }, 'mutation_target_clarification_required')
    expect(authorizeMutationFromProjection(projection, {
      ...request, resolvedTarget: { ...target, package_id: 'attacker' },
    })).toMatchObject({ status: 'denied', reasonCode: 'mutation_requested_target_mismatch' })
    for (const missing of ['version', 'profile'] as const) {
      const complete: Record<string, string> = { package_id: 'fixture', version: '2.0.0', profile: 'web' }
      delete complete[missing]
      item.requestedTarget = complete
      expect(authorizeMutationFromProjection(projection, request)).toMatchObject({
        status: 'denied', reasonCode: 'mutation_requested_target_mismatch',
      })
    }
  })

  it.each([
    ['install', 'Install package fixture@2.0.0 in profile web.', { package_id: 'fixture', version: '2.0.0', integrity_digest: 'sha512-x', profile: 'web' }, 'version'],
    ['apply', 'Apply package fixture@2.0.0 in profile web.', { package_id: 'fixture', version: '2.0.0', integrity_digest: 'sha512-x', profile: 'web' }, 'profile'],
    ['publish', 'Publish package fixture@2.0.0 registry https://registry.example.invalid/.', { artifact_id: 'fixture', version: '2.0.0', registry: 'https://registry.example.invalid/', integrity_digest: 'sha512-x' }, 'registry'],
    ['push', 'Push repository /work remote origin refspec refs/heads/main:refs/heads/main.', { repository: '/work', remote: 'origin', refspec: 'refs/heads/main:refs/heads/main', local_oid: 'a'.repeat(40) }, 'refspec'],
    ['fetch', 'Fetch repository /work remote origin refspec refs/heads/main:refs/remotes/origin/main.', { repository: '/work', remote: 'origin', refspec: 'refs/heads/main:refs/remotes/origin/main', upstream_oid: 'b'.repeat(40), pre_head_oid: 'a'.repeat(40) }, 'remote'],
    ['pull', 'Pull repository /work remote origin refspec refs/heads/main.', { repository: '/work', remote: 'origin', refspec: 'refs/heads/main', upstream_oid: 'b'.repeat(40), pre_head_oid: 'a'.repeat(40), pull_mode: 'ff-only' }, 'repository'],
    ['restart', 'Restart service dsh-web.', { service_id: 'dsh-web', pre_generation: 'boot-1' }, 'service_id'],
  ] as const)('rejects incomplete %s root authority before mutation', (action, instruction, resolvedTarget, missingKey) => {
    const projection = createProjection()
    projection.enabled = true
    const item = captureClause(instruction, 'm1', 'R001', 1, { cwd: '/work' })
    const incomplete = { ...item.requestedTarget }
    delete incomplete[missingKey]
    item.requestedTarget = incomplete
    projection.items.set(item.id, item)
    expect(authorizeMutationFromProjection(projection, {
      action, contractItemId: item.id, contractItemRevision: item.revision, resolvedTarget,
    })).toMatchObject({ status: 'denied', reasonCode: 'mutation_requested_target_mismatch' })
  })

  it('does not treat an exact prohibition as mutation authority', () => {
    const projection = createProjection()
    projection.enabled = true
    const item = captureClause(
      'Do not push repository /work remote origin refspec refs/heads/main:refs/heads/main.',
      'm1', 'P001', 1, { cwd: '/work' },
    )
    projection.items.set(item.id, item)
    expect(authorizeMutationFromProjection(projection, {
      action: 'push', contractItemId: item.id, contractItemRevision: item.revision,
      resolvedTarget: { repository: '/work', remote: 'origin', refspec: 'refs/heads/main:refs/heads/main', local_oid: 'a'.repeat(40) },
    })).toMatchObject({ status: 'denied', reasonCode: 'mutation_contract_item_not_authorizing' })
  })

  it('accepts Goal capability only when the pinned update_goal name and argument contract are live', () => {
    const properties = {
      goal_id: { type: 'string' }, revision: { type: 'number' },
      action: { type: 'string', enum: ['edit', 'pause', 'resume', 'complete', 'blocked'] },
      objective: { type: 'string' }, max_goal_rounds: { type: 'number' }, blocked_reason: { type: 'string' },
    }
    const schema = {
      name: 'update_goal', execute: async () => ({}),
      parameters: { type: 'object', properties, required: ['goal_id', 'revision', 'action'] },
    }
    const agent = { ctx: { tools: { get: () => schema } } } as unknown as Agent
    expect(hasPinnedUpdateGoalTool(agent)).toBe(true)
    expect(hasPinnedUpdateGoalTool({ ctx: { tools: { get: () => ({ ...schema, name: 'other' }) } } } as unknown as Agent)).toBe(false)
    expect(hasPinnedUpdateGoalTool({ ctx: { tools: { get: () => ({ ...schema, parameters: { ...schema.parameters, properties: { ...properties, revision: { type: 'string' } } } }) } } } as unknown as Agent)).toBe(false)
    expect(hasPinnedUpdateGoalTool({ ctx: { tools: { get: () => undefined } } } as unknown as Agent)).toBe(false)
  })

  it('guards the real pinned update_goal tool before Goal mutation and permits the exact certified ref', async () => {
    const ctx = new Context()
    ensureTestSessionData(ctx)
    new SessionProjectionRegistry(ctx)
    createTestSystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false })
    await ctx.plugin(AgentRegistry).await()
    const tools = new ToolRuntime(ctx)
    tools.setRoot(new NativeToolRegistry())
    let mutations = 0
    let goal = {
      id: 'goal-pinned', revision: 3, objective: 'finish the guarded task', phase: 'active',
      roundsStarted: 1, maxGoalRounds: 8, activation: 'armed',
    }
    const goals = {
      get: () => goal,
      disarm: () => goal,
      complete: (_agent: unknown, ref: { id: string; revision: number }) => {
        expect(ref).toEqual({ id: 'goal-pinned', revision: 3 })
        mutations += 1
        goal = { ...goal, revision: 4, phase: 'complete', activation: 'disarmed' }
        return goal
      },
    }
    ctx.provide('goals', goals as never)
    const session = createTestSession(SessionId('agent-pinned'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('agent-pinned'), createdAt: 1, cwd: '/work',
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'finish it' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const agent = { id: 'agent-pinned', status: 'running', session, ctx } as unknown as Agent
    ;(agent as unknown as { ctx: unknown }).ctx = createScope(ctx, agent as never).ctx
    await announceTestAgent(ctx.agents, agent)
    await applyPinnedGoalTool(ctx as never, {})
    const updateGoal = tools.get('update_goal', agent)
    expect(updateGoal).toBeDefined()
    expect(hasPinnedUpdateGoalTool(agent)).toBe(true)

    const projection = createProjection()
    projection.enabled = true
    projection.goalCompletionAdopted = true
    projection.epoch = 1
    projection.contractRevision = 1
    projection.currentGoalRef = { id: 'goal-pinned', revision: 3 }
    const args = { goal_id: 'goal-pinned', revision: 3, action: 'complete' }
    expect(goalCompletionDenial(projection, updateGoal!.name, args)).toContain('[certificate_missing]')
    expect(mutations).toBe(0)

    projection.checkpoints.push({
      id: 'C-pinned', stopProtocolVersion: '2.0.0', certificateVersion: '1', epoch: 1,
      sessionRefDigest: projection.sessionRefDigest, hostLockDigest: projection.hostLockDigest,
      contractRevision: 1, contractSha256: '1'.repeat(64), openDigest: '2'.repeat(64),
      evidenceSha256: '3'.repeat(64), bindingDigest: '4'.repeat(64), bindings: [],
      goalRef: { id: 'goal-pinned', revision: 3 }, certificationDigest: '5'.repeat(64), result: 'certified',
    })
    expect(goalCompletionDenial(projection, updateGoal!.name, args)).toBeUndefined()
    const batch = await ctx.agents.withInitiator(agent, () => tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: 'goal-call' as never, name: 'update_goal', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    }))
    expect(batch.results).toHaveLength(1)
    expect(batch.results[0]!.result.isError).toBe(false)
    expect(mutations).toBe(1)
  })

  it('records direct Goal completion bypass only inside an enabled protected epoch', () => {
    const directComplete = (id: string, enabledEvents: Array<{ seq: number; type: string; data: unknown }>) => {
      const events = [...enabledEvents, {
        seq: enabledEvents.length + 1, type: 'goal/change',
        data: { operation: 'complete', goal: { id, revision: 1, phase: 'complete' } },
      }]
      return deriveProjection(events as never, OPT_IN, {}, true).projection
    }
    expect(directComplete('before-on', []).integrityViolations).not.toContain('goal_completion_without_certificate')
    expect(directComplete('while-off', [
      { seq: 1, type: 'command/run', data: { name: 'context-guard', args: 'on', source: { kind: 'user' } } },
      { seq: 2, type: 'command/run', data: { name: 'context-guard', args: 'off', source: { kind: 'user' } } },
    ]).integrityViolations).not.toContain('goal_completion_without_certificate')
    expect(directComplete('enabled-bypass', [
      { seq: 1, type: 'command/run', data: { name: 'context-guard', args: 'on', source: { kind: 'user' } } },
      { seq: 2, type: 'goal/change', data: { operation: 'resume', goal: { id: 'enabled-bypass', revision: 1, phase: 'active' } } },
    ]).integrityViolations).toContain('goal_completion_without_certificate')

    const events: Array<{ seq: number; type: string; data: unknown }> = [
      { seq: 1, type: 'command/run', data: { name: 'context-guard', args: 'on', source: { kind: 'user' } } },
      { seq: 2, type: 'goal/change', data: { operation: 'resume', goal: { id: 'certified-goal', revision: 1, phase: 'active' } } },
    ]
    const before = deriveProjection(events as never, OPT_IN, {}, true).projection
    const certified = certifyCheckpoint(before, [], 'C-goal-direct', false).checkpoint!
    const certificate = {
      stop_protocol_version: certified.stopProtocolVersion, certificate_version: certified.certificateVersion,
      epoch: certified.epoch, session_ref_digest: certified.sessionRefDigest, host_lock_digest: certified.hostLockDigest,
      contract_revision: certified.contractRevision, contract_sha256: certified.contractSha256,
      open_digest: certified.openDigest, evidence_sha256: certified.evidenceSha256, binding_digest: certified.bindingDigest,
      certification_digest: certified.certificationDigest, goal_ref: certified.goalRef,
    }
    events.push(
      { seq: 3, type: 'tool/call', data: { callId: 'checkpoint-goal', name: 'context_guard_checkpoint', arguments: JSON.stringify({ bindings: [] }) } },
      { seq: 4, type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'checkpoint-goal' }, role: 'tool', toolCallId: 'checkpoint-goal', isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'certified', certificate }) }] } } },
      { seq: 5, type: 'goal/change', data: { operation: 'complete', goal: { id: 'certified-goal', revision: 1, phase: 'complete' } } },
    )
    const replayed = deriveProjection(events as never, OPT_IN, {}, true).projection
    expect(replayed.integrityViolations).not.toContain('goal_completion_without_certificate')
  })

  it('strictly restores a v0.2 pre-marker checkpoint as legacy while a post-marker recapture remains certifiable', () => {
    const session = createTestSession(SessionId('legacy-upgrade-restore'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('legacy-upgrade-restore'), createdAt: 1, cwd: '/work',
    })
    enableCommand(session, 'on')
    userText(session, 'Background material about old.txt')
    toolCall(session, 'old-checkpoint', 'context_guard_checkpoint', JSON.stringify({ bindings: [{ item_id: 'R001', evidence_ids: ['E9999'] }] }))
    toolResult(session, 'old-checkpoint', JSON.stringify({ status: 'certified' }))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: PROTOCOL_V3_NOTICE }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'Context Guard v3 boundary' },
    }), { surfaceOp: 'append' })
    rawAppend(session)('command/run', { commandId: 'clear-old', name: 'context-guard', args: 'clear', source: { kind: 'user' } })
    userText(session, 'Run pnpm test in the workspace')
    toolCall(session, 'new-read', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work' }))
    toolResult(session, 'new-read', '[exit code: 0]')

    const restored = restoreTestSession(
      SessionId('legacy-upgrade-restore'), structuredClone(session.snapshotEvents()) as never, structuredClone(session.header) as never, SessionLogOffset(0), 'detached',
    )
    const projection = deriveProjection(restored.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true, TEST_HOST_LOCK).projection
    const oldItem = [...projection.items.values()].find((item) => item.normalizedText.includes('old.txt'))!
    const newItem = [...projection.items.values()].find((item) => item.normalizedText.includes('workspace'))!
    expect(oldItem).toMatchObject({ status: 'passed', authority: 'legacy_authority_unclassified' })
    expect(oldItem.legacyFlags).toEqual(expect.arrayContaining(['legacy_generic_run', 'legacy_authority_unclassified']))
    expect(newItem).toMatchObject({ status: 'pending', semanticAction: 'test', authority: 'root_instruction' })
    expect(newItem.legacyFlags).toBeUndefined()
    expect(projection.integrityViolations).toContain('legacy_certificate_non_authoritative')

    const read = [...projection.evidence.values()].find((entry) => entry.callId === 'new-read')!
    const certified = certifyCheckpoint(projection, [{
      itemId: newItem.id, evidenceIds: [read.id], semanticAction: 'test', requestedTarget: newItem.requestedTarget,
      resolvedTarget: read.resolvedTarget, observedState: read.observedState ?? {}, effectEvidenceId: read.id,
      expectedTransition: { predicateId: 'pred.test.outcome', version: 1, predParamsKind: 'inline', parameters: { expected_outcome: { k: 'e', v: 'success' }, min_matches: 1 } },
    }], 'C-new')
    expect(certified.status, JSON.stringify(certified)).toBe('certified')
  })

  it('certifies a deterministic legacy_rebind only after direct-root provenance and fresh v3 evidence', () => {
    const session = createTestSession(SessionId('legacy-deterministic-rebind'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('legacy-deterministic-rebind'), createdAt: 1, cwd: '/work',
    })
    enableCommand(session, 'on')
    userText(session, 'Run pnpm test in the workspace')
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: PROTOCOL_V3_NOTICE }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'Context Guard v3 boundary' },
    }), { surfaceOp: 'append' })
    toolCall(session, 'rebind-test', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work' }))
    toolResult(session, 'rebind-test', '[exit code: 0]')
    const projection = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true, TEST_HOST_LOCK).projection
    const item = [...projection.items.values()][0]
    const fact = [...projection.evidence.values()][0]
    expect(item).toMatchObject({ authority: 'root_instruction', semanticAction: 'test', targetCaptureStatus: 'resolved' })
    expect(item.legacyFlags).toBeUndefined()
    const result = certifyCheckpoint(projection, [{
      itemId: item.id, evidenceIds: [fact.id], semanticAction: 'test', requestedTarget: item.requestedTarget,
      resolvedTarget: fact.resolvedTarget, observedState: {}, effectEvidenceId: fact.id,
      expectedTransition: { predicateId: 'pred.test.outcome', version: 1, predParamsKind: 'inline', parameters: { expected_outcome: { k: 'e', v: 'success' }, min_matches: 1 } },
    }], 'C-legacy-rebind')
    expect(result.status).toBe('certified')

    const uncertainSession = createTestSession(SessionId('legacy-unclassified-negative'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('legacy-unclassified-negative'), createdAt: 1, cwd: '/work',
    })
    enableCommand(uncertainSession, 'on')
    userText(uncertainSession, 'Background material about workspace state')
    uncertainSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: PROTOCOL_V3_NOTICE }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'Context Guard v3 boundary' },
    }), { surfaceOp: 'append' })
    toolCall(uncertainSession, 'unclassified-test', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work' }))
    toolResult(uncertainSession, 'unclassified-test', '[exit code: 0]')
    const uncertain = deriveProjection(uncertainSession.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true).projection
    const uncertainItem = [...uncertain.items.values()][0]
    const uncertainFact = [...uncertain.evidence.values()][0]
    const rejected = certifyCheckpoint(uncertain, [{
      itemId: uncertainItem.id, evidenceIds: [uncertainFact.id], semanticAction: 'test',
      requestedTarget: uncertainItem.requestedTarget, resolvedTarget: uncertainFact.resolvedTarget,
      observedState: {}, effectEvidenceId: uncertainFact.id,
      expectedTransition: { predicateId: 'pred.test.outcome', version: 1, predParamsKind: 'inline', parameters: { expected_outcome: { k: 'e', v: 'success' }, min_matches: 1 } },
    }], 'C-unclassified')
    expect(rejected.status).toBe('incomplete')
    expect(rejected.rejectedBindings[0]?.reasonCode).toBe('legacy_authority_unclassified')
  })

  it('keeps a prepare=false boundary result as a non-authoritative unknown diagnostic on durable replay', async () => {
    const session = createTestSession(SessionId('boundary-unknown-replay'))
    enableCommand(session, 'on')
    userText(session, '等待用户选择后继续')
    const before = deriveProjection(session.snapshotEvents() as never, OPT_IN, {}, true).projection
    const qualification = [...before.items.values()][0].waitAuthorization!
    const args = {
      disposition: 'user_wait' as const,
      qualification_kind: qualification.kind,
      qualification_ids: [qualification.id],
    }
    const boundaryTool = createBoundaryTool(() => before, async () => false, () => {})
    toolCall(session, 'boundary-unknown', 'context_guard_boundary', JSON.stringify(args))
    const value = await boundaryTool.execute(args, undefined as never)
    expect(value).toMatchObject({ status: 'unknown', reason_code: 'boundary_persistence_unknown' })
    toolResult(session, 'boundary-unknown', JSON.stringify(value))

    const replay = deriveProjection(session.snapshotEvents() as never, OPT_IN, {}, true).projection
    expect(replay.integrity).toBe('valid')
    expect(replay.boundaries).toHaveLength(1)
    expect(replay.boundaries[0]).toMatchObject({ persistedResult: 'unknown', reasonCode: 'boundary_persistence_unknown' })
  })

  it('replays certificates against the exact runtime host identity and reports a changed digest as stale-host', () => {
    const session = createTestSession(SessionId('host-identity-replay'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('host-identity-replay'), createdAt: 1, cwd: '/work',
    })
    enableCommand(session, 'on')
    userText(session, 'Run pnpm test in the workspace')
    toolCall(session, 'host-test', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work' }))
    toolResult(session, 'host-test', '[exit code: 0]')
    const hostA: HostLockEvaluation = { ...TEST_HOST_LOCK, digest: 'a'.repeat(64) }
    const runtime = createRuntime(fakeAgent(session), OPT_IN, hostA)
    runtime.setDurability(true)
    runtime.sync()
    const item = [...runtime.projection.items.values()][0]
    const fact = [...runtime.projection.evidence.values()][0]
    const binding = {
      itemId: item.id, evidenceIds: [fact.id], semanticAction: 'test' as const,
      requestedTarget: item.requestedTarget, resolvedTarget: fact.resolvedTarget,
      observedState: fact.observedState ?? {}, effectEvidenceId: fact.id,
      expectedTransition: { predicateId: 'pred.test.outcome', version: 1, predParamsKind: 'inline' as const, parameters: { expected_outcome: { k: 'e' as const, v: 'success' }, min_matches: 1 } },
    }
    const certified = certifyCheckpoint(runtime.projection, [binding], 'C-host', false)
    expect(certified.status).toBe('certified')
    const checkpoint = certified.checkpoint!
    toolCall(session, 'host-checkpoint', 'context_guard_checkpoint', JSON.stringify({ bindings: [{
      item_id: binding.itemId, evidence_ids: binding.evidenceIds, semantic_action: binding.semanticAction,
      requested_target: binding.requestedTarget, resolved_target: binding.resolvedTarget,
      observed_state: binding.observedState, effect_evidence_id: binding.effectEvidenceId,
      expected_transition: {
        predicate_id: binding.expectedTransition.predicateId, version: 1, pred_params_kind: 'inline',
        parameters: binding.expectedTransition.parameters,
      },
    }] }))
    toolResult(session, 'host-checkpoint', JSON.stringify({ status: 'certified', certificate: {
      stop_protocol_version: checkpoint.stopProtocolVersion, certificate_version: checkpoint.certificateVersion,
      epoch: checkpoint.epoch, session_ref_digest: checkpoint.sessionRefDigest, host_lock_digest: checkpoint.hostLockDigest,
      contract_revision: checkpoint.contractRevision, contract_sha256: checkpoint.contractSha256,
      open_digest: checkpoint.openDigest, evidence_sha256: checkpoint.evidenceSha256,
      binding_digest: checkpoint.bindingDigest, certification_digest: checkpoint.certificationDigest,
      goal_ref: checkpoint.goalRef ?? null,
    } }))
    runtime.sync()
    expect(runtime.projection.hostLockDigest).toBe(hostA.digest)
    expect(hasCurrentCertificate(runtime.projection)).toBe(true)

    // The audited JSONL persistence writes omitted root depth as zero.
    // Its roundtrip must preserve a nonempty certificate's session identity.
    const persistedSession = v3SessionView(session, { delegationDepth: 0 })
    const resumed = createRuntime(fakeAgent(persistedSession), OPT_IN, hostA)
    resumed.setDurability(true)
    resumed.sync()
    expect(resumed.projection.integrity).toBe('valid')
    expect(hasCurrentCertificate(resumed.projection)).toBe(true)
    const delegatedSession = v3SessionView(session, { delegationDepth: 1 })
    const delegated = createRuntime(fakeAgent(delegatedSession), OPT_IN, hostA)
    delegated.setDurability(true)
    delegated.sync()
    expect(hasCurrentCertificate(delegated.projection)).toBe(false)

    // Adoption preserves the old effective mode, its replay epoch and its
    // certificate even though the new profile default is always.
    const adopted = createRuntime(fakeAgent(persistedSession), resolveConfig({}), hostA,
      undefined, undefined, undefined, undefined, fixtureActivationReader(persistedSession, 'opt-in'))
    adopted.setDurability(true)
    adopted.sync()
    expect(adopted.projection.epoch).toBe(1)
    expect(adopted.projection.integrity).toBe('valid')
    expect(hasCurrentCertificate(adopted.projection)).toBe(true)
    expect(adopted.projection.items.get(binding.itemId)?.status).toBe('passed')

    // A preserved old certificate does not prevent normal new work under
    // that same adopted mode; new facts certify the added obligation.
    const continuingSession = restoreTestSession(session.id, structuredClone(session.snapshotEvents()) as never,
      structuredClone(session.header) as never, SessionLogOffset(0), 'detached')
    const continuing = createRuntime(fakeAgent(continuingSession), resolveConfig({}), hostA,
      undefined, undefined, undefined, undefined, fixtureActivationReader(continuingSession, 'opt-in'))
    continuing.setDurability(true)
    userText(continuingSession, 'Run pnpm test in /work/new-project')
    toolCall(continuingSession, 'continuing-test', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work/new-project' }))
    toolResult(continuingSession, 'continuing-test', '[exit code: 0]')
    continuing.sync()
    const addedItem = [...continuing.projection.items.values()].find(row => row.id !== binding.itemId)!
    const addedFact = [...continuing.projection.evidence.values()].find(row => row.callId === 'continuing-test')!
    const addedBinding = { ...binding, itemId: addedItem.id, evidenceIds: [addedFact.id],
      requestedTarget: addedItem.requestedTarget, resolvedTarget: addedFact.resolvedTarget,
      observedState: addedFact.observedState ?? {}, effectEvidenceId: addedFact.id }
    expect(continuing.projection.epoch).toBe(1)
    expect(continuing.projection.integrity).toBe('valid')
    expect(certifyCheckpoint(continuing.projection, [binding, addedBinding], 'C-old-new-work', true).status).toBe('certified')

    // Explicit opt-in remains supported for new root sessions too.
    const retained = createRuntime(fakeAgent(persistedSession), resolveConfig({ activation: 'opt-in' }), hostA)
    retained.setDurability(true)
    retained.sync()
    expect(retained.projection.epoch).toBe(1)
    expect(retained.projection.integrity).toBe('valid')
    expect(hasCurrentCertificate(retained.projection)).toBe(true)
    expect(retained.projection.items.get(binding.itemId)?.status).toBe('passed')

    // A fresh always session is a usable continuation route. It imports no
    // old evidence; new work needs its own local call/result and certificate.
    const freshSession = createTestSession(SessionId('always-post-upgrade-work'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('always-post-upgrade-work'), createdAt: 2, cwd: '/work',
    })
    const fresh = createRuntime(fakeAgent(freshSession), resolveConfig({}), hostA)
    expect(fresh.projection.evidence.size).toBe(0)
    expect(fresh.projection.checkpoints).toHaveLength(0)
    userText(freshSession, 'Run pnpm test in the workspace')
    toolCall(freshSession, 'new-test', 'bash', JSON.stringify({ command: 'pnpm test', workdir: '/work' }))
    toolResult(freshSession, 'new-test', '[exit code: 0]')
    fresh.setDurability(true)
    fresh.sync()
    const newItem = [...fresh.projection.items.values()][0]!
    const newFact = [...fresh.projection.evidence.values()][0]!
    const newBinding = { ...binding, itemId: newItem.id, evidenceIds: [newFact.id],
      requestedTarget: newItem.requestedTarget, resolvedTarget: newFact.resolvedTarget,
      observedState: newFact.observedState ?? {}, effectEvidenceId: newFact.id }
    expect(fresh.projection.epoch).toBe(0)
    expect(fresh.projection.integrity).toBe('valid')
    expect(certifyCheckpoint(fresh.projection, [newBinding], 'C-new-work', true).status).toBe('certified')
    expect(hasCurrentCertificate(fresh.projection)).toBe(true)

    const hostB: HostLockEvaluation = { ...hostA, digest: 'b'.repeat(64), profileKind: 'headless' }
    const changed = createRuntime(fakeAgent(session), OPT_IN, hostB)
    changed.setDurability(true)
    changed.sync()
    expect(changed.projection.checkpoints.at(-1)?.hostLockDigest).toBe(hostA.digest)
    expect(hasCurrentCertificate(changed.projection)).toBe(false)
    expect(changed.projection.certificateStatusReason).toBe('stale_host_lock')
    expect(changed.projection.integrity).toBe('valid')
  })

  it('derives enablement only from the native command/run log', () => {
    const session = createTestSession(SessionId('derive-enable-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    expect(runtime.projection.enabled).toBe(true)
    expect(runtime.projection.epoch).toBe(1)

    enableCommand(session, 'off')
    runtime.sync()
    expect(runtime.projection.enabled).toBe(false)
    expect(runtime.projection.epoch).toBe(1)

    enableCommand(session, 'on')
    runtime.sync()
    expect(runtime.projection.enabled).toBe(true)
    expect(runtime.projection.epoch).toBe(2)
  })

  it('derives nothing before the first enable command (opt-in)', () => {
    const session = createTestSession(SessionId('derive-optin-session'))
    userText(session, 'ship the artifact')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    expect(runtime.projection.enabled).toBe(false)
    expect(runtime.projection.items.size).toBe(0)
  })

  it('starts enabled with always activation', () => {
    const session = createTestSession(SessionId('derive-always-session'))
    const runtime = createRuntime(fakeAgent(session), ALWAYS)
    expect(runtime.projection.enabled).toBe(true)
  })

  it('replays existing messages under always while honoring later off and on commands', () => {
    const session = createTestSession(SessionId('derive-always-replay-session'))
    userText(session, 'ship before.txt')
    enableCommand(session, 'off')
    userText(session, 'ship ignored.txt')
    enableCommand(session, 'on')
    userText(session, 'ship after.txt')

    const runtime = createRuntime(fakeAgent(session), ALWAYS)
    const clauses = [...runtime.projection.items.values()].map((item) => item.normalizedText)
    expect(runtime.projection.enabled).toBe(true)
    expect(clauses).toContain('ship before.txt')
    expect(clauses).not.toContain('ship ignored.txt')
    expect(clauses).toContain('ship after.txt')
  })

  it('adopts an old opt-in session without capturing its previously unguarded work', () => {
    const session = createTestSession(SessionId('implicit-always-upgrade'))
    userText(session, 'Explain the existing implementation.')
    const upgraded = createRuntime(fakeAgent(session), resolveConfig({}), undefined,
      undefined, undefined, undefined, undefined, fixtureActivationReader(session, 'opt-in'))
    expect(upgraded.projection.enabled).toBe(false)
    expect(upgraded.projection.policy).toBe('standard')
    expect(upgraded.projection.items.size).toBe(0)
    expect(upgraded.projection.releaseContracts).toHaveLength(0)
    expect(hasCurrentCertificate(upgraded.projection)).toBe(false)
    enableCommand(session)
    userText(session, 'Explain the new implementation.')
    upgraded.sync()
    expect(upgraded.projection.enabled).toBe(true)
    expect(upgraded.projection.items.size).toBeGreaterThan(0)
    expect(hasCurrentCertificate(upgraded.projection)).toBe(false)
  })

  it('preserves persisted off through JSON replay, restart, and later on under the implicit default', () => {
    const session = createTestSession(SessionId('implicit-always-off'))
    userText(session, 'Run before.txt tests.')
    enableCommand(session, 'off')
    userText(session, 'Run ignored.txt tests.')
    // Model the persistence boundary with newly decoded, immutable objects;
    // the restarted runtime cannot reuse the original runtime's WeakSet.
    const decode = () => {
      const events = JSON.parse(JSON.stringify(session.snapshotEvents()))
      const freeze = (value: unknown): void => {
        if (!value || typeof value !== 'object') return
        for (const child of Object.values(value)) freeze(child)
        Object.freeze(value)
      }
      freeze(events)
      return events
    }
    const resumed = { header: session.header, inheritedEventCount: session.inheritedEventCount,
      snapshotEvents: decode } as unknown as Session
    for (const runtime of [createRuntime(fakeAgent(session), resolveConfig({})),
      createRuntime(fakeAgent(resumed), resolveConfig({}))]) {
      runtime.sync()
      expect(runtime.projection.enabled).toBe(false)
      const clauses = [...runtime.projection.items.values()].map(item => item.normalizedText)
      expect(clauses.some(text => text.includes('before.txt'))).toBe(true)
      expect(clauses.some(text => text.includes('ignored.txt'))).toBe(false)
      expect(hasCurrentCertificate(runtime.projection)).toBe(false)
    }
    enableCommand(session, 'on')
    userText(session, 'ship restored.txt')
    const restarted = createRuntime(fakeAgent(resumed), resolveConfig({}))
    expect(restarted.projection.enabled).toBe(true)
    expect([...restarted.projection.items.values()].map(item => item.normalizedText)).toContain('ship restored.txt')
  })

  it('marks recovery needed after a compaction summary', () => {
    const session = createTestSession(SessionId('recovery-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    expect(runtime.consumeRecovery()).toBe(false)

    rawAppend(session)('compaction/summary', {
      compactionId: 'c1',
      summary: [],
      shadowedRange: { start: 0, end: 0 },
      shadowedSeqs: [],
      shadowedTokenCount: 0,
      provider: 'p',
      model: 'm',
    })
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(true)
    expect(runtime.consumeRecovery()).toBe(false)
  })

  it('round-trips markRecoveryNeeded and consumeRecovery', () => {
    const session = createTestSession(SessionId('recovery-session-2'))
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.markRecoveryNeeded()
    expect(runtime.consumeRecovery()).toBe(true)
    expect(runtime.consumeRecovery()).toBe(false)
  })

  it('marks recovery needed once when enablement transitions on', () => {
    const session = createTestSession(SessionId('enable-session'))
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    expect(runtime.consumeRecovery()).toBe(false)
    enableCommand(session, 'on')
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(true)
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(false)
  })

  it('never writes custom session event types (persistence boundary)', () => {
    const session = createTestSession(SessionId('no-custom-events-session'))
    enableCommand(session, 'on')
    userText(session, "Don't touch the API")
    toolCall(session, 'c1', 'read', '{"file_path":"a.txt"}')
    toolResult(session, 'c1', 'ok', { path: 'a.txt' })
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.sync()
    toolCall(session, 'c2', 'context_guard_checkpoint', '{"bindings":[]}')
    toolResult(session, 'c2', JSON.stringify({ status: 'incomplete', contract_revision: 1, open_items: [], rejected_bindings: [] }))
    runtime.sync()
    const custom = session.snapshotEvents().filter((event) => event.type.startsWith('context-guard/'))
    expect(custom).toEqual([])
  })

  it('generates unique evidence IDs and skips the checkpoint tool', () => {
    const session = createTestSession(SessionId('evidence-id-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.setDurability(true)

    toolCall(session, 'c1', 'bash', '{"command":"echo hi"}')
    toolResult(session, 'c1', 'ok')
    toolCall(session, 'c2', 'read', '{"file_path":"a.txt"}')
    toolResult(session, 'c2', 'ok', { path: 'a.txt' })
    toolCall(session, 'c3', 'context_guard_checkpoint', '{"bindings":[]}')
    toolResult(session, 'c3', JSON.stringify({ status: 'incomplete', contract_revision: 0, open_items: [], rejected_bindings: [] }))

    runtime.sync()
    const evidence = [...runtime.projection.evidence.values()]
    const ids = evidence.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(evidence.some((e) => e.toolName === 'context_guard_checkpoint')).toBe(false)
    expect(ids).toContain('E0001')
    expect(ids).toContain('E0002')
  })

  it('captures a prohibition contract from a direct human message', () => {
    const session = createTestSession(SessionId('capture-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    userText(session, "Don't touch the API")
    runtime.sync()
    const prohibition = [...runtime.projection.items.values()].find((item) => item.kind === 'prohibition')
    expect(prohibition).toBeDefined()
    expect(prohibition?.id).toBe('P001')
    expect(prohibition?.normalizedText).toBe('touch the API')
  })

  it('retains a legacy certificate as non-authoritative audit history', () => {
    const session = createTestSession(SessionId('resume-session'))
    enableCommand(session, 'on')
    userText(session, 'verify the generated file src/app.ts')
    toolCall(session, 'c1', 'read', '{"file_path":"src/app.ts"}')
    toolResult(session, 'c1', 'ok', { path: 'src/app.ts' })

    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.setDurability(true)
    runtime.sync()
    const itemId = [...runtime.projection.items.keys()][0]
    toolCall(session, 'c2', 'context_guard_checkpoint', JSON.stringify({ bindings: [{ item_id: itemId, evidence_ids: ['E0001'] }] }))
    toolResult(session, 'c2', JSON.stringify({ status: 'certified', contract_revision: 1, open_items: [], rejected_bindings: [] }))
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(false) // consumed earlier
    expect(runtime.projection.checkpoints).toHaveLength(0)
    expect(runtime.projection.items.get(itemId)?.status).toBe('passed')
    expect(runtime.projection.integrity).toBe('valid')
    expect(runtime.projection.items.get(itemId)?.legacyFlags).toContain('legacy_generic_run')

    // Rebuild over the same event log must reproduce the same state (resume path).
    const rebuilt = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '' }, true)
    expect(rebuilt.projection.checkpoints).toHaveLength(0)
    expect(rebuilt.projection.items.get(itemId)?.status).toBe('passed')
    expect(rebuilt.projection.integrity).toBe('valid')
    expect(rebuilt.projection.items.get(itemId)?.legacyFlags).toContain('legacy_generic_run')
  })

  it('flags corruption when a recorded certificate no longer re-derives', () => {
    const session = createTestSession(SessionId('forged-cert-session'))
    enableCommand(session, 'on')
    userText(session, 'verify the generated file src/app.ts')
    // No evidence at all, but the recorded tool/result claims certification.
    toolCall(session, 'c1', 'context_guard_checkpoint', JSON.stringify({ bindings: [{ item_id: 'R001', evidence_ids: ['E9999'] }] }))
    toolResult(session, 'c1', JSON.stringify({ status: 'certified', contract_revision: 1, open_items: [], rejected_bindings: [], certificate: {} }))
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.setDurability(true)
    runtime.sync()
    expect(runtime.projection.integrity).toBe('corrupt')
  })
})

  it('preserves continuation attempts across rebuilds', () => {
    const session = createTestSession(SessionId('attempts-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.projection.continuationAttempts.set(3, 2)
    runtime.sync()
    expect(runtime.projection.continuationAttempts.get(3)).toBe(2)
  })

  it('does not re-arm recovery from a historical compaction summary', () => {
    const session = createTestSession(SessionId('compaction-once-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    rawAppend(session)('compaction/summary', {
      compactionId: 'c1', summary: [], shadowedRange: { start: 0, end: 0 },
      shadowedSeqs: [], shadowedTokenCount: 0, provider: 'p', model: 'm',
    })
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(true)
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(false)
  })

  it('binds the recovery digest to packet content, revision, and epoch (v0.2.1)', () => {
    const projection = createProjection()
    const packet = '[R001] ship the artifact'
    const digest = recoveryDigest(packet, projection)
    expect(recoveryDigest(packet, projection)).toBe(digest)
    expect(recoveryDigest(`${packet}!`, projection)).not.toBe(digest)
    projection.contractRevision = 2
    expect(recoveryDigest(packet, projection)).not.toBe(digest)
    projection.epoch = 3
    expect(recoveryDigest(packet, projection)).not.toBe(digest)
  })

  it('preserves the recovery digest across rebuilds and forgets it on enablement (v0.2.1)', () => {
    const session = createTestSession(SessionId('recovery-digest-session'))
    enableCommand(session, 'on')
    const runtime = createRuntime(fakeAgent(session), OPT_IN)
    runtime.projection.lastRecoveryDigest = 'digest-1'
    runtime.sync()
    expect(runtime.projection.lastRecoveryDigest).toBe('digest-1')
    enableCommand(session, 'off')
    enableCommand(session, 'on')
    runtime.sync()
    expect(runtime.consumeRecovery()).toBe(true)
    expect(runtime.projection.lastRecoveryDigest).toBeUndefined()
  })

type PreStepHandler = (payload: { agent: Agent }, next: () => Promise<{ kind: string; messages: unknown[] }>) => Promise<{ kind: string; messages: unknown[] }>
type CheckpointTool = { name: string; execute: (args: { bindings: Array<{ item_id: string; evidence_ids: string[] }> }) => Promise<unknown> }

function fakeCtx() {
  const handlers = new Map<string, Array<(...args: never[]) => unknown>>()
  return {
    handlers,
    commands: { register: () => {} },
    sessions: { flush: async () => true },
    on: (event: string, handler: (...args: never[]) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
  }
}

// CG-DSH-001: test locks carry the complete audited graph, whose Goal rows
// make goalAvailable true — so the harness binds a matching live Goal peer
// and the pinned update_goal tool the liveness consistency check requires.
const PINNED_UPDATE_GOAL_TOOL = {
  name: 'update_goal',
  execute: () => undefined,
  parameters: {
    type: 'object',
    required: ['goal_id', 'revision', 'action'],
    properties: {
      goal_id: { type: 'string' },
      revision: { type: 'number' },
      action: { type: 'string', enum: ['edit', 'pause', 'resume', 'complete', 'blocked'] },
      objective: { type: 'string' },
      max_goal_rounds: { type: 'number' },
      blocked_reason: { type: 'string' },
    },
  },
}

function guardedAgent(session: Session) {
  const registered: CheckpointTool[] = []
  const steered: unknown[] = []
  const agent = {
    session,
    steer: (message: unknown) => steered.push(message),
    ctx: {
      tools: {
        register: (tool: CheckpointTool) => registered.push(tool),
        guard: () => {},
        get: (name: string) => (name === 'update_goal' ? PINNED_UPDATE_GOAL_TOOL : undefined),
      },
      get: (name: string) => (name === 'goals'
        ? { get: () => undefined, disarm: async () => undefined }
        : undefined),
    },
  }
  return { agent: agent as unknown as Agent, registered, steered }
}

function startGuard(ctx: ReturnType<typeof fakeCtx>, agent: Agent, source: string) {
  for (const handler of ctx.handlers.get('agent/created') ?? []) {
    ;(handler as (payload: { agent: Agent; source: string }) => void)({ agent, source })
  }
}

async function runPreStep(ctx: ReturnType<typeof fakeCtx>, agent: Agent, claimed: unknown[] = []): Promise<number> {
  const handler = ctx.handlers.get('agent/pre-step')?.[0] as PreStepHandler | undefined
  // The host default keeps the claimed batch and appends any assembled
  // context; tests pass no context so the count is injected + claimed.
  const decision = await handler!({ agent, messages: claimed } as never, async () => ({ kind: 'enter', messages: claimed as never }))
  return decision.messages.length
}

async function rejectCheckpoint(registered: CheckpointTool[], itemId: string) {
  await registered.find(tool => tool.name === 'context_guard_checkpoint')!.execute({ bindings: [{ item_id: itemId, evidence_ids: ['E9999'] }] })
}

function projectionRuntime(projection: ReturnType<typeof createProjection>): GuardRuntime {
  return {
    projection,
    session: createTestSession(SessionId('turn-stop-projection')),
    get lifecycle() { return 'active' as const },
    get protocolV4Present() { return true },
    get protocolV5Present() { return true },
    sync: () => {}, setEnabled: () => {}, setDurability: () => {},
    markRecoveryNeeded: () => {}, consumeRecovery: () => false,
    runHostLockEntry: async <T>(operation: () => Promise<T> | T) => await operation(),
  }
}

function steeringAgent(steered: unknown[], session = createTestSession(SessionId('turn-stop-steering'))): Agent {
  // A live session is part of the contract: the no-progress budget is spent by
  // writing a durable record, so an agent without a session cannot take a turn
  // boundary at all.
  return { steer: (message: unknown) => steered.push(message), session } as unknown as Agent
}

describe('production turn-stopping integration', () => {
  it('steers exactly once for root persistence and yields to an active armed Goal', async () => {
    const projection = createProjection()
    projection.enabled = true
    const item = captureClause('运行 pnpm test。', 'm1', 'R001', 1, { cwd: '/work' })
    const persistence = captureClause('持续推进，直到本轮测试完成为止。', 'm2', 'R002', 1, { cwd: '/work' })
    projection.items.set(item.id, item)
    projection.items.set(persistence.id, persistence)
    projection.contractRevision = 1
    projection.hostTurn = 1
    projection.evidence.set('E-ready', { id: 'E-ready', epoch: 0, callId: 'ready-1', rootCallId: 'ready-1',
      toolName: 'context_guard_observe_test_readiness', toolResultSeq: 3, outcome: 'success',
      capabilities: ['test-input-readiness'], subjects: ['/work'], surfaces: ['scope'], boundedSummarySha256: 'a'.repeat(64),
      semanticAction: 'verify', evidenceRole: 'state', parseStatus: 'supported', readinessForItemId: item.id,
      readinessPredicate: 'test_passed', readinessManifestSha256: 'b'.repeat(64) })
    const runtime = projectionRuntime(projection)
    const steered: unknown[] = []
    const agent = steeringAgent(steered)
    const access = {
      flush: async () => true,
      hostSupported: true,
      readExternalOperation: () => undefined,
    }
    expect(await handleGuardTurnStopping(agent, runtime, access)).toBe('explicit_user_persistence')
    projection.noProgressClaims.set(`correction:${progressFingerprint(projection)}`, new Map([['1', 1]]))
    expect(await handleGuardTurnStopping(agent, runtime, access)).toBe('protocol_correction_already_issued')
    expect(steered).toHaveLength(1)
    expect(JSON.stringify(steered[0])).toContain(PROTOCOL_CORRECTION_NOTICE)

    const goalProjection = createProjection()
    goalProjection.enabled = true
    goalProjection.items.set(item.id, structuredClone(item))
    goalProjection.contractRevision = 1
    goalProjection.currentGoalRef = { id: 'goal-1', revision: 1 }
    goalProjection.currentGoalPhase = 'active'
    goalProjection.currentGoalActivation = 'armed'
    // The host turn the boundary is identified by.
    goalProjection.hostTurn = 1
    // New contract, both directions: the FIRST sighting of a fingerprint is a
    // baseline — the driver keeps the continuation and Guard spends one budget
    // claim durably rather than steering. Only a repeated fingerprint earns the
    // diagnosis and, after that, the bounded stop (covered against the real goal
    // service in tests/domain/v051-goal-lifecycle-composed.test.ts).
    const goalSteers: unknown[] = []
    const goalSession = createTestSession(SessionId('turn-stop-armed-goal'))
    const goalAgent = steeringAgent(goalSteers, goalSession)
    expect(await handleGuardTurnStopping(goalAgent, projectionRuntime(goalProjection), access))
      .toBe('goal_round_driver_owns_continuation')
    expect(goalSteers).toEqual([])
    const records = (goalSession.snapshotEvents() as unknown as Array<{ type: string; data: unknown }>)
      .filter((event) => JSON.stringify(event.data).includes('Context Guard no-progress record:'))
    expect(records).toHaveLength(1)
  })

  it('requires a successful flush and an unchanged immutable candidate before disarm', async () => {
    const projection = createProjection()
    projection.enabled = true
    const item = captureClause('等待用户选择后继续', 'm1', 'R001', 1, { cwd: '/work' })
    item.waitAuthorization = { kind: 'root_explicit_wait', id: 'wait:R001' }
    projection.items.set(item.id, item)
    projection.contractRevision = 1
    projection.currentGoalRef = { id: 'goal-1', revision: 4 }
    projection.currentGoalPhase = 'active'
    projection.currentGoalActivation = 'armed'
    projection.boundaries.push(qualifyBoundary(projection, {
      disposition: 'user_wait', qualificationKind: 'root_explicit_wait', qualificationIds: ['wait:R001'],
    }))
    let disarms = 0
    const goalAccess = {
      get: async () => ({ id: 'goal-1', revision: 4, phase: 'active' as const, activation: 'armed' as const }),
      disarm: async () => { disarms += 1; return { id: 'goal-1', revision: 4, phase: 'active' as const, activation: 'disarmed' as const } },
    }
    const failedFlush = await handleGuardTurnStopping(steeringAgent([]), projectionRuntime(projection), {
      flush: async () => false, hostSupported: true, goalAccess, readExternalOperation: () => undefined,
    })
    expect(failedFlush).toBe('boundary_flush_failed')
    expect(disarms).toBe(0)

    // A target byte changes the contract digest without relying on revision
    // comparison, so the immutable candidate check is independently covered.
    const staleRuntime = projectionRuntime(projection)
    staleRuntime.sync = () => { item.requestedTarget = { scope: '/work-x' } }
    const stale = await handleGuardTurnStopping(steeringAgent([]), staleRuntime, {
      flush: async () => true, hostSupported: true, goalAccess, readExternalOperation: () => undefined,
    })
    expect(stale).toBe('boundary_candidate_stale')
    expect(disarms).toBe(0)
  })

  it('keeps the protocol correction message fixed-size regardless of session debt', async () => {
    const access = { flush: async () => true, hostSupported: true, readExternalOperation: () => undefined }
    const build = (fillerCount: number) => {
      const projection = createProjection()
      projection.enabled = true
      const item = captureClause('运行 pnpm test。', 'm1', 'R001', 1, { cwd: '/work' })
      const persistence = captureClause('持续推进，直到本轮测试完成为止。', 'm2', 'R002', 1, { cwd: '/work' })
      projection.items.set(item.id, item)
      projection.items.set(persistence.id, persistence)
      for (let index = 0; index < fillerCount; index++) {
        const filler = captureClause(`第 ${index + 1} 项遗留任务等待后续安排。`, `m${index + 10}`, `R${String(index + 10).padStart(3, '0')}`, 1, { cwd: '/work' })
        projection.items.set(filler.id, filler)
      }
      projection.contractRevision = 1
      projection.hostTurn = 1
      projection.evidence.set('E-ready', { id: 'E-ready', epoch: 0, callId: 'ready-1', rootCallId: 'ready-1',
        toolName: 'context_guard_observe_test_readiness', toolResultSeq: 3, outcome: 'success',
        capabilities: ['test-input-readiness'], subjects: ['/work'], surfaces: ['scope'], boundedSummarySha256: 'a'.repeat(64),
        semanticAction: 'verify', evidenceRole: 'state', parseStatus: 'supported', readinessForItemId: item.id,
        readinessPredicate: 'test_passed', readinessManifestSha256: 'b'.repeat(64) })
      return projection
    }
    const textOf = (steered: unknown[]) => ((steered[0] as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? ''
    const smallSteered: unknown[] = []
    expect(await handleGuardTurnStopping(steeringAgent(smallSteered), projectionRuntime(build(0)), access))
      .toBe('explicit_user_persistence')
    expect(smallSteered).toHaveLength(1)
    const small = textOf(smallSteered)
    expect(small).toBe(PROTOCOL_CORRECTION_NOTICE)
    expect(small.length).toBeLessThanOrEqual(240)
    const largeSteered: unknown[] = []
    expect(await handleGuardTurnStopping(steeringAgent(largeSteered), projectionRuntime(build(60)), access))
      .toBe('explicit_user_persistence')
    expect(largeSteered).toHaveLength(1)
    // Sixty extra open items must not grow the correction message: it stays the
    // same fixed notice byte for byte, never an appended Expected-IDs list.
    expect(textOf(largeSteered)).toBe(small)
    expect(textOf(largeSteered)).not.toContain('R001')
  })

  it('a cleanup request never carries mutation authority for product repair', () => {
    const session = createTestSession(SessionId('cleanup-scope-authority'), undefined, {
      version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('cleanup-scope-authority'), createdAt: 1, cwd: '/work',
    })
    enableCommand(session, 'on')
    userText(session, '清理构建缓存目录。')
    const projection = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true).projection
    const cleanup = [...projection.items.values()].find((entry) => entry.normalizedText.includes('清理构建缓存'))!
    expect(cleanup).toBeDefined()
    expect(authorizeMutationFromProjection(projection, {
      action: 'modify', contractItemId: cleanup.id, contractItemRevision: cleanup.revision,
      resolvedTarget: { artifact_id: '/work/app.ts', scope: '/work' },
    })).toMatchObject({ status: 'denied' })
  })

  it('live-requalifies every external_wait job immediately before effectuation', async () => {
    const projection = createProjection()
    projection.enabled = true
    projection.externalOperations.set('job-1', { id: 'job-1', epoch: 0, adapterId: 'dsh.jobs.v1', status: 'running' })
    projection.boundaries.push(qualifyBoundary(projection, {
      disposition: 'external_wait', qualificationKind: 'external_operation_pending', qualificationIds: ['job-1'],
    }))
    let reads = 0
    const result = await handleGuardTurnStopping(steeringAgent([]), projectionRuntime(projection), {
      flush: async () => true,
      hostSupported: true,
      externalWaitCapability: { status: 'supported', digest: 'jobs-capability' },
      readExternalOperation: () => { reads += 1; return { id: 'job-1', adapterId: 'dsh.jobs.v1', status: 'completed' } },
    })
    expect(result).toBe('boundary_pre_effect_failure')
    expect(reads).toBe(1)
  })
})

describe('recovery injection dedup (v0.2.1)', () => {
  it('preserves the root wait and exact resume event through checkpoint, compaction and recovery injection', async () => {
    const session = createTestSession(SessionId('wait-recovery-contract'))
    enableCommand(session, 'on')
    userText(session, '请在收到我的确认后再推送代码。')
    const before = deriveProjection(session.snapshotEvents() as never, OPT_IN, {}, true).projection
    const waiting = [...before.items.values()].find(item => item.authorityDisposition === 'conditional_wait')!
    expect(waiting).toMatchObject({ status: 'pending', waitAuthorization: { kind: 'root_explicit_wait' } })
    expect(waiting.resumeEvent).toBeTruthy()
    for (const charBudget of [512, 4000]) {
      const packet = renderRecoveryPacket(before, { charBudget })
      expect(packet).toContain(waiting.resumeEvent!)
      expect(packet).toContain('root_condition_pending')
      expect(packet.length).toBeLessThanOrEqual(charBudget)
    }

    rawAppend(session)('compaction/summary', {
      compactionId: 'wait-c1', summary: [], shadowedRange: { start: 0, end: session.seq },
      shadowedSeqs: [], shadowedTokenCount: 0, provider: 'fixture', model: 'fixture',
    })
    const restored = restoreTestSession(SessionId('wait-recovery-contract'),
      structuredClone(session.snapshotEvents()) as never, structuredClone(session.header) as never,
      SessionLogOffset(0), 'detached')
    const ctx = fakeCtx()
    apply(ctx as never, {
      activation: 'opt-in', hostLockPackages: TEST_HOST_ROWS, hostLockPlatform: 'posix', hostLockProfile: 'web',
    })
    const { agent, registered } = guardedAgent(restored)
    startGuard(ctx, agent, 'resume')
    const checkpoint = await registered.find(tool => tool.name === 'context_guard_checkpoint')!.execute({ bindings: [] })
    expect(checkpoint).toMatchObject({
      available_qualifications: expect.arrayContaining([expect.objectContaining({ kind: 'root_explicit_wait' })]),
      open_items: expect.arrayContaining([expect.objectContaining({
        id: waiting.id, status: 'pending', reason_code: 'root_condition_pending',
        next_step: expect.stringContaining(waiting.resumeEvent!),
      })]),
    })
    expect(checkpoint).not.toMatchObject({ status: 'certified' })
    const handler = ctx.handlers.get('agent/pre-step')![0] as PreStepHandler
    const decision = await handler({ agent, messages: [] } as never, async () => ({ kind: 'enter', messages: [] }))
    const notices = JSON.stringify(decision.messages)
    expect(notices).toContain(waiting.resumeEvent!)
    expect(notices).toContain('root_condition_pending')
    expect(notices).not.toContain('Collect matching evidence')
    const after = deriveProjection(restored.snapshotEvents() as never, OPT_IN, {}, true).projection
    expect(after.items.get(waiting.id)).toMatchObject({
      status: 'pending', waitAuthorization: { kind: 'root_explicit_wait' }, resumeEvent: waiting.resumeEvent,
    })
  })

  it('keeps session-start silent, replays a legacy v3 notice session, and survives strict Session restore', () => {
    const session = createTestSession(SessionId('protocol-notice-session'))
    // A pre-0.5 session carries the old T0 boundary notices as plain history.
    rawAppend(session)('user/message', createUserMessage({
      content: [{ type: 'text', text: PROTOCOL_V3_NOTICE }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: boundContextSummary('Context Guard recorded a replay version boundary') },
    }), { surfaceOp: 'append' })
    enableCommand(session, 'on')
    userText(session, 'verify package.json')
    const ctx = fakeCtx()
    apply(ctx as never, {
      activation: 'opt-in', hostLockPackages: TEST_HOST_ROWS, hostLockPlatform: 'posix', hostLockProfile: 'web',
    })
    const { agent } = guardedAgent(session)
    startGuard(ctx, agent, 'new')
    startGuard(ctx, agent, 'new')

    // T0 is silent: no Guard appends beyond the seeded legacy notice, and a
    // repeated session-start does not add any.
    const notices = session.snapshotEvents().filter((event) => event.type === 'user/message'
      && (event.data as { source?: { kind?: string; plugin?: string } }).source?.kind === 'context-guard'
      && (event.data as { source?: { plugin?: string } }).source?.plugin === 'context-guard')
    expect(notices).toHaveLength(1)
    expect(session.snapshotEvents().some((event) => event.type === 'command/run'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'context-guard')).toBe(false)

    const seed = structuredClone(session.snapshotEvents()) as never
    const header = structuredClone(session.header) as never
    const restored = restoreTestSession(SessionId('protocol-notice-session'), seed, header, SessionLogOffset(0), 'detached')
    const replay = deriveProjection(restored.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true)
    expect([...replay.projection.items.values()].some((item) => item.normalizedText.includes('protocol boundary'))).toBe(false)
    expect([...replay.projection.items.values()].some((item) => item.normalizedText.includes('package.json'))).toBe(true)
  })

  it('injects an unchanged packet once, dedups repeated rejections, and re-injects on new content', async () => {
    const session = createTestSession(SessionId('recovery-dedup-session'))
    enableCommand(session, 'on')
    userText(session, 'ship the artifact')
    const ctx = fakeCtx()
    apply(ctx as never, {
      activation: 'opt-in', hostLockPackages: TEST_HOST_ROWS, hostLockPlatform: 'posix', hostLockProfile: 'web',
    })
    const { agent, registered } = guardedAgent(session)
    startGuard(ctx, agent, 'new')

    expect(await runPreStep(ctx, agent)).toBe(0) // nothing armed
    await rejectCheckpoint(registered, 'R001')
    expect(await runPreStep(ctx, agent)).toBe(2) // first injection: v4 cut boundary + packet
    await rejectCheckpoint(registered, 'R001')
    expect(await runPreStep(ctx, agent)).toBe(0) // unchanged packet is deduped

    // Unrelated generic evidence does not change current actionable guidance content, so the reminder flows again.
    toolCall(session, 'c1', 'bash', '{"command":"pnpm test","workdir":"/work"}')
    toolResult(session, 'c1', '[exit code: 0]')
    await rejectCheckpoint(registered, 'R001')
    expect(await runPreStep(ctx, agent)).toBe(0)
  })

  it('injects the post-resume reminder even when the packet is unchanged (v0.2.1)', async () => {
    const session = createTestSession(SessionId('recovery-resume-session'))
    enableCommand(session, 'on')
    userText(session, 'ship the artifact')
    const ctx = fakeCtx()
    apply(ctx as never, {
      activation: 'opt-in', hostLockPackages: TEST_HOST_ROWS, hostLockPlatform: 'posix', hostLockProfile: 'web',
    })
    const { agent, registered } = guardedAgent(session)
    startGuard(ctx, agent, 'new')
    const registrationCount = registered.length
    await rejectCheckpoint(registered, 'R001')
    expect(await runPreStep(ctx, agent)).toBe(2) // v4 cut boundary + recovery packet
    await rejectCheckpoint(registered, 'R001')
    expect(await runPreStep(ctx, agent)).toBe(0)
    startGuard(ctx, agent, 'resume')
    expect(registered).toHaveLength(registrationCount)
    expect(await runPreStep(ctx, agent)).toBe(2)
  })
})

describe('context-guard clear command (v0.2.1)', () => {
  it('supersedes pending requirements/acceptances, keeps prohibitions, and unlocks completion', () => {
    const session = createTestSession(SessionId('clear-session'))
    enableCommand(session, 'on')
    userText(session, '修改 guard-demo.txt。不要 push。')
    rawAppend(session)('command/run', { commandId: 'cmd-clear', name: 'context-guard', args: 'clear', source: { kind: 'user' } })

    const { projection } = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true)
    const items = [...projection.items.values()]
    const requirement = items.find((item) => item.kind === 'requirement')!
    const prohibition = items.find((item) => item.kind === 'prohibition')!
    expect(requirement.status).toBe('superseded')
    expect(requirement.supersededBy).toMatch(/^CLEAR:\d+$/)
    expect(prohibition.status).toBe('pending')

    // Replay is deterministic: a second derivation reports the same states.
    const replayed = deriveProjection(session.snapshotEvents() as never, OPT_IN, { cwd: '/work' }, true)
    expect([...replayed.projection.items.values()].map((item) => [item.id, item.status]))
      .toEqual(items.map((item) => [item.id, item.status]))

    // An empty-binding checkpoint certifies the cleared contract…
    projection.currentGoalRef = { id: 'goal-clear', revision: 1 }
    expect(certifyCheckpoint(projection, [], 'C001').status).toBe('certified')
    // …and the goal gate releases completion while the guard stays enabled.
    expect(goalCompletionDenial(projection, 'update_goal', { action: 'complete', goal_id: 'goal-clear', revision: 1 })).toBeUndefined()
  })

  it('exposes clear through the slash command and reports the superseded count', () => {
    const projection = createProjection()
    projection.items.set('R001', captureClause('ship the artifact', 'm1', 'R001', 1, { cwd: '/work' }))
    const command = createContextGuardCommand(
      () => projection,
      () => {},
      () => {
        projection.items.get('R001')!.status = 'superseded'
      },
    )
    const handler = command.handler as unknown as (payload: { agent: Agent; rawInput: string }) => { kind: string; text: string }
    const cleared = handler({ agent: {} as Agent, rawInput: 'clear' })
    expect(cleared.kind).toBe('success')
    expect(cleared.text).toContain('1 requirement/acceptance item(s) superseded')
    const usage = handler({ agent: {} as Agent, rawInput: 'bogus' })
    expect(usage.kind).toBe('error')
    expect(usage.text).toContain('clear')
  })
})
