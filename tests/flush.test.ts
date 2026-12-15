import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { createLiveTestSession } from './helpers/session-factory.js'

describe('session flush durability', () => {
  it('dispatches session/flush for a live session and reports participation', async () => {
    const ctx = new Context()
    const store = new SessionStore(ctx)
    const session = await createLiveTestSession(ctx, SessionId('flush-session'), { cwd: '/tmp' })

    let flushed = false
    ctx.on('session/flush', () => {
      flushed = true
    })

    const participated = await store.flush(session)
    expect(participated).toBe(true)
    expect(flushed).toBe(true)
  })

  it('reports no participation when no durability listener is registered', async () => {
    const ctx = new Context()
    const store = new SessionStore(ctx)
    const session = await createLiveTestSession(ctx, SessionId('flush-session-empty'), { cwd: '/tmp' })

    const participated = await store.flush(session)
    expect(participated).toBe(false)
  })
})
