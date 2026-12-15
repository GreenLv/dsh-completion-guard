/** Minimal inert probe loaded by the startup drill only.
 * It creates one synthetic session through the real createProbeAgent path
 * without a model request, awaits idle, disposes the handle and writes a receipt.
 * Headless exits through appExit; Desktop stays alive for the host runner's
 * authenticated ready handshake and graceful shutdown. */
import { renameSync, writeFileSync } from 'node:fs'
import { createProbeAgent } from './native_host_probe.mjs'

export const name = 'completion-guard-native-startup-probe'
export const inject = ['agents', 'sessions', 'appReady']

const NONCE = /^[0-9a-f]{24}$/
const DIGEST = /^[0-9a-f]{64}$/

export function apply(ctx, config) {
  ctx.effect(() => ctx.appReady.onReady(async () => {
    if (!config || !DIGEST.test(config.driverSha256 ?? '')
        || !['headless', 'desktop'].includes(config.mode) || config.mode !== config.profile
        || !NONCE.test(config.nonce ?? '') || typeof config.workRoot !== 'string'
        || typeof config.output !== 'string') throw new Error('invalid startup probe configuration')

    let handle
    let error = null
    try {
      // The shared helper waits for the actual agent to become idle.
      handle = await createProbeAgent(ctx, `guard-native-startup-${config.nonce}`, config.workRoot, false, config.profile)
    } catch {
      error = 'STARTUP_PROBE_FAILED'
    }
    try {
      if (handle) await handle.dispose()
    } catch {
      error = 'STARTUP_CLEANUP_FAILED'
    }
    const result = {
      schema: 'dsh-native-startup-probe/v1', nonce: config.nonce, pid: process.pid,
      mode: config.mode, profile: config.profile, driver_sha256: config.driverSha256,
      status: error ? 'failed' : 'passed', error_code: error, real_model_request: false,
      cleanup: error === 'STARTUP_CLEANUP_FAILED' ? 'failed' : 'passed',
    }
    const target = `${config.output}.${process.pid}.json`
    writeFileSync(`${target}.tmp`, JSON.stringify(result), { flag: 'wx', mode: 0o600 })
    renameSync(`${target}.tmp`, target)
    if (config.mode === 'headless') ctx.get('appExit')(error ? 1 : 0)
  }), 'native startup probe readiness')
}
