/** Exact predecessor binding bytes in a nonempty official persistence lifecycle. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'

export function predecessorActivationFixture(version = '0.13.0') {
  assert.ok(['0.13.0', '0.13.1', '0.13.2', '0.13.3', '0.13.4', '0.14.0', '0.15.0'].includes(version))
  const fixture = JSON.parse(readFileSync(new URL(`../tests/fixtures/upgrade/legacy-${version}-activation.json`, import.meta.url), 'utf8'))
  assert.equal(fixture.schema, 'dsh-predecessor-activation-fixture/v1')
  assert.equal(fixture.predecessorVersion, version)
  const sources = { '0.15.0': '2d8c0eaf45d55d2c623aeae1549c9234316f0892', '0.13.0': '650a952a7d44d4be2b9019dadc2f11e5104ff06e', '0.13.1': '38ea950380fffda88d9b48d5cdedd2c6ba6f0c61', '0.13.2': '9935379fd92b72ffe88845c1fcb9a831f4d303c2', '0.13.3': '3ec9ad3a0929cc1d62c04472bb8363d53077f826', '0.13.4': 'e5825355bf5dcd235f162f6ab5596543a9f49900', '0.14.0': '831582ba2fe25995db6595a9e781e42d5013c375' }
  assert.equal(fixture.sourceCommit, sources[version])
  if (version === '0.13.1') assert.equal(fixture.predecessorTgzSha256, 'db1471029c06e535bf2da0e431ecd484f29c1e2e3509d134696bec8334b11075')
  if (version === '0.13.2') assert.equal(fixture.predecessorTgzSha256, 'b908296b444d6a242baccc81daf6a920caa04b968cf56bf79a4e8e8c4a13b2c5')
  if (version === '0.13.3') assert.equal(fixture.predecessorTgzSha256, '5b66a85c9368f34081dd0d1b793607628da492d999efa0b2ee2be5f4ba3de7bc')
  if (version === '0.13.4') assert.equal(fixture.predecessorTgzSha256, 'fe6c61f7cf2eb3c8d0f86f34902755e3d31b9537c093b69d4cd40eef2f4adeed')
  if (version === '0.14.0') assert.equal(fixture.predecessorTgzSha256, 'b199dd8f70a5ff38078bdd5cad6b0e03422a14076ab5be0f57e7d7f66bfd9ff6')
  if (version === '0.15.0') assert.equal(fixture.predecessorTgzSha256, '2a6978fdb529d38927aa7dd12ca69459d3abc30f2ac69a181248e5b907d272d2')
  assert.equal(fixture.rows.length, 6)
  for (const row of fixture.rows) {
    assert.equal(createHash('sha256').update(row.binding).digest('hex'), row.bindingSha256)
    assert.equal(JSON.parse(row.binding).identity.id, row.header.id)
    assert.equal(JSON.parse(row.binding).initialMode, row.mode)
    for (const compression of ['none', 'zstd']) {
      const log = row.logs[compression]
      const bytes = Buffer.from(log.bytes, 'base64')
      assert.equal(bytes.toString('base64'), log.bytes)
      assert.equal(createHash('sha256').update(bytes).digest('hex'), log.sha256)
    }
  }
  return fixture
}

export async function runPredecessorActivationFixture({ ctx, config, domain, SessionId, createUserMessage, createProbeAgent,
  predecessorVersion = '0.13.0', timed = (_label, fn) => fn() }) {
  const rows = predecessorActivationFixture(predecessorVersion).rows.filter(row => row.profile === config.profile)
  assert.equal(rows.length, 2, 'explicit native profile required')
  const modeRoot = domain.resolveActivationBindingsRoot(process.env.DSH_HOME)
  mkdirSync(modeRoot, { recursive: true, mode: 0o700 })
  for (const row of rows) {
    const id = SessionId(row.header.id)
    assert.equal(await ctx.sessionPersistence.stat(id), undefined, 'predecessor fixture must be unused')
    const stored = await timed('upgrade_create', () => ctx.sessionPersistence.create({ ...row.header, id }))
    let prefix
    try {
      await stored.flush()
    } finally { await stored.close() }
    // Seed only this newly created, closed, task-owned fixture with the exact
    // physical bytes emitted by the predecessor backend. No user log changes.
    const location = (await ctx.sessionPersistence.stat(id)).location
    assert.equal(location.kind, 'jsonl')
    const inside = relative(realpathSync(process.env.DSH_HOME), realpathSync(dirname(location.path)))
    assert.ok(inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
    assert.ok(lstatSync(location.path).isFile() && !lstatSync(location.path).isSymbolicLink())
    assert.match(location.path, /\.jsonl(?:\.zstd)?$/)
    const physical = Buffer.from(row.logs[location.path.endsWith('.zstd') ? 'zstd' : 'none'].bytes, 'base64')
    writeFileSync(location.path, physical)
    assert.deepEqual(readFileSync(location.path), physical)
    const original = await ctx.sessionPersistence.open(id, 'read')
    try {
      prefix = (await original.read()).events
      assert.equal(prefix.filter(event => event.type === 'user/message').length, 2)
    } finally { await original.close() }
    const identity = domain.sessionBirthIdentity(row.header, 0)
    const path = domain.activationBindingPath(modeRoot, identity.id)
    writeFileSync(path, row.binding, { flag: 'wx', mode: 0o600 })
    for (let i = 0; i < 2; i++) {
      const handle = await timed('open_predecessor_upgrade', () => createProbeAgent(ctx, id, config.workRoot, true, config.profile))
      try {
        const session = handle.agent.session
        // The probe declares the root command service. The Agent's scoped
        // context may not expose it, even though execution is Agent-routed.
        const commands = await timed('upgrade_resolve_commands', () => {
          const service = ctx.commands
          assert.equal(typeof service?.execute, 'function', 'loaded Agent command runtime required')
          return service
        })
        const settled = await timed('upgrade_live_status', () => commands.execute(handle.agent,
          '/context-guard status', [], AbortSignal.timeout(30_000)))
        await timed('upgrade_verify_live_status', () => {
          assert.equal(settled?.result?.kind, 'success', 'loaded Guard status required')
          const live = JSON.parse(settled.result.text)
          assert.equal(live.enabled, row.mode === 'always', 'effective loaded Guard enablement follows predecessor mode')
          assert.equal(live.lifecycle, row.mode === 'always' ? 'active' : 'disabled')
        })
        await timed('upgrade_verify_restored_binding', () => {
          assert.deepEqual(session.snapshotEvents().slice(0, prefix.length), prefix)
          assert.deepEqual(domain.sessionBirthIdentity(session.header, session.inheritedEventCount), identity)
          assert.equal(domain.readActivationBinding(modeRoot, identity).mode, row.mode)
          assert.equal(domain.resolveSessionActivation(modeRoot, identity,
            { activation: row.mode === 'always' ? 'opt-in' : 'always', activationSource: 'default' }, 'resume', true).mode, row.mode)
          assert.equal(domain.resolveSessionActivation(modeRoot, identity,
            { activation: row.mode === 'always' ? 'opt-in' : 'always', activationSource: 'explicit' }, 'resume', true).reasonCode, 'activation_mode_conflict')
          assert.equal(readFileSync(path, 'utf8'), row.binding, 'no re-adopt or byte rewrite')
        })
        await timed('upgrade_flush_predecessor', async () => {
          assert.equal(await ctx.sessions.flush(session), true)
          assert.deepEqual(readFileSync(location.path).subarray(0, physical.length), physical, 'old physical log prefix is immutable')
        })
      } finally { await timed('dispose_predecessor_upgrade', () => handle.dispose()) }
    }
    // This pending file is an injected negative-control input, never a real
    // incomplete publication. Removing only our injected input after observing
    // refusal is fixture cleanup; it does not claim publication recovery.
    writeFileSync(`${path}.pending`, row.binding, { flag: 'wx', mode: 0o600 })
    assert.equal(domain.readActivationBinding(modeRoot, identity).reasonCode, 'activation_publication_incomplete')
    unlinkSync(`${path}.pending`)
    const missing = { ...identity, id: identity.id + '-never-bound' }
    assert.equal(domain.resolveSessionActivation(modeRoot, missing, { activation: 'always' }, 'resume', true).reasonCode, 'activation_mode_unknown')
    const damaged = { ...identity, id: identity.id + '-damaged' }
    const damagedPath = domain.activationBindingPath(modeRoot, damaged.id)
    const damagedBytes = JSON.stringify({ ...JSON.parse(row.binding), identity: damaged })
    writeFileSync(damagedPath, damagedBytes, { flag: 'wx', mode: 0o600 })
    assert.equal(domain.readActivationBinding(modeRoot, damaged).reasonCode, 'activation_binding_digest_invalid')
    assert.equal(domain.writeActivationBinding(modeRoot, damaged, row.mode, 'fresh_creation', '1'.repeat(64)).reasonCode, 'activation_binding_digest_invalid')
    assert.equal(readFileSync(damagedPath, 'utf8'), damagedBytes)
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try { assert.deepEqual((await reader.read()).events.slice(0, prefix.length), prefix) }
    finally { await reader.close() }
    assert.equal(readFileSync(path, 'utf8'), row.binding)
  }
  return { positive: true, negative: true }
}
