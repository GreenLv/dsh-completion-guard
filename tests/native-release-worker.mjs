// Task-owned subprocess: the parent provides an isolated fixture and owns cleanup.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runNativeReleaseFixture } from '../scripts/native_release_fixture_v070.mjs'

const [root, repository] = process.argv.slice(2)
const started = performance.now()
const phase = name => process.stdout.write(`${name} ${Math.round(performance.now() - started)}ms\n`)
phase('worker_start')
try {
  // The release fixture exercises current admission with an injected lock.
  // Historical byte audits remain independently pinned and cannot admit this fixture.
  const { cohorts } = JSON.parse(readFileSync(join(repository, 'manifests', 'supported-host.v1.json'), 'utf8'))
  if (cohorts.length !== 1) throw new Error('release fixture requires one current host cohort')
  const hostPackages = cohorts[0].packages
  const result = await runNativeReleaseFixture({ runtimeRoot: join(root, 'runtime'), profileRoot: join(root, 'profile'),
    workRoot: join(root, 'work'), nonce: 'owning-release', profile: 'web', hostPackages, onPhase: phase })
  phase('execute_complete')
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`fixture_worker_failed ${error?.stack ?? error}\n`)
  process.exitCode = 1
}
