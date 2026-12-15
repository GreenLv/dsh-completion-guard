import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, stat as statFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as pathResolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { type Session, SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { createNativeFileObserver, createNativeGitObserver, createTestReadinessObserver } from '../src/tools/observe.js'
import { deriveProjection } from '../src/domain/derive.js'
import { certifyCheckpoint } from '../src/domain/checkpoint.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'
import { goalCompletionDenial } from '../src/domain/goal-gate.js'
import { currentActionBases, decideTurnBoundary } from '../src/domain/stop-policy.js'
import { createCheckpointTool } from '../src/tools/checkpoint.js'
import { createPrepareTool } from '../src/tools/prepare.js'
import { projectSessionCoreV2 } from '../src/core-v2/session.js'
import { requestedTargetMatchesResolved } from '../src/domain/protocol-manifest.js'
import { authorizeMutationFromProjection } from '../src/runtime.js'


import { createTestSession, createTestSystemPrompt } from './helpers/session-factory.js'


import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
const HOST = { ...evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }),
  auditedForegroundRenderers: ['bash' as const] }
const gitExec = promisify(execFile)
function appendCall(session: Session, id: string, name: string, args: object): void {
  session.append('tool/call', { turn: 1, step: 1, callId: id as never, name, arguments: JSON.stringify(args) })
}
function appendRaw(session: Session, type: string, data: unknown): void {
  ;(session as unknown as { append(type: string, data: unknown): void }).append(type, data)
}
function appendResult(session: Session, id: string, text: string, meta?: JsonValue): void {
  session.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({ callId: id as never, content: [{ type: 'text', text }], isError: false }),
    ...(meta ? { meta } : {}),
  }, { surfaceOp: 'append' })
}

describe('native host file result and independent readback', () => {
  it('does not treat an always-on observation profile as Goal completion adoption', () => {
    const session = createTestSession(SessionId('native-goal-observation'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-goal-observation'), createdAt: 1, cwd: '/work' })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
    const observed = deriveProjection(session.snapshotEvents() as never, { activation: 'always' }, { cwd: '/work' }, true, HOST).projection
    observed.currentGoalRef = { id: 'g', revision: 1 }
    expect(observed.enabled).toBe(true)
    expect(observed.goalCompletionAdopted).toBe(false)
    expect(goalCompletionDenial(observed, 'update_goal', { action: 'complete', goal_id: 'g', revision: 1 })).toBeUndefined()
    session.append('command/run', { commandId: 'adopt' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    const adopted = deriveProjection(session.snapshotEvents() as never, { activation: 'always' }, { cwd: '/work' }, true, HOST).projection
    adopted.currentGoalRef = { id: 'g', revision: 1 }
    expect(adopted.goalCompletionAdopted).toBe(true)
    expect(goalCompletionDenial(adopted, 'update_goal', { action: 'complete', goal_id: 'g', revision: 1 })).toContain('certificate_missing')
  })
  it('certifies an observed edit without a Guard execution qualification or resolution call', async () => {
    const session = createTestSession(SessionId('native-file-v2'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-file-v2'), createdAt: 1, cwd: '/work' })
    session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Modify /work/alpha.txt.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    appendCall(session, 'edit-1', 'edit', { file_path: '/work/alpha.txt', old_string: 'before', new_string: 'after' })
    appendResult(session, 'edit-1', 'edited')
    const content = 'after\n'
    const observer = createNativeFileObserver({ flush: async () => true, fs: {
      resolve: async (path) => ({ displayPath: path }),
      stat: async () => ({ type: 'file', version: 'v2', size: content.length }),
      readText: async () => content,
    } })
    const observed = await observer.execute({ effect_call_id: 'edit-1' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; sha256: string; path: string; effect_call_id: string; action: string }
    expect(observed.status).toBe('observed')
    expect(observed.sha256).toBe(createHash('sha256').update(content).digest('hex'))
    appendCall(session, 'readback-1', 'context_guard_observe_file', { effect_call_id: 'edit-1' })
    appendResult(session, 'readback-1', JSON.stringify(observed), { contextGuardNativeFile: { effectCallId: observed.effect_call_id, path: observed.path, sha256: observed.sha256, action: observed.action } })
    const projection = deriveProjection(session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: '/work' }, true, HOST).projection
    projection.durabilityWatermark = 'confirmed'
    expect(projectSessionCoreV2(session.snapshotEvents() as never, projection)).toMatchObject({ predicates: { R001: 'satisfied' }, certifiable: true })
    const item = [...projection.items.values()].find((row) => row.semanticAction === 'modify')!
    expect(item).toBeDefined()
    const prepared = await createPrepareTool({ getProjection: () => projection }).execute({ item_id: item.id, item_revision: item.revision } as never, undefined as never) as Record<string, unknown>
    expect(prepared).toMatchObject({ status: 'observed', reason_code: 'ordinary_execution_host_owned' })
    expect(prepared).not.toHaveProperty('required_evidence_order')
    const effect = [...projection.evidence.values()].find((row) => row.callId === 'edit-1')!
    const state = [...projection.evidence.values()].find((row) => row.callId === 'readback-1')!
    projection.evidence.set(state.id, { ...state, causedByCallId: 'missing-effect' })
    expect(projectSessionCoreV2(session.snapshotEvents() as never, projection)).toMatchObject({ certifiable: false, predicates: { R001: 'insufficient' } })
    projection.evidence.set(state.id, state)
    projection.coreV2 = projectSessionCoreV2(session.snapshotEvents() as never, projection)
    const binding = { itemId: item.id, evidenceIds: [effect.id, state.id], semanticAction: 'modify' as const,
      requestedTarget: item.requestedTarget, resolvedTarget: { artifact_id: '/work/alpha.txt', scope: '/work' },
      observedState: { post_digest: observed.sha256 }, effectEvidenceId: effect.id, stateEvidenceIds: [state.id] }
    const result = certifyCheckpoint(projection, [binding], 'C-native', false)
    expect(result.status, JSON.stringify(result.rejectedBindings)).toBe('certified')
    expect(result.checkpoint).toMatchObject({ certificateVersion: '3', nativeObservations: { schema: 'dsh.native-observation/v1', digests: [expect.stringMatching(/^[0-9a-f]{64}$/)] } })
    const checkpointArgs = { bindings: [{ item_id: item.id, evidence_ids: [effect.id, state.id], semantic_action: 'modify',
      requested_target: item.requestedTarget, resolved_target: binding.resolvedTarget, observed_state: binding.observedState,
      effect_evidence_id: effect.id, state_evidence_ids: [state.id] }] }
    const checkpointTool = createCheckpointTool(() => projection, () => {})
    const materialized = await checkpointTool.execute(checkpointArgs as never, undefined as never) as { status: string; certificate: Record<string, unknown> }
    expect(materialized).toMatchObject({ status: 'certified', certificate: { native_observations: { schema: 'dsh.native-observation/v1' } } })
    appendCall(session, 'checkpoint-native', 'context_guard_checkpoint', checkpointArgs)
    appendResult(session, 'checkpoint-native', JSON.stringify(materialized))
    const replayed = deriveProjection(session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: '/work' }, true, HOST).projection
    expect(replayed.integrity, JSON.stringify(replayed.integrityViolations)).toBe('valid')
    expect(replayed.checkpoints.at(-1)?.certificateVersion).toBe('3')
    const broken = certifyCheckpoint(projection, [{ ...binding, stateEvidenceIds: [effect.id] }], 'C-broken', false)
    expect(broken.status).toBe('incomplete')
    const changedCause = { ...state, causedByCallId: 'different-edit' }
    projection.evidence.set(state.id, changedCause)
    expect(certifyCheckpoint(projection, [binding], 'C-tampered', false)).toMatchObject({ status: 'incomplete' })
    projection.evidence.set(state.id, { ...state, observedState: { post_digest: 'f'.repeat(64) } })
    expect(certifyCheckpoint(projection, [binding], 'C-changed-fact', false)).toMatchObject({ status: 'incomplete' })
  })
  it('binds the readback to the call-time cwd epoch, not the header or a later directory (F07)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cwd-epoch-'))
    try {
      const oldDir = join(root, 'old'), newDir = join(root, 'new')
      await mkdir(oldDir), await mkdir(newDir)
      await writeFile(join(oldDir, 'result.txt'), 'old directory content\n')
      await writeFile(join(newDir, 'result.txt'), 'new directory content\n')
      const session = createTestSession(SessionId('native-cwd-epoch'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-cwd-epoch'), createdAt: 1, cwd: oldDir })
      // The committed change moves the host directory BEFORE the edit.
      appendRaw(session, 'workspace-root/change', { cwd: newDir })
      appendCall(session, 'edit-rel', 'edit', { file_path: 'result.txt', old_string: 'x', new_string: 'y' })
      appendResult(session, 'edit-rel', 'edited')
      const realFs = {
        resolve: async (path: string, options?: { cwd?: string }) => ({ displayPath: pathResolve(options?.cwd ?? process.cwd(), path) }),
        stat: async (target: { displayPath: string }) => {
          const info = await statFile(target.displayPath)
          return { type: 'file', version: `${info.mtimeMs}:${info.size}`, size: info.size }
        },
        readText: async (target: { displayPath: string }) => readFile(target.displayPath, 'utf8'),
      }
      const observer = createNativeFileObserver({ flush: async () => true, fs: realFs })
      const exec = { agent: { session }, signal: new AbortController().signal } as never
      // The readback must target the file the call's own epoch governed: the
      // NEW directory, while the immutable header cwd still names the old one.
      const observed = await observer.execute({ effect_call_id: 'edit-rel' }, exec) as { status: string; path: string; sha256: string }
      expect(observed.status).toBe('observed')
      expect(observed.path).toBe(join(newDir, 'result.txt'))
      expect(observed.sha256).toBe(createHash('sha256').update('new directory content\n').digest('hex'))
      // A LATER directory change must not rebind the completed effect.
      appendRaw(session, 'workspace-root/change', { cwd: oldDir })
      const again = await observer.execute({ effect_call_id: 'edit-rel' }, exec) as { status: string; path: string }
      expect(again.status).toBe('observed')
      expect(again.path).toBe(join(newDir, 'result.txt'))
      // A relative target under an unreadable timeline is refused rather than
      // read from a guessed directory; an absolute target stays observable.
      const broken = createTestSession(SessionId('native-cwd-broken'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-cwd-broken'), createdAt: 1, cwd: oldDir })
      appendRaw(broken, 'workspace-root/change', { cwd: 'relative-dir' })
      appendCall(broken, 'edit-broken', 'edit', { file_path: 'result.txt', old_string: 'x', new_string: 'y' })
      appendResult(broken, 'edit-broken', 'edited')
      appendCall(broken, 'edit-abs', 'edit', { file_path: join(newDir, 'result.txt'), old_string: 'x', new_string: 'y' })
      appendResult(broken, 'edit-abs', 'edited')
      const brokenExec = { agent: { session: broken }, signal: new AbortController().signal } as never
      expect(await observer.execute({ effect_call_id: 'edit-broken' }, brokenExec)).toMatchObject({ status: 'unavailable', reason_code: 'native_effect_cwd_unresolvable' })
      const absolute = await observer.execute({ effect_call_id: 'edit-abs' }, brokenExec) as { status: string; path: string }
      expect(absolute.status).toBe('observed')
      expect(absolute.path).toBe(join(newDir, 'result.txt'))
      // Logs without change events keep the header-cwd semantics byte-for-byte.
      const legacy = createTestSession(SessionId('native-cwd-legacy'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-cwd-legacy'), createdAt: 1, cwd: newDir })
      appendCall(legacy, 'edit-legacy', 'edit', { file_path: 'result.txt', old_string: 'x', new_string: 'y' })
      appendResult(legacy, 'edit-legacy', 'edited')
      const legacyObserved = await observer.execute({ effect_call_id: 'edit-legacy' }, { agent: { session: legacy }, signal: new AbortController().signal } as never) as { status: string; path: string }
      expect(legacyObserved.status).toBe('observed')
      expect(legacyObserved.path).toBe(join(newDir, 'result.txt'))
    } finally {
      const { rm } = await import('node:fs/promises')
      await rm(root, { recursive: true, force: true })
    }
  })
  it('certifies one foreground host test and rejects a partial compound result', () => {
    const make = (id: string, command: string, text: string) => {
      const session = createTestSession(SessionId(id), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId(id), createdAt: 1, cwd: '/work' })
      session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Run pnpm test in /work.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      appendCall(session, 'test-1', 'bash', { command, workdir: '/work' })
      appendResult(session, 'test-1', text)
      const projection = deriveProjection(session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: '/work' }, true, HOST).projection
      const item = [...projection.items.values()].find((row) => row.semanticAction === 'test')!
      const effect = [...projection.evidence.values()].find((row) => row.callId === 'test-1')!
      const binding = { itemId: item.id, evidenceIds: [effect.id], semanticAction: 'test' as const,
        requestedTarget: item.requestedTarget, resolvedTarget: effect.resolvedTarget, observedState: {},
        expectedTransition: { predicateId: 'pred.test.outcome', version: 1 as const, predParamsKind: 'inline' as const, parameters: { expected_outcome: { k: 'e' as const, v: 'success' }, min_matches: 1 } },
        effectEvidenceId: effect.id }
      projection.durabilityWatermark = 'confirmed'
      projection.coreV2 = projectSessionCoreV2(session.snapshotEvents() as never, projection)
      return { projection, effect, binding, events: session.snapshotEvents() }
    }
    const good = make('native-test-good', 'pnpm test', '10 tests passed')
    expect(projectSessionCoreV2(good.events as never, good.projection)).toMatchObject({ predicates: { R001: 'satisfied' }, certifiable: true })
    expect(good.effect.processFacts).toMatchObject({ outcome: 'success', operationAttribution: 'single_operation' })
    const goodResult = certifyCheckpoint(good.projection, [good.binding], 'C-test', false)
    expect(goodResult, JSON.stringify(goodResult.rejectedBindings)).toMatchObject({ status: 'certified' })
    const bad = make('native-test-compound', 'false; pnpm test', '10 tests passed')
    expect(certifyCheckpoint(bad.projection, [bad.binding], 'C-compound', false)).toMatchObject({ status: 'incomplete' })
  })
  it('reads back a native commit and push from fixed Git queries after persisted results', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-git-'))
    const remote = join(root, 'origin.git'); const work = join(root, 'work')
    await gitExec('git', ['init', '--bare', remote]); await gitExec('git', ['init', '-b', 'main', work])
    await gitExec('git', ['-C', work, 'config', 'user.name', 'Fixture'])
    await gitExec('git', ['-C', work, 'config', 'user.email', 'fixture@example.invalid'])
    await gitExec('git', ['-C', work, 'remote', 'add', 'origin', remote])
    await writeFile(join(work, 'a.txt'), 'first\n'); await gitExec('git', ['-C', work, 'add', 'a.txt'])
    await gitExec('git', ['-C', work, 'commit', '-m', 'first'])
    await writeFile(join(work, 'a.txt'), 'second\n'); await gitExec('git', ['-C', work, 'add', 'a.txt'])
    const session = createTestSession(SessionId('native-git-v2'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-git-v2'), createdAt: 1, cwd: work })
    session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `Commit changes in repository ${work}.` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    appendCall(session, 'native-commit', 'bash', { command: 'git commit -m second', workdir: work })
    const commitOutput = await gitExec('git', ['-C', work, 'commit', '-m', 'second'])
    appendResult(session, 'native-commit', commitOutput.stdout)
    const observer = createNativeGitObserver({ flush: async () => true })
    const commit = await observer.execute({ effect_call_id: 'native-commit' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; parent_oid: string; tree_oid: string }
    expect(commit, JSON.stringify(commit)).toMatchObject({ status: 'observed', post_oid: expect.stringMatching(/^[0-9a-f]{40}$/), parent_oid: expect.any(String), tree_oid: expect.any(String) })
    appendCall(session, 'git-readback', 'context_guard_observe_git', { effect_call_id: 'native-commit' })
    appendResult(session, 'git-readback', JSON.stringify(commit), { contextGuardNativeGit: {
      effectCallId: 'native-commit', action: 'commit', repository: work, branch: 'main', remote: '', refspec: '',
      postOid: commit.post_oid, parentOid: commit.parent_oid, treeOid: commit.tree_oid,
    } })
    const projection = deriveProjection(session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: work }, true, HOST).projection
    const item = [...projection.items.values()].find((row) => row.semanticAction === 'commit')!
    expect(item).toBeDefined()
    expect(item.requestedTarget?.repository, JSON.stringify(item.requestedTarget)).toBe(work)
    expect(requestedTargetMatchesResolved('commit', item.requestedTarget, { repository: work, branch: 'main' }),
      JSON.stringify({ requested: item.requestedTarget, resolved: { repository: work, branch: 'main' } })).toBe(true)
    const effect = [...projection.evidence.values()].find((row) => row.callId === 'native-commit')!
    const state = [...projection.evidence.values()].find((row) => row.callId === 'git-readback')!
    const commitBinding = { itemId: item.id, evidenceIds: [effect.id, state.id], semanticAction: 'commit' as const,
      requestedTarget: item.requestedTarget, resolvedTarget: { repository: work, branch: 'main' },
      observedState: { post_head_oid: commit.post_oid },
      effectEvidenceId: effect.id, stateEvidenceIds: [state.id] }
    const certified = certifyCheckpoint(projection, [commitBinding], 'C-native-git', false)
    expect(certified, JSON.stringify(certified.rejectedBindings)).toMatchObject({ status: 'certified' })
    expect(certifyCheckpoint(projection, [{ ...commitBinding, resolvedTarget: { repository: work, branch: 'other' } }], 'C-wrong-branch', false))
      .toMatchObject({ status: 'incomplete' })
    projection.evidence.set(state.id, { ...state, nativeGitTreeOid: 'f'.repeat(40) })
    const changedTree = certifyCheckpoint(projection, [commitBinding], 'C-changed-tree', false)
    expect(changedTree.status).toBe('certified')
    expect(changedTree.checkpoint?.certificationDigest).not.toBe(certified.checkpoint?.certificationDigest)
    projection.evidence.set(state.id, state)
    appendCall(session, 'amend-attempt', 'bash', { command: 'git commit -m second --amend', workdir: work })
    appendResult(session, 'amend-attempt', commitOutput.stdout)
    expect(await observer.execute({ effect_call_id: 'amend-attempt' }, { agent: { session }, signal: new AbortController().signal } as never))
      .toMatchObject({ status: 'unavailable', reason_code: 'native_git_effect_output_unbound' })
    const pushSession = createTestSession(SessionId('native-push-v2'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('native-push-v2'), createdAt: 1, cwd: work })
    pushSession.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    pushSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `Push repository ${work} to remote origin refspec refs/heads/main:refs/heads/main.` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    appendCall(pushSession, 'native-push', 'bash', { command: 'git push origin refs/heads/main:refs/heads/main', workdir: work })
    const pushed = await gitExec('git', ['-C', work, 'push', 'origin', 'refs/heads/main:refs/heads/main'])
    appendResult(pushSession, 'native-push', pushed.stderr)
    const push = await observer.execute({ effect_call_id: 'native-push' }, { agent: { session: pushSession }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; reason_code: string; remote: string; refspec: string }
    expect(push).toMatchObject({ status: 'observed', post_oid: commit.post_oid })
    appendCall(pushSession, 'push-readback', 'context_guard_observe_git', { effect_call_id: 'native-push' })
    appendResult(pushSession, 'push-readback', JSON.stringify(push), { contextGuardNativeGit: {
      effectCallId: 'native-push', action: 'push', repository: work, branch: 'main', remote: push.remote,
      refspec: push.refspec, postOid: push.post_oid, parentOid: '', treeOid: '',
    } })
    const pushProjection = deriveProjection(pushSession.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: work }, true, HOST).projection
    const pushItem = [...pushProjection.items.values()].find((row) => row.semanticAction === 'push')!
    expect(pushItem).toBeDefined()
    const pushEffect = [...pushProjection.evidence.values()].find((row) => row.callId === 'native-push')!
    const pushState = [...pushProjection.evidence.values()].find((row) => row.callId === 'push-readback')!
    const pushBinding = { itemId: pushItem.id, evidenceIds: [pushEffect.id, pushState.id], semanticAction: 'push' as const,
      requestedTarget: pushItem.requestedTarget, resolvedTarget: { repository: work, remote: 'origin', refspec: push.refspec, local_oid: push.post_oid },
      observedState: { post_head_oid: push.post_oid, remote_oid: push.post_oid }, effectEvidenceId: pushEffect.id,
      stateEvidenceIds: [pushState.id] }
    const pushCertificate = certifyCheckpoint(pushProjection, [pushBinding], 'C-native-push', false)
    expect(pushCertificate, JSON.stringify(pushCertificate.rejectedBindings)).toMatchObject({ status: 'certified' })
  }, 30_000) // Includes fixture setup, two commits, push and independent Git queries.
  it('keeps future observations separate from a ready current test and later resume', async () => {
    const eventsFor = (roots: string[]) => {
      const events: Array<{ seq: number; type: string; data: unknown }> = [
        { seq: 1, type: 'command/run', data: { name: 'context-guard', args: 'on', source: { kind: 'user' } } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        ...roots.map((text, index) => ({ seq: 3 + index, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })),
      ]
      return events
    }
    const derive = (events: ReturnType<typeof eventsFor>) => deriveProjection(events as never, { activation: 'opt-in' }, { cwd: '/work' }, true, HOST).projection
    const future = derive(eventsFor(['按既定计划完成本轮修复。实际收益仍需后续使用观察。改动保持未提交。']))
    expect(currentActionBases(future)).toEqual([])
    expect(decideTurnBoundary(future)).toMatchObject({ action: 'stop', reason: 'safe_yield_pending_preserved' })
    const testEvents = eventsFor(['运行 pnpm test。', '持续推进，直到本轮测试完成为止。'])
    const beforeReady = derive(testEvents)
    const item = [...beforeReady.items.values()].find((row) => row.semanticAction === 'test')!
    expect(currentActionBases(beforeReady)).toEqual([])
    const manifest = '{"scripts":{"test":"vitest run"}}'
    const readinessTool = createTestReadinessObserver({ getProjection: () => beforeReady, flush: async () => true, fs: {
      resolve: async (path) => ({ displayPath: path }), stat: async () => ({ type: 'file', version: 'v1', size: manifest.length }), readText: async () => manifest,
    } })
    const ready = await readinessTool.execute({ item_id: item.id }, { agent: { session: {} }, signal: new AbortController().signal } as never) as { status: string; scope: string; manifest_sha256: string }
    expect(ready.status).toBe('ready')
    testEvents.push({ seq: 5, type: 'tool/call', data: { turn: 1, step: 1, callId: 'ready-1', name: 'context_guard_observe_test_readiness', arguments: JSON.stringify({ item_id: item.id }) } })
    testEvents.push({ seq: 6, type: 'tool/result', data: { turn: 1, step: 1,
      message: createToolResultMessage({ callId: 'ready-1' as never, content: [{ type: 'text', text: JSON.stringify(ready) }], isError: false }),
      meta: { contextGuardTestReadiness: { itemId: item.id, scope: ready.scope, manifestSha256: ready.manifest_sha256, predicate: 'test_passed' } },
    } })
    const missingTest = derive(testEvents)
    expect(currentActionBases(missingTest)).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'test', owner: 'assistant', unmetPredicate: 'test_passed' })]))
    expect(decideTurnBoundary(missingTest)).toMatchObject({ action: 'continue', reason: 'explicit_user_persistence' })
    const resumeEvents = eventsFor(['运行 pnpm test。', '继续。'])
    resumeEvents.push({ ...testEvents[4]!, seq: 5 }, { ...testEvents[5]!, seq: 6 })
    const resumed = derive(resumeEvents)
    expect(decideTurnBoundary(resumed, '继续。')).toMatchObject({ action: 'continue', reason: 'resume_with_actionable_work' })
  })
})

it('offers the certifiable native edit and foreground test bindings to an adopted Goal', async () => {
  const id = SessionId('native-goal-feedback-v4')
  const session = createTestSession(id, undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id, createdAt: 1, cwd: '/work' })
  session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }],
    source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text:
    'Edit /work/calculator.js so add(a,b) returns a+b. Run npm test in /work.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  appendCall(session, 'read-before', 'read', { file_path: '/work/calculator.js' })
  appendResult(session, 'read-before', 'exports.add = (a,b) => a-b;')
  appendCall(session, 'edit-good', 'edit', { file_path: '/work/calculator.js', old_string: 'a-b', new_string: 'a+b' })
  appendResult(session, 'edit-good', 'edited')
  const content = 'exports.add = (a,b) => a+b;\n'
  const digest = createHash('sha256').update(content).digest('hex')
  appendCall(session, 'observe-good', 'context_guard_observe_file', { effect_call_id: 'edit-good' })
  appendResult(session, 'observe-good', JSON.stringify({ status: 'observed', effect_call_id: 'edit-good', path: '/work/calculator.js', sha256: digest, action: 'modify' }),
    { contextGuardNativeFile: { effectCallId: 'edit-good', path: '/work/calculator.js', sha256: digest, action: 'modify', canonicalPath: '/work/calculator.js', canonicalBase: '/work' } })
  appendCall(session, 'test-good', 'bash', { command: 'npm test', workdir: '/work' })
  appendResult(session, 'test-good', 'PASS')
  appendCall(session, 'test-failed', 'bash', { command: 'false', workdir: '/work' })
  appendResult(session, 'test-failed', '[exit code: 1]')
  const events = session.snapshotEvents() as never
  const projection = deriveProjection(events, { activation: 'opt-in' }, { cwd: '/work', sessionHeader: { version: SESSION_FORMAT_VERSION, id: String(id), createdAt: 1, seedLength: 0, delegationDepth: 0 } }, true, HOST).projection
  projection.durabilityWatermark = 'confirmed'
  projection.coreV2 = projectSessionCoreV2(events, projection)
  const editItem = [...projection.items.values()].find(row => row.semanticAction === 'modify')!
  const testItem = [...projection.items.values()].find(row => row.semanticAction === 'test')!
  expect(editItem).toBeDefined(); expect(testItem).toBeDefined()
  const ctx = new Context()
  createTestSystemPrompt(ctx)
  const runtime = new ToolRuntime(ctx)
  runtime.setRoot(new NativeToolRegistry())
  runtime.register(createCheckpointTool(() => projection, () => {}))
/** SDK 0.2.2-rc.1: batch execute — unwrap the sole call's settled result. */
const sole = (batch: { results: readonly { result: unknown }[] }): { isError: boolean; value?: unknown; error?: unknown } => {
  if (batch.results.length !== 1) throw new Error(`expected exactly one settled result, got ${batch.results.length}`)
  return batch.results[0]!.result as { isError: boolean; value?: unknown; error?: unknown }
}
  const response = sole(await runtime.execute({ calls: [{ type: 'tool-call', id: 'feedback' as never, name: 'context_guard_checkpoint',
    arguments: JSON.stringify({ bindings: [] }) }], signal: new AbortController().signal }))
  expect(response.isError).toBe(false)
  const page = response.value as { open_items: Array<{ id: string; reason_code: string; binding_template?: Record<string, unknown> }> }
  const edit = page.open_items.find(row => row.id === editItem.id)!
  const test = page.open_items.find(row => row.id === testItem.id)!
  expect(edit.reason_code).not.toBe('historical_evidence_gap')
  expect(edit.binding_template).toMatchObject({ evidence_ids: [expect.any(String), expect.any(String)],
    effect_evidence_id: expect.any(String), state_evidence_ids: [expect.any(String)] })
  expect(edit.binding_template).not.toHaveProperty('resolution_evidence_id')
  expect(test.binding_template).toMatchObject({ evidence_ids: [expect.any(String)], effect_evidence_id: expect.any(String) })
  const byCall = (callId: string) => [...projection.evidence.values()].find(row => row.callId === callId)!.id
  expect(edit.binding_template?.evidence_ids).toEqual([byCall('edit-good'), byCall('observe-good')])
  expect(test.binding_template?.evidence_ids).toEqual([byCall('test-good')])
  const stateFact = [...projection.evidence.values()].find(row => row.callId === 'observe-good')!
  const testFact = [...projection.evidence.values()].find(row => row.callId === 'test-good')!
  for (const altered of [
    { ...stateFact, causedByCallId: 'foreign-edit' },
    { ...stateFact, resolvedTarget: { artifact_id: '/work/foreign.js' } },
    { ...stateFact, outcome: 'failure' as const },
  ]) {
    projection.evidence.set(stateFact.id, altered)
    const refused = sole(await runtime.execute({ calls: [{ type: 'tool-call', id: `bad-state-${String(altered.causedByCallId ?? 'other')}` as never,
      name: 'context_guard_checkpoint', arguments: JSON.stringify({ bindings: [] }) }], signal: new AbortController().signal }))
    const row = (refused.value as typeof page).open_items.find(value => value.id === editItem.id)!
    expect(row.binding_template).toBeUndefined()
  }
  projection.evidence.set(stateFact.id, stateFact)
  projection.evidence.set(testFact.id, { ...testFact, outcome: 'failure' })
  const failedTest = sole(await runtime.execute({ calls: [{ type: 'tool-call', id: 'failed-test-feedback' as never,
    name: 'context_guard_checkpoint', arguments: JSON.stringify({ bindings: [] }) }], signal: new AbortController().signal }))
  expect((failedTest.value as typeof page).open_items.find(row => row.id === testItem.id)!.binding_template).toBeUndefined()
  projection.evidence.set(testFact.id, testFact)
  const bindings = [edit.binding_template!, test.binding_template!]
  projection.currentGoalRef = { id: 'goal-native', revision: 1 }
  const certified = sole(await runtime.execute({ calls: [{ type: 'tool-call', id: 'certify' as never, name: 'context_guard_checkpoint',
    arguments: JSON.stringify({ bindings }) }], signal: new AbortController().signal }))
  expect(certified.isError).toBe(false)
  expect(certified.value).toMatchObject({ status: 'certified' })
  const domainBindings = bindings.map(row => ({ itemId: row.item_id, evidenceIds: row.evidence_ids,
    semanticAction: row.semantic_action, requestedTarget: row.requested_target, resolvedTarget: row.resolved_target,
    observedState: row.observed_state, effectEvidenceId: row.effect_evidence_id,
    ...(row.state_evidence_ids ? { stateEvidenceIds: row.state_evidence_ids } : {}),
    ...(row.expected_transition ? { expectedTransition: {
      predicateId: (row.expected_transition as Record<string, unknown>).predicate_id,
      version: (row.expected_transition as Record<string, unknown>).version,
      predParamsKind: (row.expected_transition as Record<string, unknown>).pred_params_kind,
      parameters: (row.expected_transition as Record<string, unknown>).parameters,
    } } : {}),
  }))
  const certificate = certifyCheckpoint(projection, domainBindings as never, 'C-goal', false)
  expect(certificate.status, JSON.stringify(certificate.rejectedBindings)).toBe('certified')
  expect(goalCompletionDenial(projection, 'update_goal', { action: 'complete', goal_id: 'goal-native', revision: 1 })).toContain('certificate_missing')
  expect(certificate.checkpoint).toMatchObject({ certificateVersion: '4', nativeObservations: { schema: 'dsh.native-observation/v2' } })
  certificate.checkpoint!.recordedAtSeq = session.seq + 1
  projection.checkpoints.push(certificate.checkpoint!)
  expect(goalCompletionDenial(projection, 'update_goal', { action: 'complete', goal_id: 'goal-native', revision: 1 })).toBeUndefined()
})

describe('CGI-2026-042: one root commit-and-push authorization carries ordinary host work without re-authorization', () => {
  // The original record's five edit/commit shapes (shell/Python edit, direct or
  // Python commit, explicit file edit, text-only result) all flow through ONE
  // root authorization here. DSH never demands re-authorization when the edit
  // provenance is missing: it only limits what that specific item can certify.
  const variants = [
    ['A', 'python edit, direct shell commit', 'python-run', 'shell'],
    ['B', 'observed shell edit, direct shell commit', 'observed', 'shell'],
    ['C', 'explicit file edit, direct shell commit', 'tool-unobserved', 'shell'],
    ['D', 'python edit, python commit', 'python-run', 'python'],
    ['E', 'recognized edit, text-only result', 'tool-text-only', 'shell'],
  ] as const
  it.each(variants)('case %s (%s): push keeps the root authority and certifies from its own observation',
    async (_case, _label, editMode, commitMode) => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-042-'))
      const remote = join(root, 'origin.git'); const work = join(root, 'work')
      await gitExec('git', ['init', '--bare', remote]); await gitExec('git', ['init', '-b', 'main', work])
      await gitExec('git', ['-C', work, 'config', 'user.name', 'Fixture'])
      await gitExec('git', ['-C', work, 'config', 'user.email', 'fixture@example.invalid'])
      await gitExec('git', ['-C', work, 'remote', 'add', 'origin', remote])
      await writeFile(join(work, 'a.txt'), 'first\n'); await gitExec('git', ['-C', work, 'add', 'a.txt'])
      await gitExec('git', ['-C', work, 'commit', '-m', 'first'])
      const session = createTestSession(SessionId('cgi-042-chain'), undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('cgi-042-chain'), createdAt: 1, cwd: work })
      session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
      // ONE root message authorizes the edit, the commit and the push.
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `修改 ${join(work, 'app.py')};提交仓库 ${work} 分支 main;推送仓库 ${work} 远端 origin 引用规范 refs/heads/main:refs/heads/main。` }], source: { kind: 'user' } }), { surfaceOp: 'append' })

      const content = 'version = "2.0"\n'
      await writeFile(join(work, 'app.py'), content)
      let editObservedSha: string | undefined
      if (editMode === 'python-run') {
        appendCall(session, 'host-edit', 'bash', { command: 'python3 -c \'open("app.py","w").write("version = \\"2.0\\"\\n")\'', workdir: work })
        appendResult(session, 'host-edit', 'updated')
      } else {
        appendCall(session, 'host-edit', 'edit', { file_path: join(work, 'app.py'), old_string: 'first', new_string: '2.0' })
        appendResult(session, 'host-edit', editMode === 'tool-text-only' ? 'done' : 'edited')
        if (editMode === 'observed') {
          const { stat: fsStat, readFile: fsRead } = await import('node:fs/promises')
          const observer = createNativeFileObserver({ flush: async () => true, fs: {
            resolve: async (path: string) => ({ displayPath: path }),
            stat: async (target: { displayPath: string }) => ({ type: 'file', version: 'v2', size: (await fsStat(target.displayPath)).size }),
            readText: async (target: { displayPath: string }) => await fsRead(target.displayPath, 'utf8'),
            processPath: (target: { displayPath: string }) => target.displayPath,
            contains: (base: { displayPath: string }, target: { displayPath: string }) => target.displayPath.startsWith(base.displayPath + sep),
          } })
          const observed = await observer.execute({ effect_call_id: 'host-edit' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; sha256: string }
          expect(observed.status).toBe('observed')
          editObservedSha = observed.sha256
          appendCall(session, 'edit-readback', 'context_guard_observe_file', { effect_call_id: 'host-edit' })
          appendResult(session, 'edit-readback', JSON.stringify(observed), { contextGuardNativeFile: { effectCallId: 'host-edit', path: join(work, 'app.py'), sha256: observed.sha256, action: 'modify' } })
        }
      }

      appendCall(session, 'host-commit', 'bash', { command: commitMode === 'shell' ? 'git commit -m second' : 'python3 -c \'commit via wrapper\'', workdir: work })
      await gitExec('git', ['-C', work, 'add', 'app.py'])
      const commitOutput = await gitExec('git', ['-C', work, 'commit', '-m', 'second'])
      appendResult(session, 'host-commit', commitOutput.stdout)
      const gitObserver = createNativeGitObserver({ flush: async () => true })
      const commit = await gitObserver.execute({ effect_call_id: 'host-commit' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; parent_oid: string; tree_oid: string; reason_code?: string }
      if (commitMode === 'shell') {
        expect(commit.status).toBe('observed')
        appendCall(session, 'commit-readback', 'context_guard_observe_git', { effect_call_id: 'host-commit' })
        appendResult(session, 'commit-readback', JSON.stringify(commit), { contextGuardNativeGit: { effectCallId: 'host-commit', action: 'commit', repository: work, branch: 'main', remote: '', refspec: '', postOid: commit.post_oid, parentOid: commit.parent_oid, treeOid: commit.tree_oid } })
      }

      appendCall(session, 'host-push', 'bash', { command: 'git push origin refs/heads/main:refs/heads/main', workdir: work })
      const pushed = await gitExec('git', ['-C', work, 'push', 'origin', 'refs/heads/main:refs/heads/main'])
      appendResult(session, 'host-push', pushed.stderr)
      const push = await gitObserver.execute({ effect_call_id: 'host-push' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; remote: string; refspec: string }
      expect(push.status).toBe('observed')
      appendCall(session, 'push-readback', 'context_guard_observe_git', { effect_call_id: 'host-push' })
      appendResult(session, 'push-readback', JSON.stringify(push), { contextGuardNativeGit: { effectCallId: 'host-push', action: 'push', repository: work, branch: 'main', remote: push.remote, refspec: push.refspec, postOid: push.post_oid, parentOid: '', treeOid: '' } })

      const events = session.snapshotEvents() as never
      const projection = deriveProjection(events, { activation: 'opt-in' }, { cwd: work }, true, HOST).projection
      projection.durabilityWatermark = 'confirmed'
      projection.coreV2 = projectSessionCoreV2(events, projection)
      const modify = [...projection.items.values()].find((row) => row.semanticAction === 'modify')!
      const commitItem = [...projection.items.values()].find((row) => row.semanticAction === 'commit')!
      const pushItem = [...projection.items.values()].find((row) => row.semanticAction === 'push')!
      // All three obligations come from the SAME root message: one authorization.
      expect(modify).toBeDefined(); expect(commitItem).toBeDefined(); expect(pushItem).toBeDefined()
      expect(new Set([modify.sourceMessageId, commitItem.sourceMessageId, pushItem.sourceMessageId]).size).toBe(1)
      const commitAuth = authorizeMutationFromProjection(projection, { action: 'commit', contractItemId: commitItem.id, contractItemRevision: commitItem.revision, resolvedTarget: { repository: work, branch: 'main' } })
      expect(commitAuth, JSON.stringify(commitAuth)).toMatchObject({ status: 'authorized' })
      const pushAuth = authorizeMutationFromProjection(projection, { action: 'push', contractItemId: pushItem.id, contractItemRevision: pushItem.revision, resolvedTarget: { repository: work, remote: 'origin', refspec: 'refs/heads/main:refs/heads/main' } })
      expect(pushAuth, JSON.stringify(pushAuth)).toMatchObject({ status: 'authorized' })
      // Certification status follows the shared-core closure; observation is
      // its only variable input here and authorization never re-arms: the
      // commit/push authority stays with the original root items either way.
      const pushEffect = [...projection.evidence.values()].find((row) => row.callId === 'host-push')!
      const pushState = [...projection.evidence.values()].find((row) => row.callId === 'push-readback')!
      const byId = (callId: string) => [...projection.evidence.values()].find((row) => row.callId === callId)!.id
      const pushBinding = { itemId: pushItem.id, evidenceIds: [pushEffect.id, pushState.id], semanticAction: 'push' as const,
        requestedTarget: pushItem.requestedTarget, resolvedTarget: { repository: work, remote: 'origin', refspec: push.refspec, local_oid: push.post_oid },
        observedState: { post_head_oid: push.post_oid, remote_oid: push.post_oid }, effectEvidenceId: pushEffect.id, stateEvidenceIds: [pushState.id] }
      const unmet = (projection.coreV2?.unmet_requirements ?? []) as string[]
      const checkpointTool = createCheckpointTool(() => projection, () => {})
      const toolBindings = (bindings: Array<Record<string, unknown>>) => ({ bindings: bindings.map((row) => ({
        item_id: row.itemId, evidence_ids: row.evidenceIds, semantic_action: row.semanticAction,
        requested_target: row.requestedTarget, resolved_target: row.resolvedTarget, observed_state: row.observedState,
        effect_evidence_id: row.effectEvidenceId, state_evidence_ids: row.stateEvidenceIds,
      })) as never })
      if (editMode === 'observed') {
        // Fully observed compound chain: every clause is satisfied by its OWN
        // matching effect+state rows — no cross-action satisfaction and no
        // cross-clause consumption — and the REGISTERED checkpoint tool
        // certifies the whole closure.
        expect(unmet).toEqual([])
        const commitEffect = [...projection.evidence.values()].find((row) => row.callId === 'host-commit')!
        const commitState = [...projection.evidence.values()].find((row) => row.callId === 'commit-readback')!
        const editEffect = [...projection.evidence.values()].find((row) => row.callId === 'host-edit')!
        const editState = [...projection.evidence.values()].find((row) => row.callId === 'edit-readback')!
        const bindings = [
          { itemId: modify.id, evidenceIds: [editEffect.id, editState.id], semanticAction: 'modify' as const,
            requestedTarget: modify.requestedTarget, resolvedTarget: { artifact_id: join(work, 'app.py'), scope: work },
            observedState: { post_digest: editObservedSha }, effectEvidenceId: editEffect.id, stateEvidenceIds: [editState.id] },
          { itemId: commitItem.id, evidenceIds: [commitEffect.id, commitState.id], semanticAction: 'commit' as const,
            requestedTarget: commitItem.requestedTarget, resolvedTarget: { repository: work, branch: 'main' },
            observedState: { post_head_oid: commit.post_oid }, effectEvidenceId: commitEffect.id, stateEvidenceIds: [commitState.id] },
          pushBinding,
        ]
        const certified = await checkpointTool.execute(toolBindings(bindings) as never, undefined as never) as { status: string }
        expect(certified).toMatchObject({ status: 'certified' })
      } else {
        // Missing edit provenance keeps the edit item insufficient, so the
        // closure refuses ANY certificate — naming the closure, never the
        // push binding, and never demanding a re-authorization.
        expect(unmet).toContain(modify.id)
        const blocked = await checkpointTool.execute(toolBindings([pushBinding]) as never, undefined as never) as { status: string; rejected?: unknown }
        expect(blocked.status).toBe('incomplete')
      }
      // Template evidence binds ONLY its own clause: with the shared-core
      // closure unmet the page renders no templates at all (nothing is
      // certifiable); any template that does render cites exactly its own
      // effect+state ids and never another clause's rows.
      const fullPage = await checkpointTool.execute({ bindings: [] } as never, undefined as never) as { open_items: Array<{ id: string; binding_template?: { evidence_ids: string[] } }> }
      const ownIds = new Map<string, string[]>([
        [modify.id, [byId('host-edit'), ...editMode === 'observed' ? [byId('edit-readback')] : []]],
        [commitItem.id, commitMode === 'shell' ? [byId('host-commit'), byId('commit-readback')] : [byId('host-commit')]],
        [pushItem.id, [byId('host-push'), byId('push-readback')]],
      ])
      for (const row of fullPage.open_items) {
        const ids = row.binding_template?.evidence_ids
        if (!ids) continue
        for (const id of ids) expect(ownIds.get(row.id) ?? []).toContain(id)
      }
      if (editMode !== 'observed') {
        for (const row of fullPage.open_items.filter((entry) => entry.id === modify.id)) {
          expect(row.binding_template).toBeUndefined()
        }
      }
    }, 30_000) // Each variant performs a complete local Git authorization chain.
})


describe('review: a Git operation cannot satisfy a different same-repository action', { timeout: 30_000 }, () => {
  async function observed(required: 'commit' | 'push', performed: 'commit' | 'push') {
    const root = await mkdtemp(join(tmpdir(), 'dsh-git-action-review-'))
    const remote = join(root, 'origin.git'); const work = join(root, 'work')
    await gitExec('git', ['init', '--bare', remote]); await gitExec('git', ['init', '-b', 'main', work])
    await gitExec('git', ['-C', work, 'config', 'user.name', 'Fixture'])
    await gitExec('git', ['-C', work, 'config', 'user.email', 'fixture@example.invalid'])
    await gitExec('git', ['-C', work, 'remote', 'add', 'origin', remote])
    await writeFile(join(work, 'a.txt'), 'first\n')
    await gitExec('git', ['-C', work, 'add', 'a.txt']); await gitExec('git', ['-C', work, 'commit', '-m', 'first'])
    const id = SessionId(`review-${required}-${performed}`)
    const session = createTestSession(id, undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id, createdAt: 1, cwd: work })
    session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
    const text = required === 'commit' ? `Commit changes in repository ${work}.` : `Push repository ${work} to remote origin refspec refs/heads/main:refs/heads/main.`
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    if (performed === 'commit') {
      await writeFile(join(work, 'a.txt'), 'second\n'); await gitExec('git', ['-C', work, 'add', 'a.txt'])
    }
    const command = performed === 'commit' ? 'git commit -m second' : 'git push origin refs/heads/main:refs/heads/main'
    appendCall(session, 'actual-operation', 'bash', { command, workdir: work })
    const result = await gitExec('git', ['-C', work, ...(performed === 'commit' ? ['commit', '-m', 'second'] : ['push', 'origin', 'refs/heads/main:refs/heads/main'])])
    appendResult(session, 'actual-operation', performed === 'commit' ? result.stdout : result.stderr)
    const observer = createNativeGitObserver({ flush: async () => true })
    const state = await observer.execute({ effect_call_id: 'actual-operation' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; parent_oid: string; tree_oid: string; remote: string; refspec: string }
    expect(state).toMatchObject({ status: 'observed' })
    appendCall(session, 'actual-readback', 'context_guard_observe_git', { effect_call_id: 'actual-operation' })
    appendResult(session, 'actual-readback', JSON.stringify(state), { contextGuardNativeGit: { effectCallId: 'actual-operation', action: performed, repository: work, branch: 'main', remote: performed === 'push' ? 'origin' : '', refspec: performed === 'push' ? 'refs/heads/main:refs/heads/main' : '', postOid: state.post_oid, parentOid: state.parent_oid ?? '', treeOid: state.tree_oid ?? '' } })
    const projection = deriveProjection(session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: work }, true, HOST).projection
    projection.durabilityWatermark = 'confirmed'
    const core = projectSessionCoreV2(session.snapshotEvents() as never, projection)!
    const item = [...projection.items.values()].find(row => row.semanticAction === required)!
    expect(item).toBeDefined()
    const { rm } = await import('node:fs/promises')
    await rm(root, {recursive: true, force: true})
    return { core, item }
  }
  it.each(['commit', 'push'] as const)('does not mark %s satisfied by only the other Git action', async required => {
    const { core, item } = await observed(required, required === 'commit' ? 'push' : 'commit')
    const predicates = core.predicates as Record<string, string>
    expect(predicates[item.id], JSON.stringify(core)).not.toBe('satisfied')
    expect(core.certifiable).toBe(false)
  })
  it.each(['commit', 'push'] as const)('accepts an observed matching %s action', async required => {
    const { core, item } = await observed(required, required)
    const predicates = core.predicates as Record<string, string>
    expect(predicates[item.id], JSON.stringify(core)).toBe('satisfied')
    expect(core.certifiable).toBe(true)
  })
})

describe('review: a compound commit-and-push root satisfied by only one action', { timeout: 30_000 }, () => {
  it('satisfies only the observed clause, keeps the other insufficient, and refuses certification', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-compound-partial-'))
    const remote = join(root, 'origin.git'); const work = join(root, 'work')
    await gitExec('git', ['init', '--bare', remote]); await gitExec('git', ['init', '-b', 'main', work])
    await gitExec('git', ['-C', work, 'config', 'user.name', 'Fixture'])
    await gitExec('git', ['-C', work, 'config', 'user.email', 'fixture@example.invalid'])
    await gitExec('git', ['-C', work, 'remote', 'add', 'origin', remote])
    await writeFile(join(work, 'a.txt'), 'first\n'); await gitExec('git', ['-C', work, 'add', 'a.txt'])
    await gitExec('git', ['-C', work, 'commit', '-m', 'first'])
    const id = SessionId('review-compound-partial')
    const session = createTestSession(id, undefined, { version: SESSION_FORMAT_VERSION, isSeeded: false, id, createdAt: 1, cwd: work })
    session.append('command/run', { commandId: 'on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Context Guard protocol boundary: v6.0.0' }], source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' } }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `提交仓库 ${work} 分支 main;推送仓库 ${work} 远端 origin 引用规范 refs/heads/main:refs/heads/main。` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    // ONLY the push runs and is natively observed; no commit ever happens.
    appendCall(session, 'host-push', 'bash', { command: 'git push origin refs/heads/main:refs/heads/main', workdir: work })
    const pushed = await gitExec('git', ['-C', work, 'push', 'origin', 'refs/heads/main:refs/heads/main'])
    appendResult(session, 'host-push', pushed.stderr)
    const observer = createNativeGitObserver({ flush: async () => true })
    const push = await observer.execute({ effect_call_id: 'host-push' }, { agent: { session }, signal: new AbortController().signal } as never) as { status: string; post_oid: string; remote: string; refspec: string }
    expect(push.status).toBe('observed')
    appendCall(session, 'push-readback', 'context_guard_observe_git', { effect_call_id: 'host-push' })
    appendResult(session, 'push-readback', JSON.stringify(push), { contextGuardNativeGit: { effectCallId: 'host-push', action: 'push', repository: work, branch: 'main', remote: push.remote, refspec: push.refspec, postOid: push.post_oid, parentOid: '', treeOid: '' } })
    const events = session.snapshotEvents() as never
    const projection = deriveProjection(events, { activation: 'opt-in' }, { cwd: work }, true, HOST).projection
    projection.durabilityWatermark = 'confirmed'
    projection.coreV2 = projectSessionCoreV2(events, projection)
    const commitItem = [...projection.items.values()].find((row) => row.semanticAction === 'commit')!
    const pushItem = [...projection.items.values()].find((row) => row.semanticAction === 'push')!
    const predicates = (projection.coreV2?.predicates ?? {}) as Record<string, string>
    expect(predicates[pushItem.id]).toBe('satisfied')
    expect(predicates[commitItem.id]).toBe('insufficient')
    expect((projection.coreV2?.unmet_requirements ?? []) as string[]).toContain(commitItem.id)
    expect(projection.coreV2?.certifiable).toBe(false)
    // The satisfied clause alone cannot certify the closure, and Goal/Stop
    // completion stays gated: nothing may report the whole task done.
    const tool = createCheckpointTool(() => projection, () => {})
    const pushEffect = [...projection.evidence.values()].find((row) => row.callId === 'host-push')!
    const pushState = [...projection.evidence.values()].find((row) => row.callId === 'push-readback')!
    const refused = await tool.execute({ bindings: [{ item_id: pushItem.id, evidence_ids: [pushEffect.id, pushState.id], semantic_action: 'push',
      requested_target: pushItem.requestedTarget, resolved_target: { repository: work, remote: 'origin', refspec: push.refspec, local_oid: push.post_oid },
      observed_state: { post_head_oid: push.post_oid, remote_oid: push.post_oid }, effect_evidence_id: pushEffect.id, state_evidence_ids: [pushState.id] }] } as never, undefined as never) as { status: string }
    expect(refused).toMatchObject({ status: 'incomplete' })
    const { rm } = await import('node:fs/promises')
    await rm(root, { recursive: true, force: true })
  })
})
