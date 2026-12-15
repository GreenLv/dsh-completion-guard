import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { apply } from '../../src/runtime.js'
import { PROTOCOL_V6_NOTICE } from '../../src/domain/derive.js'
import { evaluateHostLock, EXPECTED_HOST_PACKAGES } from '../../src/domain/host-lock.js'


import { createTestSession } from './session-factory.js'
const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { force: true, recursive: true }) })

/** Use the actual Session, command dispatcher, tool and lifecycle registrations. */
interface RegisteredGuard {
  path: string
  agent: Agent
  session: Session
  tools: Map<string, any>
  handlers: Map<string, (event: any) => any>
  guards: ((call: any) => string | undefined)[]
  flush: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  start(turn?: number): void
  say(...parts: string[]): void
  answer(turn?: number): void
  stop(turn?: number): Promise<void>
  end(turn?: number): void
  cmd(args: string): Promise<NonNullable<Awaited<ReturnType<CommandRuntime['execute']>>>['result']>
  check(): Promise<any>
}

export async function registeredGuard(host?: { agent: Agent; goals?: unknown }, options: {
  supported?: boolean; flush?: () => Promise<boolean>; path?: string
} = {}): Promise<RegisteredGuard> {
  const path = options.path ?? mkdtempSync(join(tmpdir(), 'dcg-registered-'))
  if (!options.path) directories.push(path)
  const id = SessionId('registered')
  const session = host?.agent.session ?? createTestSession(id, undefined, {
    version: SESSION_FORMAT_VERSION, isSeeded: false, id, createdAt: 1, cwd: '/work',
  })
  const tools = new Map<string, any>(), handlers = new Map<string, (event: any) => any>()
  const guards: ((call: any) => string | undefined)[] = []
  const commands = new CommandRuntime(new Context())
  const agent = host?.agent ?? { id: session.id, session, steer: vi.fn() } as unknown as Agent
  tools.set('update_goal', { name: 'update_goal', execute() {}, parameters: { type: 'object',
    properties: { action: { type: 'string', enum: ['edit', 'pause', 'resume', 'complete', 'blocked'] },
      blocked_reason: {}, goal_id: { type: 'string' }, max_goal_rounds: {}, objective: {}, revision: { type: 'number' } },
    required: ['goal_id', 'revision', 'action'] } })
  Object.assign(agent, { ctx: { get: (key: string) => key === 'goals' ? host?.goals : undefined, tools: {
    register: (tool: any) => { tools.set(tool.name, tool) }, get: (name: string) => tools.get(name),
    guard: (fn: (call: any) => string | undefined) => { guards.push(fn) },
  } } })
  const flush = vi.fn(options.flush ?? (async () => true))
  const ctx = {
    commands, get: (key: string) => key === 'agents' ? { list: () => [], get: () => agent } : undefined,
    sessions: { get: () => session, flush },
    on: (key: string, handler: (event: any) => any) => { handlers.set(key, handler) },
  }
  const lock = evaluateHostLock(EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
  apply(ctx as never, {}, { hostLock: { ...lock, goalAvailable: Boolean(host?.goals),
    ...(options.supported === false ? { status: 'unsupported' as const } : {}) },
    activationBindingsRoot: path, privateLedgerRoot: join(path, 'ledger') })
  await handlers.get('agent/created')!({ agent, source: options.path ? 'resume' : 'startup' })
  if (!session.seq) session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: PROTOCOL_V6_NOTICE }],
    source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'v6' },
  }), { surfaceOp: 'append' })
  return {
    path, agent, session, tools, handlers, guards, flush,
    start: (turn = 1) => session.append('turn/start', { turn }),
    say: (...parts: string[]) => session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: parts.map(text => ({ type: 'text' as const, text })),
    }), { surfaceOp: 'append' }),
    answer: (turn = 1) => session.append('assistant/message', { turn, step: turn, message: { role: 'assistant',
      content: [{ type: 'text', text: 'TCP delivers an ordered stream.' }] } } as never, { surfaceOp: 'append' }),
    stop: (turn = 1) => handlers.get('agent/turn-stopping')!({ agent, turn }),
    end: (turn = 1) => session.append('turn/end', { turn, reason: { kind: 'completed' } }),
    cmd: async (args: string) => (await commands.execute(agent, '/context-guard ' + args, [], new AbortController().signal))!.result,
    check: () => tools.get('context_guard_checkpoint').execute({ bindings: [] }),
  }
}
