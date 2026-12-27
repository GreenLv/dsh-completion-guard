import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import {
  checkSessionLog,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionHeaderMeta,
  type SessionId,
  type SessionLogOffset,
  type SessionMessageProjection,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session'
import {
  ArraySessionData,
  SessionDataService,
  type SessionData,
  type SessionDataCreateOptions,
  type SessionDataReadOptions,
  type SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'
import { Session as SessionImplementation, SessionStore } from '@deepseek-ai/dsh-session-store'

import { SystemPrompt, type Config as SystemPromptConfig } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'


/**
 * Thin real-SDK provider and factories for tests that need a detached or live
 * Session without reimplementing the event log or replacing the real runtime.
 * Sessions are built from the SDK's own validation, ArraySessionData, and
 * Session.fromData; only the storage-less SessionDataService wiring is local.
 */
export class ArraySessionDataService extends SessionDataService {
  protected async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    return new ArraySessionData(
      checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'),
      this,
    )
  }

  async open(_id: SessionId, _options: SessionDataReadOptions | SessionDataWriteOptions): Promise<never> {
    throw new Error('array session data service cannot open persisted sessions')
  }
}

const detachedContext = new Context()
const detachedDataService = new ArraySessionDataService(detachedContext)

export function createTestSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
  inheritedEventCount?: SessionLogOffset,
  projections?: readonly SessionMessageProjection[],
): Session {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  const data = new ArraySessionData(log, detachedDataService)
  return SessionImplementation.fromData(data, { mode: 'create', projections })
}

export function restoreTestSession(
  id: SessionId,
  seed: readonly SessionEvent[],
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
  eventState: SessionSeedEventState = 'detached',
  projections?: readonly SessionMessageProjection[],
): Session {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, eventState)
  const data = new ArraySessionData(log, detachedDataService)
  return SessionImplementation.fromData(data, { mode: 'restore', projections })
}

export function ensureTestSessionData(ctx: Context): ArraySessionDataService {
  const existing = ctx.get('sessionData') as ArraySessionDataService | undefined
  if (existing !== undefined) return existing
  return new ArraySessionDataService(ctx)
}

export async function createLiveTestSession(
  ctx: Context,
  id: SessionId,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const dataService = ensureTestSessionData(ctx)
  if (ctx.get('sessions') === undefined) new SessionStore(ctx)
  const data = await dataService.create(id, meta)
  const store = ctx.sessions
  const session = store.prepare(data, { mode: 'create' })
  store.enter(session)
  store.announce(session)
  return session
}

type PromptOverrides = Partial<Omit<SystemPromptConfig, 'includeHarnessIdentity' | 'includeRuntimeContext'>> & {
  includeHarnessIdentity?: boolean
  includeRuntimeContext?: boolean
}

export function createTestSystemPrompt(ctx: Context, overrides: PromptOverrides = {}): SystemPrompt {
  return new SystemPrompt(ctx, {
    includeHarnessIdentity: { get: () => overrides.includeHarnessIdentity ?? true },
    includeRuntimeContext: { get: () => overrides.includeRuntimeContext ?? true },
    personaPrefix: overrides.personaPrefix ?? { get: () => '' },
    personaSuffix: overrides.personaSuffix ?? { get: () => '' },
    toolOrder: overrides.toolOrder ?? { get: () => undefined },
  })
}

/** Publish a fixture agent through the SDK's ordered lifecycle primitives. */
export async function announceTestAgent(registry: AgentRegistry, agent: Agent): Promise<() => void> {
  const detach = registry.enter(agent)
  try {
    await registry.announce(agent, 'startup')
    return detach
  } catch (error) {
    detach()
    throw error
  }
}

export function createTestToolRuntime(ctx: Context): ToolRuntime {
  const runtime = new ToolRuntime(ctx)
  runtime.setRoot(new NativeToolRegistry())
  return runtime
}
