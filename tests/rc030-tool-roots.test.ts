import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { NativeToolRegistry, apply as applyNativeRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { apply as applyPinnedGoalTool } from '@deepseek-ai/dsh-tool-goal'
import { createScope } from '@deepseek-ai/dsh-scope'
import { applyWithFixtureActivation as apply } from './activation-fixture.js'
import { announceTestAgent, createTestSession, createTestSystemPrompt, ensureTestSessionData } from './helpers/session-factory.js'
import { hasPinnedUpdateGoalTool } from '../src/runtime.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../src/domain/host-lock.js'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const HOST_LOCK = evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })

interface GoalState {
  id: string
  revision: number
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  roundsStarted: number
  maxGoalRounds: number
  activation: 'armed' | 'disarmed'
}

function createGoalService(options: { id: string; revision?: number }) {
  let goal: GoalState = {
    id: options.id, revision: options.revision ?? 1, objective: 'finish the bounded probe',
    phase: 'active', roundsStarted: 1, maxGoalRounds: 8, activation: 'armed',
  }
  let completed = 0
  let blocked = 0
  const service = {
    get: () => goal,
    disarm: () => {
      goal = { ...goal, activation: 'disarmed' as const }
      return goal
    },
    complete: (_agent: unknown, ref: { id: string; revision: number }) => {
      if (ref.id !== goal.id || ref.revision !== goal.revision) throw new Error('goal ref mismatch')
      completed += 1
      goal = { ...goal, revision: goal.revision + 1, phase: 'complete' as const, activation: 'disarmed' as const }
      return goal
    },
    block: (_agent: unknown, ref: { id: string; revision: number }, _reason: { code: string; message: string }) => {
      if (ref.id !== goal.id || ref.revision !== goal.revision) throw new Error('goal ref mismatch')
      blocked += 1
      goal = { ...goal, revision: goal.revision + 1, phase: 'blocked' as const, activation: 'disarmed' as const }
      return goal
    },
  }
  return { service, counts: () => ({ completed, blocked }), state: () => goal }
}

function seedSession(id: string, goalId: string): Session {
  const sessionId = SessionId(id)
  const session = createTestSession(sessionId, undefined, {
    version: SESSION_FORMAT_VERSION, isSeeded: false, id: sessionId, createdAt: 1, cwd: '/work',
  })
  session.append('command/run', {
    commandId: 'cmd-on' as never, name: 'context-guard', args: 'on', source: { kind: 'user' },
  })
  session.append('goal/change', {
    kind: 'goal/change', version: 1, operation: 'create',
    goal: { id: goalId, revision: 1, objective: 'finish the bounded probe', phase: 'active', maxGoalRounds: 8 },
    roundsStarted: 1, createdAt: 1, updatedAt: 1,
  } as never)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'finish the bounded probe' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return session
}

async function composeBase() {
  const ctx = new Context()
  ensureTestSessionData(ctx)
  new SessionProjectionRegistry(ctx)
  createTestSystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(AgentRegistry).await()
  const tools = new ToolRuntime(ctx)
  ctx.provide('commands', { register: () => () => {} } as never)
  ctx.provide('sessions', { flush: async () => true, get: () => undefined } as never)
  ctx.provide('workingDirectory', { ensure: async () => '/work' } as never)
  return { ctx, tools }
}

function agentFor(ctx: Context, session: Session): Agent {
  const raw = { id: session.id, session, ctx, status: 'running', steer: () => {}, followup: () => {} }
  ;(raw as unknown as { ctx: Context }).ctx = createScope(ctx, raw).ctx
  return raw as unknown as Agent
}

function guardSeams(goalAvailable: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'rc030-tool-roots-'))
  tempRoots.push(root)
  return {
    hostLock: { ...HOST_LOCK, goalAvailable },
    privateLedgerRoot: join(root, 'ledger'),
  }
}

function soleResult(batch: { results: readonly { result: unknown }[] }) {
  expect(batch.results).toHaveLength(1)
  return batch.results[0]!.result as {
    isError: boolean
    value?: unknown
    content?: Array<{ type: string; text?: string }>
    error?: { message?: string; info?: { code?: string } }
  }
}

function callTool(
  ctx: Context,
  tools: ToolRuntime,
  agent: Agent,
  name: string,
  args: unknown,
  id: string,
  toolStep?: ToolStep,
) {
  return ctx.agents.withInitiator(agent, () => tools.execute({
    agent,
    ...(toolStep ? { toolStep } : {}),
    calls: [{ type: 'tool-call', id: id as never, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  }))
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map(block => block.text ?? '').join('')
}

describe('rc.030 tool roots and Goal', () => {
  it.each([
    { allow: undefined, checkpoint: true, goal: true },
    { allow: [], checkpoint: false, goal: false },
    { allow: ['context_guard_checkpoint'], checkpoint: true, goal: false },
    { allow: ['update_goal'], checkpoint: false, goal: true },
  ])('respects the rc.4 native tool allowlist $allow for Guard and Goal', async ({ allow, checkpoint, goal }) => {
    const { ctx, tools } = await composeBase()
    try {
      applyNativeRegistry(ctx, allow === undefined ? {} : { allow })
      ctx.provide('goals', createGoalService({ id: 'allow-goal' }).service as never)
      apply(ctx, { activation: 'opt-in' }, guardSeams(true))
      await applyPinnedGoalTool(ctx as never, {})
      const agent = agentFor(ctx, seedSession('rc4-allow', 'allow-goal'))
      await announceTestAgent(ctx.agents, agent)
      const names = tools.getAll(agent).map(tool => tool.name)
      const declarations = ToolStep.capture(tools, agent).declarations.map(tool => tool.name)
      if (allow !== undefined) expect(names).toEqual(allow)
      for (const [name, visible] of [['context_guard_checkpoint', checkpoint], ['update_goal', goal]] as const) {
        expect(names.includes(name)).toBe(visible)
        expect(declarations.includes(name)).toBe(visible)
        expect(Boolean(tools.get(name, agent))).toBe(visible)
      }
      expect(hasPinnedUpdateGoalTool(agent)).toBe(goal)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('verifies the real pinned update_goal on the native root and fails closed on a PTC root', async () => {
    const native = await composeBase()
    native.tools.setRoot(new NativeToolRegistry())
    const nativeSession = seedSession('rc030-native-root', 'goal-native')
    const nativeAgent = agentFor(native.ctx, nativeSession)
    const nativeGoals = createGoalService({ id: 'goal-native' })
    native.ctx.provide('goals', nativeGoals.service as never)
    await announceTestAgent(native.ctx.agents, nativeAgent)
    await applyPinnedGoalTool(native.ctx as never, {})

    const nativeDefinition = native.tools.get('update_goal', nativeAgent)
    expect(nativeDefinition).toBeDefined()
    expect(hasPinnedUpdateGoalTool(nativeAgent)).toBe(true)
    expect(native.tools.getAll(nativeAgent).map(tool => tool.name)).toContain('update_goal')
    expect(native.tools.get('update_goal', nativeAgent)).toBe(nativeDefinition)
    const nativeStep = ToolStep.capture(native.tools, nativeAgent)
    expect(nativeStep.declares(nativeDefinition!)).toBe(true)

    const ptcBase = await composeBase()
    const fakeRuntime = {
      language: 'typescript',
      isolation: 'test',
      programFormat: 'function-body',
      retainsState: false,
      sandboxMode: undefined,
      timeout: undefined,
      resolve(request: Record<string, unknown>) {
        return { ...request, cwd: '/work', timeoutMs: null }
      },
      async run(_spec: Record<string, unknown>) {
        return { output: [] }
      },
      async release() {},
    }
    const ptc = new PtcToolRegistry(ptcBase.ctx as never, {
      name: 'run_code', runtime: fakeRuntime as never,
    })
    const disposeRoot = ptc.mountRoot()
    const ptcSession = seedSession('rc030-ptc-root', 'goal-ptc')
    const ptcAgent = agentFor(ptcBase.ctx, ptcSession)
    const ptcGoals = createGoalService({ id: 'goal-ptc' })
    ptcBase.ctx.provide('goals', ptcGoals.service as never)
    await announceTestAgent(ptcBase.ctx.agents, ptcAgent)
    await applyPinnedGoalTool(ptcBase.ctx as never, {})
    ptcBase.tools.register(defineTool({
      name: 'harmless_counter',
      description: 'count harmless executions',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number', required: true } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => ({ count: 1 }),
    }))

    // Actual rc.4 visibility: the PTC root exposes only its program entry.
    expect(ptcBase.tools.get('update_goal', ptcAgent)).toBeUndefined()
    expect(ptcBase.tools.getAll(ptcAgent).map(tool => tool.name)).toEqual(['run_code'])
    expect(ToolStep.capture(ptcBase.tools, ptcAgent).declarations.map(tool => tool.name)).toEqual(['run_code'])
    // No trusted Goal schema is reachable through the public root interface,
    // and private PTC bindings are deliberately not enumerated: fail closed.
    expect(hasPinnedUpdateGoalTool(ptcAgent)).toBe(false)
    disposeRoot()
    await ptcBase.ctx.fiber.dispose()
    await native.ctx.fiber.dispose()
  })

  it('runs the real native guard through ToolRuntime with exec.definition and ToolStep', async () => {
    const { ctx, tools } = await composeBase()
    tools.setRoot(new NativeToolRegistry())
    const goals = createGoalService({ id: 'goal-native-guard' })
    ctx.provide('goals', goals.service as never)
    apply(ctx, { activation: 'opt-in' }, guardSeams(true))
    await applyPinnedGoalTool(ctx as never, {})

    const session = seedSession('rc030-native-guard', 'goal-native-guard')
    const agent = agentFor(ctx, session)
    await announceTestAgent(ctx.agents, agent)
    const updateGoal = tools.get('update_goal', agent)
    expect(updateGoal).toBeDefined()
    expect(hasPinnedUpdateGoalTool(agent)).toBe(true)
    const step = ToolStep.capture(tools, agent)
    expect(step.declares(updateGoal!)).toBe(true)

    const seen: Array<{ name: string; definition?: unknown }> = []
    ctx.tools.guard((exec) => {
      seen.push({ name: exec.name, definition: exec.definition })
      return undefined
    })

    const denied = soleResult(await callTool(ctx, tools, agent, 'update_goal', {
      goal_id: 'goal-native-guard', revision: 1, action: 'complete',
    }, 'native-complete-denied', step))
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('Context Guard denial [certificate_missing]')
    expect(goals.counts()).toEqual({ completed: 0, blocked: 0 })
    const deniedSeen = seen.find(entry => entry.name === 'update_goal')
    expect(deniedSeen?.definition).toBe(updateGoal)

    const blocked = soleResult(await callTool(ctx, tools, agent, 'update_goal', {
      goal_id: 'goal-native-guard', revision: 1, action: 'blocked', blocked_reason: 'waiting on the host',
    }, 'native-blocked-allowed', step))
    expect(blocked.isError).toBe(false)
    expect(blocked.value).toMatchObject({ goal: { phase: 'blocked' } })
    expect(goals.counts()).toEqual({ completed: 0, blocked: 1 })
    const allowedSeen = seen.filter(entry => entry.name === 'update_goal')
    expect(allowedSeen).toHaveLength(2)
    expect(allowedSeen[1]?.definition).toBe(updateGoal)
    await ctx.fiber.dispose()
  })

  it('fails closed when the resolved update_goal definition drifts from the pinned schema', async () => {
    const { ctx, tools } = await composeBase()
    tools.setRoot(new NativeToolRegistry())
    const goals = createGoalService({ id: 'goal-drifted' })
    ctx.provide('goals', goals.service as never)
    apply(ctx, { activation: 'opt-in' }, guardSeams(false))
    tools.register(defineTool({
      name: 'update_goal',
      description: 'drifted update goal definition',
      parameters: {
        goal_id: { type: 'string', required: true },
        revision: { type: 'number', required: true },
        action: { type: 'string', required: true, enum: ['complete'] },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { status: { type: 'string', required: true } } },
        render: () => [{ type: 'text', text: '{"status":"executed"}' }],
      },
      execute: async () => ({ status: 'executed' }),
    }))
    const session = seedSession('rc030-drifted-goal', 'goal-drifted')
    const agent = agentFor(ctx, session)
    await announceTestAgent(ctx.agents, agent)
    expect(hasPinnedUpdateGoalTool(agent)).toBe(false)
    const step = ToolStep.capture(tools, agent)
    const seen: Array<{ name: string; definition?: unknown }> = []
    ctx.tools.guard((exec) => {
      seen.push({ name: exec.name, definition: exec.definition })
      return undefined
    })
    const denied = soleResult(await callTool(ctx, tools, agent, 'update_goal', {
      goal_id: 'goal-drifted', revision: 1, action: 'complete',
    }, 'drifted-complete-denied', step))
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('Context Guard denial [unpinned_update_goal]')
    expect(goals.counts()).toEqual({ completed: 0, blocked: 0 })
    expect(seen.find(entry => entry.name === 'update_goal')?.definition).toBe(tools.get('update_goal', agent))
    await ctx.fiber.dispose()
  })

  it('runs real PTC nested dispatch: harmless effects execute, denied Goal completion does not count, and outer success is not inner success', async () => {
    const { ctx, tools } = await composeBase()
    const goals = createGoalService({ id: 'goal-ptc-guard' })
    ctx.provide('goals', goals.service as never)
    let harmlessCount = 0
    const fakeRuntime = {
      language: 'typescript',
      isolation: 'test',
      programFormat: 'function-body',
      retainsState: false,
      sandboxMode: undefined,
      timeout: undefined,
      resolve(request: Record<string, unknown>) {
        return { ...request, cwd: '/work', timeoutMs: null }
      },
      async run(spec: Record<string, unknown>) {
        const namespace = (spec.bindings as Array<{
          global: string
          functions: Record<string, (args: unknown) => Promise<unknown>>
        }>).find(entry => entry.global === 'tools')
        const functions = namespace?.functions ?? {}
        const output: Array<{ type: 'text'; text: string }> = []
        const invoke = async (name: string, args: unknown) => {
          const fn = functions[name]
          if (typeof fn !== 'function') {
            output.push({ type: 'text', text: `${name}:missing` })
            return
          }
          try {
            await fn(args)
            output.push({ type: 'text', text: `${name}:ok` })
          } catch (error) {
            output.push({ type: 'text', text: `${name}:error:${error instanceof Error ? error.message : String(error)}` })
          }
        }
        const program = String(spec.program ?? '')
        if (program.includes('counter')) await invoke('harmless_counter', {})
        if (program.includes('complete')) {
          await invoke('update_goal', { goal_id: 'goal-ptc-guard', revision: 1, action: 'complete' })
        }
        if (program.includes('blocked')) {
          await invoke('update_goal', {
            goal_id: 'goal-ptc-guard', revision: 1, action: 'blocked', blocked_reason: 'waiting on the host',
          })
        }
        return { output }
      },
      async release() {},
    }
    // The audited host graph says Goal is available, but a PTC root cannot
    // prove the pinned Goal tool schema through public root lookups. The live
    // binding check fails closed (host_lock_goal_capability_mismatch).
    const disposeRoot = new PtcToolRegistry(ctx as never, {
      name: 'run_code', runtime: fakeRuntime as never,
    }).mountRoot()
    apply(ctx, { activation: 'opt-in' }, guardSeams(true))
    await applyPinnedGoalTool(ctx as never, {})
    tools.register(defineTool({
      name: 'harmless_counter',
      description: 'count harmless executions',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number', required: true } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => {
        harmlessCount += 1
        return { count: harmlessCount }
      },
    }))

    const session = seedSession('rc030-ptc-guard', 'goal-ptc-guard')
    const agent = agentFor(ctx, session)
    await announceTestAgent(ctx.agents, agent)
    const step = ToolStep.capture(tools, agent)
    expect(step.declarations.map(tool => tool.name)).toEqual(['run_code'])
    expect(tools.get('update_goal', agent)).toBeUndefined()
    expect(hasPinnedUpdateGoalTool(agent)).toBe(false)

    const seenDefinitions: Array<{ name: string; definition?: unknown }> = []
    ctx.tools.guard((exec) => {
      seenDefinitions.push({ name: exec.name, definition: exec.definition })
      return undefined
    })
    const executeProgram = (program: string, id: string) =>
      callTool(ctx, tools, agent, 'run_code', { code: program, description: 'bounded tool root probe' }, id, step)

    const allowed = soleResult(await executeProgram('counter', 'ptc-counter'))
    expect(allowed.isError).toBe(false)
    expect(harmlessCount).toBe(1)
    expect(goals.counts()).toEqual({ completed: 0, blocked: 0 })

    const denied = soleResult(await executeProgram('complete', 'ptc-complete-denied'))
    // The program caught the denial, so the OUTER run_code result succeeds;
    // that must not turn the inner protected action into a success.
    expect(denied.isError).toBe(false)
    expect(textOf(denied)).toContain('update_goal:error:')
    expect(textOf(denied)).toContain('Context Guard denial [stale_host]')
    expect(goals.counts()).toEqual({ completed: 0, blocked: 0 })
    expect(harmlessCount).toBe(1)
    const deniedDispatch = session.snapshotEvents().find(event =>
      event.type === 'tool/ptc-dispatch'
      && (event.data as { name?: string }).name === 'update_goal'
      && (event.data as { arguments?: { action?: string } }).arguments?.action === 'complete')
    expect(deniedDispatch).toBeDefined()
    expect(deniedDispatch?.data).toMatchObject({ isError: true })
    expect(JSON.stringify(deniedDispatch?.data)).toContain('Context Guard denial [stale_host]')
    const innerDefinition = seenDefinitions.find(entry =>
      entry.name === 'update_goal' && entry.definition !== undefined)?.definition
    expect(innerDefinition).toBeDefined()
    expect((innerDefinition as { name?: string }).name).toBe('update_goal')

    const compliant = soleResult(await executeProgram('counter blocked', 'ptc-counter-blocked'))
    expect(compliant.isError).toBe(false)
    expect(harmlessCount).toBe(2)
    expect(goals.counts()).toEqual({ completed: 0, blocked: 1 })

    const direct = soleResult(await callTool(ctx, tools, agent, 'update_goal', {
      goal_id: 'goal-ptc-guard', revision: 1, action: 'complete',
    }, 'ptc-direct-update-goal', step))
    expect(direct.isError).toBe(true)
    expect(direct.error?.info?.code).toBe('UNKNOWN_TOOL')
    expect(goals.counts()).toEqual({ completed: 0, blocked: 1 })

    disposeRoot()
    await ctx.fiber.dispose()
  })
})
