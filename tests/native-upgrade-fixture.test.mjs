import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import * as domain from '../src/domain/index.js'
import { createContextGuardCommand } from '../src/commands/context-guard.js'
import { predecessorActivationFixture, runPredecessorActivationFixture } from '../scripts/native_upgrade_fixture_v131.mjs'
import { inject as nativeProbeInject } from '../scripts/native_host_probe_v070.mjs'


import { createTestSession } from './helpers/session-factory.js'

const predecessorVersions = ['0.13.0', '0.13.1', '0.13.2', '0.13.3', '0.13.4', '0.14.0', '0.15.0']
const dirs = []
afterEach(() => { for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true }) })
it.each(predecessorVersions)('binds both modes on every native profile to the executed %s writer and its exact module inventory', version => {
  const fixture = predecessorActivationFixture(version)
  expect(new Set(fixture.rows.map(row => row.profile))).toEqual(new Set(['web', 'headless', 'desktop']))
  expect(fixture.moduleHashes['dist/domain/index.js']).toMatch(/^[a-f0-9]{64}$/)
  for (const row of fixture.rows) {
    expect(domain.validateActivationBinding(JSON.parse(row.binding))).toMatchObject({ initialMode: row.mode })
    expect(row.messages.length).toBeGreaterThanOrEqual(2)
  }
})

it.each([...predecessorVersions.flatMap(version => ['web', 'headless', 'desktop'].flatMap(profile => ['none', 'zstd'].map(compression => [version, profile, compression, false]))),
  ['0.13.1', 'web', 'none', true], ['0.13.3', 'web', 'zstd', true], ['0.13.4', 'web', 'zstd', true], ['0.14.0', 'web', 'zstd', true], ['0.15.0', 'web', 'zstd', true]])('checks %s predecessor bytes and live state on %s/%s restores (misreport=%s)', async (version, profile, compression, misreport) => {
  const root = mkdtempSync(join(tmpdir(), 'guard-native-upgrade-')); dirs.push(root)
  const require = createRequire(join(process.cwd(), 'package.json'))
  const persistence = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href)
  const ctx = new Context()
  const plugin = ctx.plugin(persistence.apply ?? persistence.default ?? persistence, { root: join(root, 'logs'), compression })
  await plugin.await()
  const projections = new WeakMap()
  const commands = new CommandRuntime(ctx)
  commands.register(createContextGuardCommand(agent => projections.get(agent), () => {}, () => {}))
  let probeContext
  let agentContext
  expect(nativeProbeInject).toContain('commands')
  await ctx.plugin({ name: 'upgrade-probe', inject: nativeProbeInject.filter(name => name === 'commands'), apply: child => { probeContext = child } }).await()
  await ctx.plugin({ name: 'upgrade-agent', apply: child => { agentContext = child.isolate('commands') } }).await()
  // A separately scoped Agent need not have permission to read this root
  // service. The native probe declares and uses its own injection instead.
  expect(() => agentContext.commands).toThrow('without inject')
  const handles = new Map()
  const save = async session => {
    const handle = handles.get(session.id)
    const before = (await handle.read()).events.length
    await handle.append(session.snapshotEvents().slice(before))
    await handle.flush()
    return true
  }
  // Real official storage and Session framing exercise the helper's public
  // API chain. Actual Agent/Guard loading remains a separate native gate.
  const adapter = { sessionPersistence: ctx.sessionPersistence, sessions: { flush: save },
    get commands() { return probeContext.commands } }
  const createProbeAgent = async (_ctx, id, _workRoot, resume, passedProfile) => {
    expect(resume).toBe(true)
    expect(passedProfile).toBe(profile)
    const h = await ctx.sessionPersistence.open(id, 'write')
    handles.set(id, h)
    const session = createTestSession(id, (await h.read()).events, h.header, h.inheritedEventCount)
    const binding = domain.readActivationBinding(domain.resolveActivationBindingsRoot(root), domain.sessionBirthIdentity(h.header, h.inheritedEventCount))
    const projection = domain.deriveProjection(session.snapshotEvents(), { activation: binding.mode }, { cwd: root }, true).projection
    if (misreport) projection.enabled = !projection.enabled
    const agent = { session, ctx: agentContext }
    projections.set(agent, projection)
    return { agent, dispose: async () => {
      try { await save(session) } finally { await h.close(); handles.delete(id) }
    } }
  }
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const stages = []
  const timed = async (label, fn) => {
    try { const result = await fn(); stages.push({ label, status: 'passed' }); return result }
    catch (error) { stages.push({ label, status: 'failed' }); throw error }
  }
  try {
    const run = () => runPredecessorActivationFixture({ ctx: adapter, config: { profile, workRoot: root }, domain,
      SessionId, createUserMessage, createProbeAgent, predecessorVersion: version, timed })
    if (misreport) {
      await expect(run()).rejects.toThrow('effective loaded Guard enablement')
      expect(stages).toContainEqual({ label: 'upgrade_verify_live_status', status: 'failed' })
      expect(handles.size).toBe(0)
      return
    }
    expect(await run()).toEqual({ positive: true, negative: true })
    for (const label of ['upgrade_resolve_commands', 'upgrade_live_status', 'upgrade_verify_live_status',
      'upgrade_verify_restored_binding', 'upgrade_flush_predecessor']) {
      expect(stages.filter(stage => stage.label === label && stage.status === 'passed')).toHaveLength(4)
    }
    expect(handles.size).toBe(0)
    for (const row of predecessorActivationFixture(version).rows.filter(row => row.profile === profile)) {
      const binding = domain.activationBindingPath(domain.resolveActivationBindingsRoot(root), row.header.id)
      expect(readFileSync(binding, 'utf8')).toBe(row.binding)
      const reader = await ctx.sessionPersistence.open(SessionId(row.header.id), 'read')
      try { expect((await reader.read()).events.filter(event => event.type === 'user/message')).toHaveLength(2) }
      finally { await reader.close() }
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    for (const h of handles.values()) await h.close()
    await ctx.fiber.dispose()
  }
}, 30_000)
