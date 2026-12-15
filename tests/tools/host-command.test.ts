import { it, expect, describe, vi } from 'vitest'
import * as deriveModule from '../../src/domain/derive.js'
import { Context } from '@deepseek-ai/cordis'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createContextGuardCommand } from '../../src/commands/context-guard.js'
import { createProjection, type GuardProjection } from '../../src/domain/types.js'
import { deriveProjection } from '../../src/domain/derive.js'

/**
 * The slash command through the REAL host command registry.
 *
 * Guard's enablement has exactly one durable source: the `command/run` event the
 * host logs when a human submits `/context-guard on|off|clear`. Nothing had ever
 * driven that path — tests built the definition and called its handler directly —
 * so the plugin's central mechanism was verified only against a hand-written
 * event, never against the event the host actually writes.
 *
 * Running it for real surfaced one contract detail worth pinning: the host's
 * `args` is the verbatim text after the command name INCLUDING the separator
 * whitespace, so `/context-guard on` logs `args: " on"`. Guard trims before
 * splitting, so it works; a future change to either side that drops the trim,
 * or that assumes no leading space, now fails here.
 */

function harness() {
  const ctx = new Context()
  const commands = new CommandRuntime(ctx)
  const session = createTestSession(SessionId('host-command'), undefined, {
    version: SESSION_FORMAT_VERSION, isSeeded: false, id: SessionId('host-command'), createdAt: 1, cwd: '/work',
  })
  const projection: GuardProjection = createProjection()
  const agent = { session }
  commands.register(createContextGuardCommand(() => projection, () => {}, () => {}))
  const run = (line: string) => commands.execute(agent as never, line, [], new AbortController().signal)
  const derive = () => deriveProjection(
    session.snapshotEvents() as never, { activation: 'opt-in' }, { cwd: '/work' }, true,
  ).projection
  const userText = (text: string) => session.append(
    'user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' },
  )
  return { commands, session, agent, projection, run, derive, userText }
}

describe('slash command through the real DSH command registry', () => {
  it('accepts the definition and returns a well-formed CommandResult', async () => {
    const { commands, agent } = harness()
    expect(commands.find(agent as never, 'context-guard')).toBeDefined()
    expect(commands.list(agent as never).map((descriptor) => descriptor.name)).toContain('context-guard')
    for (const line of ['/context-guard status', '/context-guard diagnose', '/context-guard on', '/context-guard off']) {
      const settled = await harness().run(line)
      expect(settled?.result.kind, line).toBe('success')
      expect(typeof settled?.result.text, line).toBe('string')
    }
    const unknown = await harness().run('/context-guard nonsense')
    expect(unknown?.result).toMatchObject({ kind: 'error' })
  })

  it('does not resolve an unknown command line at all', async () => {
    const { run } = harness()
    expect(await run('/not-a-guard-command on')).toBeUndefined()
  })

  it('logs the paired lifecycle events Guard derives from', async () => {
    const { session, run } = harness()
    const settled = await run('/context-guard on')
    const events = session.snapshotEvents() as unknown as Array<{ type: string; data: Record<string, unknown> }>
    const lifecycle = events.filter((event) => event.type === 'command/run' || event.type === 'command/done')
    expect(lifecycle.map((event) => event.type)).toEqual(['command/run', 'command/done'])
    const [started, done] = lifecycle
    // The exact fields Guard reads. `args` carries the separator whitespace.
    expect(started.data).toMatchObject({ name: 'context-guard', source: { kind: 'user' } })
    expect(started.data.args).toBe(' on')
    expect(done.data).toMatchObject({ kind: 'success' })
    // Both halves share the pairing id the registry mints.
    expect(done.data.commandId).toBe(started.data.commandId)
    expect(settled?.commandId).toBe(started.data.commandId)
  })

  it('drives real enablement through the host event, not through the handler', async () => {
    const { run, derive } = harness()
    expect(derive().enabled).toBe(false)
    await run('/context-guard on')
    expect(derive()).toMatchObject({ enabled: true, epoch: 1 })
    await run('/context-guard off')
    expect(derive().enabled).toBe(false)
    // `on` again advances the epoch, so a re-enable is a distinct protected epoch.
    await run('/context-guard on')
    expect(derive()).toMatchObject({ enabled: true, epoch: 2 })
  })

  it('applies the host-logged clear to the re-derived contract', async () => {
    const { run, derive, userText } = harness()
    await run('/context-guard on')
    userText('修改 guard-demo.txt。不要 push。')
    const before = derive()
    const requirement = [...before.items.values()].find((item) => item.kind === 'requirement')!
    const prohibition = [...before.items.values()].find((item) => item.kind === 'prohibition')!
    expect(requirement.status).toBe('pending')

    await run('/context-guard clear')
    const after = derive()
    expect(after.items.get(requirement.id)!.status).toBe('superseded')
    expect(after.items.get(requirement.id)!.supersededBy).toMatch(/^CLEAR:\d+$/)
    expect(after.items.get(prohibition.id)!.status).toBe('pending')
    expect(after.contractRevision).toBeGreaterThan(before.contractRevision)
  })

  it('ignores a same-named command from a foreign source in the same log', async () => {
    // Enablement must come from a USER command, not merely from any event that
    // names the command. Appending a plugin-sourced command/run must not flip it.
    const { session, derive } = harness()
    session.append('command/run', {
      commandId: 'cmd-plugin', name: 'context-guard', args: 'on', source: { kind: 'plugin', plugin: 'other' },
    } as never)
    expect(derive().enabled).toBe(false)
  })
})

import { registeredGuard } from '../helpers/registered-guard.js'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'


import { createTestSession } from '../helpers/session-factory.js'

describe('registered commands observe their own durable command/run', () => {
  const contract = {
    contractId: 'test-adoption', operations: ['npm_publish'], candidate: {
      fullSha40: 'a'.repeat(40), ref: 'refs/heads/main', repository: 'https://github.com/GreenLv/dsh-completion-guard.git',
      packageId: 'dsh-completion-guard', version: '0.6.0', artifactSha256: 'c'.repeat(64),
      artifactSri: 'sha512-' + Buffer.alloc(64, 7).toString('base64'), registry: 'https://registry.npmjs.org/',
    }, readinessRefs: ['C1'], closureCertRef: 'C1', expiresAtEpochMs: 4000000000000,
  }
  const adopt = 'release adopt ' + JSON.stringify(contract)
  it('adopts, inspects, rejects an ID conflict, revokes and inspects without intervening tool calls', async () => {
    const h = await registeredGuard()
    const run = async (input: string) => {
      const result = await h.cmd(input)
      expect(result.kind, result.text).toBe('success')
      return JSON.parse(result.text!)
    }
    expect(await run(adopt)).toMatchObject({ status: 'adopted' })
    const status = await run('release status')
    expect(status.adopted_contracts).toMatchObject([{ contract_id: 'test-adoption', adopted_at_seq: 1 }])
    expect((await run(adopt)).candidate).toEqual(contract.candidate)
    expect((await h.cmd(adopt.replace('0.6.0', '0.6.1'))).kind).toBe('error')
    expect((await run('release revoke test-adoption')).status).toBe('revoked')
    const result = await run('release status')
    expect(result.adopted_contracts[0]).toMatchObject({ revoked_at_seq: 9, in_flight: [], candidate: contract.candidate })
    expect((await h.cmd(adopt)).kind).toBe('error')
    expect(h.flush).toHaveBeenCalledTimes(7)
    const events = h.session.snapshotEvents()
    expect(events.filter(e => e.type === 'tool/call')).toHaveLength(0)
  })

  it('observes final delivery, fresh pending counts, and the exact clear delta', async () => {
    const h = await registeredGuard()
    h.start(); h.say('解释一下 TCP 的作用。'); h.answer(); await h.stop(); h.end()
    for (const name of ['status', 'diagnose']) expect(JSON.parse((await h.cmd(name)).text!).pending).toBe(0)
    h.start(2); h.say('Modify /work/a.txt.'); h.say('Modify /work/b.txt.')
    expect((await h.cmd('clear')).text).toContain('2 requirement/acceptance')
    expect((await h.cmd('clear')).text).toContain('0 requirement/acceptance')
    await h.cmd('off')
    expect(JSON.parse((await h.cmd('status')).text!).enabled).toBe(false)
    await h.cmd('on')
    expect(JSON.parse((await h.cmd('status')).text!).enabled).toBe(true)
    expect((await h.cmd('migration')).kind).toBe('success')
  })

  it.each(['status', 'diagnose', 'migration', 'on', 'off', 'clear', 'release status', adopt])('does not confirm %s on a failed flush', async input => {
    const h = await registeredGuard()
    h.flush.mockResolvedValueOnce(false)
    expect((await h.cmd(input)).kind).toBe('error')
  })
  it('reuses only immutable query suffixes and never lets display reads hide an edit or clear', async () => {
    const h = await registeredGuard()
    h.start()
    h.say('Modify /work/a.txt.')
    const fold = vi.spyOn(deriveModule, 'deriveProjection')
    try {
      const status = async (name: string) => {
        const seq = h.session.seq
        const reply = await h.cmd(name)
        expect(reply.kind).toBe('success')
        const view = JSON.parse(reply.text!)
        expect(view.last_source_seq).toBe(seq)
        return { ...view, last_source_seq: undefined }
      }
      const expected = await status('status')
      expect(expected.pending).toBe(1)
      expect(fold).toHaveBeenCalledTimes(1)
      for (const name of ['diagnose', '', ' status ', 'status']) expect(await status(name)).toEqual(expected)
      expect(fold).toHaveBeenCalledTimes(1)
      h.say('Modify /work/b.txt.')
      expect((await status('diagnose')).pending).toBe(2)
      expect(fold).toHaveBeenCalledTimes(2)
      expect((await h.cmd('clear')).text).toContain('2 requirement/acceptance')
      expect(fold).toHaveBeenCalledTimes(3)
      expect((await status('status')).pending).toBe(0)
      expect(fold).toHaveBeenCalledTimes(4)
    } finally { fold.mockRestore() }
  })

  it('reads the private ledger again even when only status queries have been appended', async () => {
    const h = await registeredGuard()
    h.start()
    h.say('Modify /work/a.txt.')
    expect((await h.cmd('status')).kind).toBe('success')
    const files = readdirSync(join(h.path, 'ledger'), { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) writeFileSync(join(file.parentPath, file.name), 'damaged')
    const result = await h.cmd('diagnose')
    expect(JSON.parse(result.text!).release.state_damaged).toBe(true)
    expect((await h.cmd('release status')).kind).toBe('error')
  })

  it('never promotes an append during the flush to a confirmed view', async () => {
    const h = await registeredGuard()
    h.flush.mockImplementationOnce(async () => { h.say('Modify /work/a.txt.'); return true })
    expect((await h.cmd('status')).kind).toBe('error')
    expect(JSON.parse((await h.cmd('status')).text!).pending).toBe(1)
  })
  it('does not acknowledge a damaged ledger as a clean release state', async () => {
    const h = await registeredGuard()
    expect((await h.cmd(adopt)).kind).toBe('success')
    const dir = join(h.path, 'ledger')
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(file => file.isFile())
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) writeFileSync(join(file.parentPath, file.name), 'damaged')
    expect((await h.cmd('release status')).kind).toBe('error')
    expect((await h.cmd(adopt)).kind).toBe('error')
  })
})
