import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error acceptance driver is intentionally untyped JavaScript
import { capabilitiesPayload, createDesktopHostProtocol, desktopReadyPort, observeDesktopMarket } from '../scripts/native_desktop_tools.mjs'

afterEach(() => { vi.unstubAllGlobals() })

const PID = 4242
const READY_URL = 'http://127.0.0.1:18081/'

function protocolHarness({ ports = () => [18081], autoSend = true, sendFailure }: {
  ports?: (pid: number) => number[]
  autoSend?: boolean
  sendFailure?: Error
} = {}) {
  const sent: Array<{ type: string; secret?: string }> = []
  const callbacks: Array<(error?: Error | null) => void> = []
  let fatal = 0, shutdown = 0
  const ready: number[] = []
  const child = {
    pid: PID,
    send(message: { type: string; secret?: string }, callback: (error?: Error | null) => void) {
      sent.push(message)
      if (!autoSend) { callbacks.push(callback); return }
      callback(sendFailure)
    },
  }
  const protocol = createDesktopHostProtocol({
    child,
    ports,
    onFatal: () => { fatal++ },
    onReady: (port: number) => { ready.push(port) },
    onShutdownComplete: () => { shutdown++ },
  })
  return { protocol, sent, callbacks, ready, fatal: () => fatal, shutdown: () => shutdown }
}

it('initializes the Desktop profile with templates from the official-bundles package', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-template-route-'))
  try {
    const archive = join(root, 'app.asar'), profile = join(root, 'profile')
    const packages = join(archive, 'dsh/node_modules/@deepseek-ai')
    for (const name of ['dsh', 'dsh-app-boot', 'dsh-official-bundles']) {
      const dir = join(packages, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/' + name, type: 'module', exports: './index.js' }))
    }
    writeFileSync(join(packages, 'dsh-app-boot/index.js'), `
      import {mkdir,writeFile} from 'node:fs/promises';
      export async function initProfile(profile,bundles) {
        await mkdir(profile,{recursive:true});
        await writeFile(profile+'/bundles.json',JSON.stringify(bundles));
      }
    `)
    const template = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
    writeFileSync(join(packages, 'dsh-official-bundles/index.js'), `export const PROFILE_TEMPLATES={web:{bundles:${JSON.stringify(template)}}};`)
    const driver = fileURLToPath(new URL('../scripts/native_desktop_tools.mjs', import.meta.url))
    execFileSync(process.execPath, [driver, 'init', archive, profile], { timeout: 10_000 })
    expect(JSON.parse(readFileSync(join(profile, 'bundles.json'), 'utf8'))).toEqual(template)
    rmSync(join(packages, 'dsh-official-bundles/index.js'))
    expect(() => execFileSync(process.execPath, [driver, 'init', archive, profile], { timeout: 10_000, stdio: 'pipe' })).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

it('Desktop parent authentication sends one fresh value and processes ready only after handoff succeeds', () => {
  const h = protocolHarness({ autoSend: false })
  h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
  expect(h.sent).toHaveLength(1)
  expect(h.sent[0]?.type).toBe('desktop-auth')
  const secret = h.sent[0]?.secret ?? ''
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(Buffer.from(secret, 'base64url')).toHaveLength(32)
  // ready can arrive before the official send callback settles.
  h.protocol.handleMessage({ type: 'ready', url: READY_URL })
  h.protocol.handleMessage({ type: 'shutdown-complete' })
  expect(h.protocol.ready).toBe(false)
  expect(h.ready).toEqual([])
  expect(h.shutdown()).toBe(1)
  expect(h.fatal()).toBe(0)
  h.callbacks.shift()?.(undefined)
  expect(h.protocol.ready).toBe(true)
  expect(h.protocol.readyPort).toBe(18081)
  expect(h.ready).toEqual([18081])
  expect(h.fatal()).toBe(0)
  h.protocol.clearSecret()
  expect(h.protocol.authSecret).toBeNull()
})

it('Desktop protocol rejects missing handshake, duplicates, invalid starts and failed sends', () => {
  {
    const h = protocolHarness()
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(h.protocol.fatal).toBe(true)
    expect(h.fatal()).toBe(1)
    expect(h.sent).toEqual([])
  }
  {
    const h = protocolHarness()
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    expect(h.protocol.fatal).toBe(true)
    expect(h.sent).toHaveLength(1)
  }
  {
    const h = protocolHarness()
    h.protocol.handleMessage({ type: 'starting' })
    expect(h.protocol.fatal).toBe(true)
    expect(h.sent).toEqual([])
  }
  {
    const h = protocolHarness()
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(h.protocol.ready).toBe(true)
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(h.protocol.fatal).toBe(true)
    expect(h.fatal()).toBe(1)
  }
  {
    const h = protocolHarness({ autoSend: false })
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(h.protocol.fatal).toBe(true)
    expect(h.protocol.ready).toBe(false)
    const callback = h.callbacks.shift()
    callback?.()
    expect(h.protocol.ready).toBe(false)
    expect(h.fatal()).toBe(1)
  }
  {
    const h = protocolHarness({ autoSend: false })
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    const callback = h.callbacks.shift()
    callback?.(new Error('handoff failed'))
    expect(h.protocol.fatal).toBe(true)
    expect(h.protocol.ready).toBe(false)
    expect(h.protocol.readyPort).toBeNull()
    expect(h.fatal()).toBe(1)
  }
  {
    const callbacks: Array<(error?: Error | null) => void> = []
    const protocol = createDesktopHostProtocol({
      child: { pid: PID, send: (_message: unknown, callback: (error?: Error | null) => void) => { callbacks.push(callback) } },
      ports: () => [18081],
    })
    protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    callbacks[0]?.()
    callbacks[0]?.()
    expect(protocol.fatal).toBe(true)
  }
})

it.each([
  'http://localhost:18081/',
  'https://127.0.0.1:18081/',
  'http://127.0.0.1:18081',
  'http://127.0.0.1:18081/probe',
  'http://127.0.0.1:18081/?x=1',
  'http://127.0.0.1:18081/#x',
  'http://127.0.0.1:0/',
  'http://127.0.0.1:65536/',
  'http://127.0.0.1:018081/',
  'http://user@127.0.0.1:18081/',
  'http://127.0.0.2:18081/',
  'http://127.0.0.1:18081\\',
])('Desktop protocol rejects ready URL %s', url => {
  const h = protocolHarness()
  h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
  h.protocol.handleMessage({ type: 'ready', url })
  expect(desktopReadyPort(url)).toBeNull()
  expect(h.protocol.fatal).toBe(true)
  expect(h.protocol.ready).toBe(false)
  expect(h.ready).toEqual([])
  expect(h.fatal()).toBe(1)
})

it('Desktop protocol requires the ready port to be observed on the current child PID', () => {
  {
    const h = protocolHarness({ ports: () => [18080, 18082] })
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(h.protocol.fatal).toBe(true)
    expect(h.protocol.ready).toBe(false)
    expect(h.ready).toEqual([])
  }
  {
    const seen: number[] = []
    const h = protocolHarness({ ports: pid => { seen.push(pid); throw new Error('query failed') } })
    h.protocol.handleMessage({ type: 'starting', runId: randomUUID() })
    h.protocol.handleMessage({ type: 'ready', url: READY_URL })
    expect(seen).toEqual([PID])
    expect(h.protocol.fatal).toBe(true)
    expect(h.protocol.ready).toBe(false)
  }
})

it('Desktop market capabilities sends the one-time session cookie with redirect disabled', async () => {
  const secret = 'synthetic-desktop-auth-value'
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify({ schema: 'fixture' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  expect(await capabilitiesPayload(18081, secret)).toEqual({ schema: 'fixture' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0] ?? []
  expect(url).toBe('http://127.0.0.1:18081/dsh-market/api/v1/capabilities')
  expect(init).toMatchObject({
    headers: { accept: 'application/json', cookie: `dsh-desktop-session=${secret}` },
    redirect: 'error',
  })
  expect(init?.signal).toBeInstanceOf(AbortSignal)
})

it('Desktop market observation queries only the verified port, enforces identity and redacts the temporary value', async () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-market-observation-'))
  const secret = 'synthetic-desktop-auth-value'
  try {
    const calls: Array<[number, string]> = []
    const observed = await observeDesktopMarket({
      child: { pid: PID }, output: join(root, 'observed'), nonce: 'nonce', expectedVersion: '1.66.6',
      protocol: { readyPort: 18081, authSecret: secret, fatal: false }, ports: () => [18081],
      payloadFor: async (port: number, value: string) => {
        calls.push([port, value])
        return { schema: 'dsh-market/update-api/v1', apiVersion: 1, marketVersion: '1.66.6',
          profile: 'desktop', runtime: 'desktop', bootId: `${PID}-boot`, unexpectedEcho: value }
      },
      timeoutMs: 100, pollMs: 1,
    })
    expect(calls).toEqual([[18081, secret]])
    expect(observed).toMatchObject({ status: 'observed', port: 18081, child_pid: PID, nonce: 'nonce' })
    expect(observed.capabilities).toMatchObject({ bootId: `${PID}-boot` })
    expect(readFileSync(join(root, 'observed.market.json'), 'utf8')).not.toContain(secret)

    let attempted = false
    const lost = await observeDesktopMarket({
      child: { pid: PID }, output: join(root, 'lost'), nonce: 'nonce', expectedVersion: '1.66.6',
      protocol: { readyPort: 18081, authSecret: secret, fatal: false }, ports: () => [18082],
      payloadFor: async () => { attempted = true },
    })
    expect(lost.status).toBe('not_observed')
    expect(attempted).toBe(false)

    const mismatched = await observeDesktopMarket({
      child: { pid: PID }, output: join(root, 'mismatch'), nonce: 'nonce', expectedVersion: '1.66.6',
      protocol: { readyPort: 18081, authSecret: secret, fatal: false }, ports: () => [18081],
      payloadFor: async () => ({ schema: 'dsh-market/update-api/v1', apiVersion: 1, marketVersion: '1.66.6',
        profile: 'desktop', runtime: 'desktop', bootId: '9999-boot' }),
      timeoutMs: 5, pollMs: 1,
    })
    expect(mismatched.status).toBe('not_observed')

    const failed = await observeDesktopMarket({
      child: { pid: PID }, output: join(root, 'failed'), nonce: 'nonce', expectedVersion: '1.66.6',
      protocol: { readyPort: 18081, authSecret: secret, fatal: false }, ports: () => [18081],
      payloadFor: async () => { throw new Error(`transport failed for ${secret}`) },
      timeoutMs: 100, pollMs: 1,
    })
    expect(failed.status).toBe('not_observed')
    expect(failed.error).toBe('capabilities_request_failed')
    expect(failed.error).not.toContain(secret)
    expect(readFileSync(join(root, 'failed.market.json'), 'utf8')).not.toContain(secret)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
