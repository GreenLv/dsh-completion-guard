#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  injectActiveProfileHostLock,
  inspectProfileHostLockPatch,
  prepareActiveHostTrust,
  prepareTargetHostTrust,
  prepareDesktopHostTrust,
  inspectTargetHostGraph,
  inspectDesktopTargetGraph,
  hasDesktopImporterState,
  evaluateConfiguredHostLock,
  resolveActiveProfileHostLock,
  verifyComposedHostLockDump,
} from '../dist/domain/index.js'

function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`)
  return process.argv[index + 1]
}

function hasFlag(name) {
  return process.argv.includes(name)
}

// Explicit profile selection. `--profile desktop` requires the runtime root
// to be the official app archive (app.asar); the CLI runtime profiles keep
// their explicit managed roots. Omitting the flag keeps the documented
// bundle/name inference — desktop identity never comes from a bundle guess.
function selectedProfile() {
  if (!hasFlag('--profile')) return undefined
  const value = option('--profile')
  if (!['web', 'headless', 'desktop'].includes(value)) {
    throw new Error('profile must be "web", "headless", or "desktop"')
  }
  return value
}

function summary(evaluation) {
  return {
    status: evaluation.status,
    cohort_id: evaluation.cohortId,
    host_lock_digest: evaluation.digest,
    goal_available: evaluation.goalAvailable,
    ...(evaluation.goalQualificationFailure ? { goal_qualification_reason: evaluation.goalQualificationFailure } : {}),
    platform: evaluation.platform,
    profile: evaluation.profileKind,
    // How the cohort's rows were established. Without this in the READBACK, an
    // operator (or a native-acceptance annex built from it) sees "supported"
    // and a digest but cannot tell a natively audited graph from one that was
    // only resolved from the registry. The value is already bound into the
    // digest; this surfaces it so it cannot be read as a native pass.
    audit_provenance: evaluation.auditProvenance,
    // The version policy is a separate fact from the graph audit, so it is
    // read back separately: an operator must be able to tell "this host is too
    // old" from "this graph was never audited", and neither may be reported as
    // the other.
    host_version: evaluation.hostVersion ? {
      version: evaluation.hostVersion.version,
      minimum: evaluation.hostVersion.minimum,
      status: evaluation.hostVersion.status,
      reason_code: evaluation.hostVersion.reasonCode,
    } : { status: 'unrecorded', reason_code: 'host_version_not_recorded' },
    capabilities: Object.fromEntries(Object.entries(evaluation.capabilities)
      .map(([id, result]) => [id, result.status])),
    package_count: evaluation.packages.filter((row) => row.version && row.integrity).length,
  }
}

async function writeOutput(stream, text) {
  await new Promise((resolve, reject) => {
    const onError = error => reject(error)
    stream.once('error', onError)
    try {
      stream.write(text, error => {
        if (error) { reject(error); return } // The error event is consumed by onError.
        stream.removeListener('error', onError)
        resolve()
      })
    } catch (error) { stream.removeListener('error', onError); reject(error) }
  })
}

async function main() {
try {
  const command = process.argv[2]
  if (!['inspect-patch', 'inspect', 'inspect-graph', 'inject', 'verify-dump', 'dump-desktop'].includes(command)) {
    throw new Error('usage: dsh-completion-guard-host-lock <inspect|inject|verify-dump|dump-desktop> --runtime-root PATH --profile-root PATH [--profile web|headless|desktop] [--dump-config FILE]')
  }
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const packageManifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  if (command === 'inspect-patch') {
    const result = inspectProfileHostLockPatch(option('--profile-root'))
    await writeOutput(process.stdout, `${JSON.stringify({ status: 'supported', inspection_scope: 'profile_patch_boundary', managed: result.managed, unmanaged_entries: result.unmanagedEntries })}\n`)
    return
  }
  const profile = selectedProfile()
  if (profile === 'desktop' && (command === 'inspect-graph'
    || (command === 'inspect' && !hasDesktopImporterState(option('--profile-root'))))) {
    const runtimeRoot = option('--runtime-root')
    const profileRoot = option('--profile-root')
    const trust = hasFlag('--rebind-registry') ? await prepareDesktopHostTrust(runtimeRoot, profileRoot) : undefined
    const target = inspectDesktopTargetGraph(runtimeRoot, profileRoot, trust)
    const evaluation = evaluateConfiguredHostLock(target.packages, {
      platform: process.platform === 'win32' ? 'windows' : 'posix',
      profileKind: 'desktop',
    }, trust ? JSON.stringify(trust) : undefined, profileRoot)
    await writeOutput(process.stdout, `${JSON.stringify({
      ...summary(evaluation),
      inspection_scope: 'pre_install_target',
      profile_graph: target.profileGraph,
      desktop_runtime: {
        asar_realpath: target.runtime.asarRealpath,
        manifest_sha256: target.runtime.manifestSha256,
        header_sha256: target.runtime.headerSha256,
        metadata_sha256: target.runtime.metadataSha256,
        host_version: target.runtime.hostVersion,
        desktop_version: target.runtime.metadata.desktopVersion,
        payload_file_count: target.runtime.metadata.fileTableEntries,
      },
      packages: target.packages,
    })}\n`)
    process.exitCode = evaluation.status === 'supported' ? 0 : 1
    return
  }
  if (command === 'inspect-graph') {
    const trust = hasFlag('--rebind-registry')
      ? await prepareTargetHostTrust(option('--runtime-root'), option('--profile-root')) : undefined
    const target = inspectTargetHostGraph(option('--runtime-root'), option('--profile-root'), trust)
    const rows = target.packages
    const evaluation = evaluateConfiguredHostLock(rows, {
      platform: process.platform === 'win32' ? 'windows' : 'posix',
      ...(target.profileGraph.state === 'dependency_free_headless' ? { profileKind: 'headless' } : {}),
    }, trust ? JSON.stringify(trust) : undefined, option('--profile-root'))
    await writeOutput(process.stdout, `${JSON.stringify({ ...summary(evaluation), inspection_scope: 'pre_install_target', profile_graph: target.profileGraph, packages: rows })}\n`)
    process.exitCode = evaluation.status === 'supported' ? 0 : 1
    return
  }
  // Explicit registry rebind. Existing baseline inspection stays offline.
  const trust = hasFlag('--rebind-registry')
    ? await (profile === 'desktop' ? prepareDesktopHostTrust : prepareActiveHostTrust)(option('--runtime-root'), option('--profile-root')) : undefined
  const active = resolveActiveProfileHostLock(
    option('--runtime-root'),
    option('--profile-root'),
    packageManifest.version,
    trust,
    command !== 'inject',
  )
  if (profile !== undefined && active.profileKind !== profile) {
    throw new Error(`profile mismatch: requested ${profile}, resolved ${active.profileKind}`)
  }
  if (command === 'dump-desktop') {
    if (active.profileKind !== 'desktop' || active.evaluation.status !== 'supported') {
      throw new Error('dump-desktop requires a supported installed Desktop profile')
    }
    const archive = active.runtimeRoot, profileRoot = active.profileRoot
    const executable = process.platform === 'darwin'
      ? join(dirname(dirname(archive)), 'MacOS', 'DeepSeek Harness')
      : join(dirname(dirname(archive)), 'DeepSeek Harness.exe')
    const script = `
      import { createRequire } from 'node:module';
      import { join } from 'node:path';
      import { existsSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const [archive, profileRoot] = process.argv.slice(1);
      const require = createRequire(join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
      const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
      const { prepareProfile, PROFILE_ROOT_FILENAME, homePatchPath } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh/profile-boot')).href);
      const loaded = prepareProfile('desktop');
      if (loaded.dir !== profileRoot) throw Error('Desktop dump profile identity differs');
      const layers = loaded.layers.map(layer => ({label: layer.packageName, patches: layer.patches}));
      if (existsSync(loaded.patchPath)) layers.push({label: loaded.patchPath, patches: loaded.patches});
      const home = homePatchPath(), patches = boot.loadOptionalPatches('dsh', home);
      if (patches !== undefined) layers.push({label: home, patches});
      process.stdout.write(boot.renderConfigDump('dsh', join(profileRoot, PROFILE_ROOT_FILENAME), layers));
    `
    const output = execFileSync(executable, ['--expose-internals', '--input-type=module', '-e', script, archive, profileRoot], {
      encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: dirname(dirname(profileRoot)) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await writeOutput(process.stdout, output)
    return
  }
  if (command === 'inject') injectActiveProfileHostLock(active)
  if (command === 'verify-dump') {
    verifyComposedHostLockDump(readFileSync(option('--dump-config') === '-' ? 0 : option('--dump-config'), 'utf8'), active.evaluation, active)
  }
  await writeOutput(process.stdout, `${JSON.stringify({ ...summary(active.evaluation),
    ...(command === 'inspect' ? { inspection_scope: 'active_profile' } : {}),
    ...(command === 'verify-dump' ? { verification_scope: 'guard_host_lock_fields', configuration_syntax: 'not_checked' } : {}),
  })}\n`)
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'host_lock_command_failed'
  // Only show bounded registry package/member identifiers, never arbitrary
  // thrown text, absolute paths, controls or credentials from a transport.
  const raw = error && typeof error === 'object' && typeof error.detail === 'string' ? error.detail : ''
  const match = /^package ((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9A-Za-z.+-]{1,80})(?::|$)/u.exec(raw)
  const member = /^package [^:]+: member '([^']{1,180})' /u.exec(raw)?.[1]
  const safeMember = member && /^[A-Za-z0-9_@./+-]+$/u.test(member) && !member.startsWith('/') && !member.split('/').includes('..') ? member : undefined
  const phase = /^package [^:]+: (metadata|archive) request failed$/u.exec(raw)?.[1]
  const detail = match ? { package: match[1], ...(safeMember ? { member: safeMember } : {}), ...(phase ? { phase } : {}) } : undefined
  const recovery = code === 'host_lock_version_below_minimum' ? 'upgrade_host'
    : code === 'host_trust_registry_unavailable' || code === 'host_contract_probe_timeout' ? 'check_registry_connection'
      : !hasFlag('--rebind-registry') && ['host_lock_version_mismatch', 'desktop_runtime_unqualified',
        'host_trust_contract_receipt_missing', 'host_trust_contract_binding_mismatch'].includes(code)
        ? 'inspect_with_rebind_registry' : undefined
  process.exitCode = 1
  try { await writeOutput(process.stderr, `${JSON.stringify({ status: 'unavailable', reason_code: code, ...(detail ? { detail } : {}), ...(recovery ? { next_action: recovery } : {}) })}\n`) } catch { /* A closed diagnostic pipe still fails. */ }
}

}
await main()
