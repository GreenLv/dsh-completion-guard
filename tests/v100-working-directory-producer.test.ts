import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveProjection } from '../src/domain/derive.js'
import { captureHostWorkdir, HOST_WORKDIR_PREFIX, hostWorkdirForCall } from '../src/domain/host-workdir.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'
import type { DerivedEnvelope } from '../src/domain/types.js'


import { createTestSession, createTestSystemPrompt, ensureTestSessionData } from './helpers/session-factory.js'

const require = createRequire(import.meta.url)
const producerRequire = createRequire(require.resolve('@deepseek-ai/dsh-tool-bash'))
const workingDirectory = await import(pathToFileURL(producerRequire.resolve('@deepseek-ai/dsh-working-directory')).href)

describe('F-CG0100-01 official cwd producer recovery', () => {
  it('refuses a pre-execute receipt when real ensure recovers after tool/call', async () => {
    // Native realpath expands Windows 8.3 TEMP aliases before binding the
    // immutable header and assertions; production path equality stays exact.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cg-cwd-origin-')))
    const other = realpathSync.native(mkdtempSync(join(tmpdir(), 'cg-cwd-other-')))
    const ctx = new Context()
    ensureTestSessionData(ctx); new SessionProjectionRegistry(ctx); createTestSystemPrompt(ctx)
    new LocalFileSystem(ctx, { cwd: root, diffBasisMaxBytes: 10485760 })
    // SDK 0.2.2-rc.1: session projection registration became an awaited
    // resource acquisition, so the service must start through the plugin
    // lifecycle; bare construction never runs [Service.init] and every
    // get/set/ensure call would dereference the missing projection handle.
    const servicePlugin = ctx.plugin(workingDirectory.WorkingDirectoryService, { defaultDirectory: root })
    await servicePlugin.await()
    const service = (ctx as unknown as { workingDirectory: InstanceType<typeof workingDirectory.WorkingDirectoryService> }).workingDirectory
    expect(service.workingDirectoryProjectionHandle).toBeDefined()
    const id = SessionId('cwd-recovery')
    const session = createTestSession(id, undefined, { version: SESSION_FORMAT_VERSION, id, isSeeded: false, createdAt: 1, cwd: root })
    const agent = { id, session, ctx, inject: () => {} }
    const host = { ...evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }), auditedForegroundRenderers: ['bash' as const] }
    try {
      session.append('turn/start', { turn: 1 })
      await service.set(agent, other)
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run npm test.' }] }), { surfaceOp: 'append' })
      const call = session.append('tool/call', { turn: 1, step: 1, callId: 'c1' as never, name: 'bash', arguments: '{"command":"npm test"}' })
      const receipt = captureHostWorkdir(session, { agent, callId: 'c1', rootCallId: 'c1', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: other }) }, true)
      expect(receipt?.effectiveCwd).toBe(other)
      expect(captureHostWorkdir(session, { agent, callId: 'c1', rootCallId: 'c1', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: root }) }, true)).toBeUndefined()
      // A lexical alias is never accepted as the physical policy/effective root.
      const alias = `${other}${other.includes('\\') ? '\\.' : '/.'}`
      expect(captureHostWorkdir(session, { agent, callId: 'c1', rootCallId: 'c1', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: alias }) }, true)).toBeUndefined()
      rmSync(other, { recursive: true })
      const actualExecutionDirectory = await service.ensure(agent)
      expect(actualExecutionDirectory).toBe(root)
      expect((session.snapshotEvents() as unknown as Array<{ type: string; data?: unknown }>)
        .filter((event) => event.type === 'workspace-root/change').map((event) => event.data)).toEqual([
        { cwd: other }, { cwd: root },
      ])
      const result = session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1' as never, content: [{ type: 'text', text: 'ok' }], isError: false }) }, { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({ source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'pre-execute workdir' }, content: [{ type: 'text', text: HOST_WORKDIR_PREFIX + JSON.stringify(receipt) }] }), { surfaceOp: 'append' })
      const events = session.snapshotEvents() as unknown as DerivedEnvelope[]
      const p = deriveProjection(events, { activation: 'always' }, { cwd: root, sessionHeader: { version: 4, id, createdAt: 1, seedLength: 0, delegationDepth: 0 } }, true, host).projection
      expect([...p.evidence.values()][0]?.outcome).toBe('unknown')
      expect(hostWorkdirForCall(events, call as never, result as never, receipt!.rootSeq, receipt!.sessionRefDigest, host.digest, other, root)).toBeUndefined()
      // Recovery must re-acquire trusted state: a NEW call in the recovered
      // epoch gets a fresh receipt whose policy root matches the current
      // directory, not the stale pre-recovery epoch.
      session.append('tool/call', { turn: 1, step: 2, callId: 'c2' as never, name: 'bash', arguments: '{"command":"npm test"}' })
      const recovered = captureHostWorkdir(session, { agent, callId: 'c2', rootCallId: 'c2', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: root }) }, true)
      expect(recovered).toMatchObject({ version: 2, effectiveCwd: root, headerCwd: root, policyRoot: root, originCwd: root })
    } finally { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }) }
  })

  it('gives legacy working-directory changes no switching authority and treats host switches as boundaries', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cg-cwd-legacy-')))
    const other = realpathSync.native(mkdtempSync(join(tmpdir(), 'cg-cwd-host-')))
    const ctx = new Context()
    ensureTestSessionData(ctx); new SessionProjectionRegistry(ctx); createTestSystemPrompt(ctx)
    new LocalFileSystem(ctx, { cwd: root, diffBasisMaxBytes: 10485760 })
    await ctx.plugin(workingDirectory.WorkingDirectoryService, { defaultDirectory: root }).await()
    const service = (ctx as unknown as { workingDirectory: InstanceType<typeof workingDirectory.WorkingDirectoryService> }).workingDirectory
    const id = SessionId('cwd-legacy-host')
    const session = createTestSession(id, undefined, { version: SESSION_FORMAT_VERSION, id, isSeeded: false, createdAt: 1, cwd: root })
    const agent = { id, session, ctx, inject: () => {} }
    const host = { ...evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }), auditedForegroundRenderers: ['bash' as const] }
    const derive = () => deriveProjection(session.snapshotEvents() as unknown as DerivedEnvelope[], { activation: 'always' },
      { cwd: root, sessionHeader: { version: 4, id, createdAt: 1, seedLength: 0, delegationDepth: 0 } }, true, host).projection
    try {
      // Legacy events are inert in the real 0.3.0 projection and in Guard.
      ;(session as unknown as { append(type: string, data: unknown): void }).append('working-directory/change', { cwd: other })
      expect(service.get(session)).toBe(root)
      await expect(service.ensure(agent)).resolves.toBe(root)
      expect(derive().cwdEpochs).toBeUndefined()
      expect(captureHostWorkdir(session, { agent, callId: 'none', rootCallId: 'none', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: root }) }, true)).toBeUndefined()
      // A same-directory host switch is still a new epoch, and the remote
      // host's directory is never treated as this machine's local path.
      ;(session as unknown as { append(type: string, data: unknown): void }).append('workspace-root/change',
        { cwd: root, host: { id: 'remote-1', cwd: other } })
      const remote = derive()
      const remoteSeq = (session.snapshotEvents() as unknown as Array<{ seq: number; type: string }>)
        .find((event) => event.type === 'workspace-root/change')!.seq
      expect(remote.integrity).toBe('valid')
      expect(remote.cwdEpochs).toEqual([{ seq: remoteSeq, cwd: root, host: { id: 'remote-1', cwd: other } }])
      expect(remote.cwdHost).toEqual({ id: 'remote-1', cwd: other })
      expect(captureHostWorkdir(session, { agent, callId: 'none', rootCallId: 'none', name: 'bash', arguments: { command: 'npm test' } } as never,
        host, { resolve: () => ({ sessionId: id, workspaceRoot: root }) }, true)).toBeUndefined()
      ;(session as unknown as { append(type: string, data: unknown): void }).append('workspace-root/change', { cwd: root })
      const local = derive()
      expect(local.cwdEpochs).toEqual([
        { seq: remoteSeq, cwd: root, host: { id: 'remote-1', cwd: other } },
        { seq: remoteSeq + 1, cwd: root },
      ])
      expect(local.cwdHost).toBeUndefined()
    } finally { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }) }
  })

  it('keeps cross-epoch evidence and old receipts from crossing a workspace-root boundary', () => {
    const root = '/work/origin', other = '/work/moved'
    const host = { ...evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }), auditedForegroundRenderers: ['bash' as const] }
    const events: DerivedEnvelope[] = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run npm test.' }] } },
      { seq: 3, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"npm test","workdir":"sub"}' } },
      { seq: 4, type: 'workspace-root/change', data: { cwd: other } },
      { seq: 5, type: 'tool/result', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1' as never, content: [{ type: 'text', text: 'PASS' }], isError: false }) } },
    ]
    const projection = deriveProjection(events, { activation: 'always' }, { cwd: root, sessionHeader: { version: 4, id: 'x', createdAt: 1, seedLength: 0, delegationDepth: 0 } }, true, host).projection
    const fact = [...projection.evidence.values()][0]!
    expect(fact.subjects).toContain('/work/origin/sub')
    expect(fact.outcome).toBe('unknown')
    // Legacy directory events give neither a current epoch nor a receipt reset.
    const legacy: DerivedEnvelope[] = [
      { seq: 1, type: 'working-directory/change', data: { cwd: other } },
      { seq: 2, type: 'turn/start', data: { turn: 1 } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run npm test.' }] } },
      { seq: 4, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: '{"command":"npm test","workdir":"sub"}' } },
      { seq: 5, type: 'tool/result', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c2' as never, content: [{ type: 'text', text: 'PASS' }], isError: false }) } },
    ]
    const legacyProjection = deriveProjection(legacy, { activation: 'always' }, { cwd: root, sessionHeader: { version: 4, id: 'x', createdAt: 1, seedLength: 0, delegationDepth: 0 } }, true, host).projection
    expect(legacyProjection.cwdEpochs).toBeUndefined()
    expect([...legacyProjection.evidence.values()][0]?.subjects).not.toContain('/work/moved/sub')
    expect([...legacyProjection.evidence.values()][0]?.subjects).toContain('sub')
  })
})
