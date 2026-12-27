import { expect, it } from 'vitest'
import { runHostContractProbe, type ProbeArchive } from '../src/domain/host-contract-probe.js'
import type { HostProbeGraph } from '../src/domain/host-probe-graph.js'

function archive(name: string, version: string, source: string, esm = false): ProbeArchive & { version: string; integrity: string } {
  const entry = esm ? 'index.mjs' : 'index.cjs'
  return { name, version, integrity: name + '@' + version, files: {
    'package.json': Buffer.from(JSON.stringify({ name, version, exports: './' + entry })),
    [entry]: Buffer.from(source),
  } }
}

it('loads different dependencies for two instances of the same published package without sharing their module cache', () => {
  const first = archive('probe-root-first', '1.0.0', "if (require('probe-middle') !== 1) throw Error('wrong peer'); exports.apply = () => {}")
  const second = archive('probe-root-second', '1.0.0', "import middle from 'probe-middle'; if (middle !== 2) throw Error('wrong peer'); export function apply() {}", true)
  const middle = archive('probe-middle', '1.0.0', "module.exports = require('probe-peer')")
  const version1 = archive('probe-peer', '1.0.0', 'module.exports = 1')
  const version2 = archive('probe-peer', '2.0.0', 'module.exports = 2')
  const archives = [first, second, middle, version1, version2]
  const nodes = [[first, 'first'], [second, 'second'], [middle, 'middle-first'], [middle, 'middle-second'],
    [version1, 'peer-first'], [version2, 'peer-second']].map(([row, id]) => {
    const { name, version, integrity } = row as typeof first
    return { id: id as string, name, version, integrity }
  })
  const roots = { [first.name]: 'first', [second.name]: 'second' }
  const graph: HostProbeGraph = { roots, nodes, edges: [
    { from: 'first', dependency: middle.name, to: 'middle-first' },
    { from: 'second', dependency: middle.name, to: 'middle-second' },
    { from: 'middle-first', dependency: version1.name, to: 'peer-first' },
    { from: 'middle-second', dependency: version2.name, to: 'peer-second' },
  ] }
  const result = runHostContractProbe(archives, Object.keys(roots), graph)
  expect(result.failures).toEqual([])
  expect(result.checks).toContain('lane:import:probe-root-first.api')
  expect(result.checks).toContain('lane:import:probe-root-second.api')
  const requireModule = Boolean(process.features.require_module)
  if (requireModule) expect(result.checks).toContain('lane:require:probe-root-second.api')
  else expect(result.checks).toContain('lane:resolve:loading.require.behavior_unavailable')

  const missingRow = { ...graph, edges: graph.edges.slice(0, 3) }
  expect(runHostContractProbe(archives, Object.keys(roots), missingRow).failures)
    .toContain('host_contract_api_incompatible:probe-root-second')
})

it('does not resolve an undeclared peer from the driver-only root namespace', () => {
  const parent = archive('probe-parent', '1.0.0', "require('probe-peer'); exports.apply = () => {}")
  const peer = archive('probe-peer', '1.0.0', 'exports.apply = () => {}')
  const graph: HostProbeGraph = { roots: { [parent.name]: 'parent', [peer.name]: 'peer' },
    nodes: [
      { id: 'parent', name: parent.name, version: parent.version, integrity: parent.integrity },
      { id: 'peer', name: peer.name, version: peer.version, integrity: peer.integrity },
    ], edges: [] }
  expect(runHostContractProbe([parent, peer], [parent.name], graph).failures)
    .toContain('host_contract_api_incompatible:probe-parent')
})

it('loads the fixture scope through the selected agent edge when another scope instance is reachable', () => {
  const launcher = archive('probe-launcher', '1.0.0', 'exports.apply = () => {}')
  const agent = archive('@deepseek-ai/dsh-agent', '1.0.0', `
    const ownScope = require('@deepseek-ai/dsh-scope')
    class AgentRegistry {
      constructor(ctx) { this.ctx = ctx }
      create() {}
      resume() {}
      createFromData() {}
      setFactory() {}
      get(id) { return this.agent?.id === id ? this.agent : undefined }
      list() { return this.agent ? [this.agent] : [] }
      enter(agent) {
        if (agent.ctx.marker !== ownScope.marker) throw Error('wrong fixture scope')
        this.agent = agent
        return () => { this.agent = undefined }
      }
      async announce() { await this.ctx.created() }
    }
    exports.AgentRegistry = AgentRegistry
  `)
  const scope = archive('@deepseek-ai/dsh-scope', '1.0.0', `
    const marker = {}
    exports.marker = marker
    exports.createScope = () => ({ ctx: { marker } })
  `)
  const otherScope = archive(scope.name, '2.0.0', 'exports.createScope = () => ({ ctx: {} })')
  const cordis = archive('@deepseek-ai/cordis', '1.0.0', 'exports.Context = class { on(_event, cb) { this.created = cb } }')
  const session = archive('@deepseek-ai/dsh-session', '1.0.0', 'exports.SessionId = value => value')
  const archives = [launcher, agent, scope, otherScope, cordis, session]
  const ids = ['launcher', 'agent', 'scope', 'other', 'cordis', 'session']
  const nodes = archives.map(({ name, version, integrity }, index) => ({ id: ids[index], name, version, integrity }))
  const graph: HostProbeGraph = {
    roots: { [launcher.name]: 'launcher', [cordis.name]: 'cordis', [session.name]: 'session' },
    nodes,
    edges: [
      { from: 'launcher', dependency: agent.name, to: 'agent' },
      { from: 'launcher', dependency: scope.name, to: 'other' },
      { from: 'agent', dependency: scope.name, to: 'scope' },
    ],
  }
  for (const roots of [graph.roots, { ...graph.roots, [agent.name]: 'agent' }]) {
    const result = runHostContractProbe(archives, [agent.name], { ...graph, roots })
    expect(result.failures).toEqual([])
    expect(result.checks).toContain('lane:import:agent.awaited_created')
    expect(result.checks).toContain('lane:import:agent.disposal')
  }
  const missing = { ...graph, edges: graph.edges.filter(edge => edge.from !== 'agent') }
  expect(() => runHostContractProbe(archives, [agent.name], missing)).toThrow('host_contract_probe_graph_invalid')
  expect(runHostContractProbe(archives, [launcher.name], missing).failures).toEqual([])
})
