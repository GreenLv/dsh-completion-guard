import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Artifact-entry contract.
 *
 * Every other test in this repository imports `src/`. The published package
 * instead exposes `dist/index.js` and `dist/domain/index.js`, and nothing
 * loaded those bytes before this file: a broken bundle (a mis-declared
 * external, a dropped export, a bundler that tree-shook the plugin face) would
 * only have surfaced at the native acceptance gate, on a frozen artifact, after
 * the source had already been declared good.
 *
 * These cases run against the build output, so they must run after
 * `pnpm run build`. The candidate matrix builds before testing; when `dist/` is
 * absent the import fails loudly rather than passing on a cached module.
 */

const distIndex = new URL('../dist/index.js', import.meta.url)
const distDomain = new URL('../dist/domain/index.js', import.meta.url)
const packageJson = new URL('../package.json', import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))

interface PackageManifest {
  version: string
  main: string
  types: string
  files: string[]
  exports: Record<string, { types: string; default: string }>
}

const manifest = JSON.parse(readFileSync(packageJson, 'utf8')) as PackageManifest

describe('shipped artifact entries', () => {
  it('replays the rc021 review counterexamples through the generated production domain', async () => {
    const domain = await import(distDomain.href) as typeof import('../src/domain/index.js')
    const host = domain.evaluateHostLock(domain.EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
    const scope = { cwd: '/work/alpha', sessionHeader: { version: 4, id: 'review', createdAt: 1, seedLength: 0, delegationDepth: 0 } }
    const derive = (events: Parameters<typeof domain.deriveProjection>[0]) => domain.deriveProjection(events, { activation: 'always' }, scope, true, host).projection
    const p = derive([
      { seq: 1, type: 'tool/call', data: { callId: 'late', name: 'read', arguments: '{"file_path":"src/a.ts"}' } },
      { seq: 2, type: 'workspace-root/change', data: { cwd: '/work/beta' } },
      { seq: 3, type: 'tool/result', data: { message: createToolResultMessage({ callId: 'late' as never, content: [{ type: 'text', text: 'ok' }], isError: false }) } },
    ])
    expect([...p.evidence.values()][0]).toMatchObject({ subjects: ['/work/alpha/src/a.ts'], outcome: 'unknown' })
    const job = { jobId: 'j1', owner: 'review', kind: 'bash', label: 'bounded', startedAt: 1 }
    expect(derive([{ seq: 1, type: 'job/registered', data: { ...job, kind: 7 } }]).integrity).toBe('corrupt')
    expect(derive([
      { seq: 1, type: 'job/registered', data: job },
      { seq: 2, type: 'job/settled', data: { ...job, startedAt: 99, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true } },
    ]).integrity).toBe('corrupt')
    const orphan = derive([{ seq: 1, type: 'job/settled', data: { ...job, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true } }])
    expect(orphan.integrity).toBe('valid'); expect(orphan.jobLifecycle?.get('j1')?.registeredAtSeq).toBeUndefined()
    expect(derive([{ seq: 1, type: 'workspace-root/change', data: { cwd: String.raw`\\server\share\中文 空格` } }]).integrity).toBe('valid')
  })

  it('loads the plugin entry with the loader contract intact', async () => {
    const plugin = await import(distIndex.href) as Record<string, unknown>
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.name).toBe('context-guard')
    expect(plugin.inject).toContain('sessions')
    expect(plugin.inject).toContain('commands')
    // The loader rejects a default export; the bundle must not add one.
    expect('default' in plugin).toBe(false)
  })

  it('loads the domain entry and exposes the active host policy and cohort', async () => {
    const domain = await import(distDomain.href) as Record<string, unknown>
    expect('default' in domain).toBe(false)
    const rows = domain.RC021_RC5_HOST_PACKAGES as Array<{ name: string; version?: string; integrity?: string }>
    expect(rows).toHaveLength(47)
    expect(rows.every((row) => row.version && row.integrity?.startsWith('sha512-'))).toBe(true)
    expect(domain.ACTIVE_HOST_COHORT_ID).toBe('dsh-0.4.0-rc.2')
    expect(domain.MIN_SUPPORTED_HOST_VERSION).toBe('0.4.0-rc.2')
    // The floor-based admission model: the public range is >=, and the
    // validated-versions list is evidence, not an admission whitelist.
    expect(domain.SUPPORTED_HOST_RANGE).toBe('>=0.4.0-rc.2')
    expect(domain.HOST_VALIDATED_VERSIONS).toEqual(['0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2'])
    expect(domain.LATEST_TESTED_HOST_VERSION).toBe('0.4.0-rc.2')
  })

  it('evaluates the active cohort from the shipped bytes, provenance included', async () => {
    const domain = await import(distDomain.href) as {
      EXPECTED_HOST_PACKAGES: Array<{ name: string; version?: string; integrity?: string }>
      RC021_RC5_HOST_PACKAGES: Array<{ name: string; version?: string; integrity?: string }>
      RC021_RC3_HOST_PACKAGES: Array<{ name: string; version?: string; integrity?: string }>
      RC021_RC2_HOST_PACKAGES: Array<{ name: string; version?: string; integrity?: string }>
      evaluateHostLock: (rows: unknown[], context: unknown) => { status: string; cohortId?: string; auditProvenance?: string; reasonCode?: string }
      selectHostCohort: (rows: unknown[], platform?: string) => { consistent: boolean }
    }
    // The shipped active cohort is the exact 0.4.0-rc.2 core, accepted on both
    // platforms with its registry-derived provenance.
    const evaluation = domain.evaluateHostLock(domain.EXPECTED_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' })
    expect(evaluation).toMatchObject({
      status: 'supported',
      cohortId: 'dsh-0.4.0-rc.2-core-v1',
      auditProvenance: 'registry-derived-pending-native-audit',
    })
    const retired = JSON.parse(readFileSync(new URL('../manifests/rc022-rc3-byte-audit.json', import.meta.url), 'utf8'))
    expect(retired.hostVersion).toBe('0.2.2-rc.3')
    for (const profileKind of ['web', 'headless', 'desktop']) {
      expect(domain.evaluateHostLock(retired.packages, { platform: 'posix', profileKind }).status).toBe('unsupported')
      expect(domain.selectHostCohort(retired.packages, 'posix')).toMatchObject({ consistent: false })
    }
    // The 0.2.1 rc.5/rc.3/rc.2 graphs are historical evidence below the raised
    // floor: the shipped bytes refuse them closed, not supported.
    expect(domain.evaluateHostLock(domain.RC021_RC5_HOST_PACKAGES, { platform: 'posix', profileKind: 'web' }))
      .toMatchObject({ status: 'unsupported', reasonCode: 'host_lock_version_mismatch' })
    expect(domain.evaluateHostLock(domain.RC021_RC3_HOST_PACKAGES, { platform: 'posix', profileKind: 'headless' }).status).toBe('unsupported')
    expect(domain.evaluateHostLock(domain.RC021_RC2_HOST_PACKAGES, { platform: 'posix', profileKind: 'headless' }).status).toBe('unsupported')
    // Drift fails closed in the shipped path too, not only in source.
    const drifted = domain.RC021_RC5_HOST_PACKAGES.map((row) =>
      row.name === '@deepseek-ai/dsh-session' ? { ...row, integrity: 'sha512-drift' } : row)
    expect(domain.evaluateHostLock(drifted, { platform: 'posix', profileKind: 'web' }).status).toBe('unsupported')
    expect(domain.selectHostCohort(domain.RC021_RC5_HOST_PACKAGES, 'posix')).toMatchObject({ consistent: false })
  })

  it('runs the shipped apply() against a minimal host context without throwing', async () => {
    const plugin = await import(distIndex.href) as { apply: (ctx: unknown, config?: unknown) => void }
    const registered: string[] = []
    const listeners: string[] = []
    const ctx = {
      commands: { register: (definition: { name: string }) => { registered.push(definition.name); return () => {} } },
      on: (name: string) => { listeners.push(name); return () => {} },
      get: () => undefined,
      sessions: { flush: async () => true },
    }
    // A bare context is enough: registration must not reach for a live agent, a
    // live session, or an installed Goal service.
    expect(() => plugin.apply(ctx)).not.toThrow()
    expect(registered).toContain('context-guard')
    expect(listeners).toContain('agent/created')
    expect(listeners).toContain('agent/pre-step')
    expect(listeners).toContain('agent/turn-stopping')
  })

  it('advertises only entry points that exist in the built tree', () => {
    expect(manifest.version).toBe('0.16.1')
    expect(manifest.main).toBe('dist/index.js')
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      for (const field of ['types', 'default'] as const) {
        const relative = target[field].replace(/^\.\//, '')
        expect(existsSync(new URL(`../${relative}`, import.meta.url)), `${subpath}.${field} -> ${relative}`).toBe(true)
      }
    }
  })

  it('keeps the emitted declarations self-contained inside dist', () => {
    // The declared types are a thin re-export map over a content-hashed sibling
    // chunk (`./index-<hash>.js`). If that chunk were ever omitted from the
    // published `dist`, the entry files would still exist and every consumer's
    // typecheck would break. Resolve each relative reference from the
    // DECLARING file's directory — a `.js` specifier legitimately resolves to
    // the sibling `.d.ts`.
    const checked = new Set<string>()
    const queue = Object.values(manifest.exports).map((target) => target.types)
    while (queue.length > 0) {
      const entryPath = queue.pop()!.replace(/^\.\//, '')
      if (checked.has(entryPath)) continue
      checked.add(entryPath)
      const absolute = fileURLToPath(new URL(`../${entryPath}`, import.meta.url))
      expect(existsSync(absolute), `${entryPath} must exist`).toBe(true)
      const source = readFileSync(absolute, 'utf8')
      for (const reference of new Set([...source.matchAll(/from ["'](\.[^"']+)["']/g)].map((match) => match[1]))) {
        const target = resolve(dirname(absolute), reference)
        const resolved = [target, target.replace(/\.js$/, '.d.ts'), target.replace(/\.js$/, '.ts')]
          .find((candidate) => existsSync(candidate))
        expect(resolved, `${entryPath} references ${reference}, which does not resolve`).toBeDefined()
        expect(resolved!.startsWith(fileURLToPath(new URL('../dist/', import.meta.url)))).toBe(true)
        if (resolved!.endsWith('.d.ts')) queue.push(relative(root, resolved!).split(sep).join('/'))
      }
    }
    // Both advertised entries were reached, and the walk descended into the
    // content-hashed sibling chunk rather than stopping at the entry files.
    expect([...checked]).toEqual(expect.arrayContaining(['dist/domain/index.d.ts', 'dist/index.d.ts']))
    const chunks = [...checked].filter((file) => /\/index-[A-Za-z0-9_-]+\.d\.ts$/.test(file))
    expect(chunks.length, `expected a hashed declaration chunk, saw ${[...checked].join(', ')}`).toBeGreaterThan(0)
    for (const chunk of chunks) {
      // A chunk left out of the published `dist` would break every consumer,
      // so it must be a real file inside the packaged directory.
      expect(existsSync(fileURLToPath(new URL(`../${chunk}`, import.meta.url)))).toBe(true)
    }
  })

  it('keeps maintainer artefacts out of the packaged inventory', () => {
    // The audit and the handback are repository documents. They exist on disk
    // and are referenced from packaged docs as maintainer documents, so the
    // packaged file list must not silently grow to include them.
    for (const name of ['UPSTREAM_API_AUDIT.md', 'IMPLEMENTATION_RESULT.md']) {
      expect(existsSync(new URL(`../${name}`, import.meta.url)), `${name} should exist on disk`).toBe(true)
      expect(manifest.files, `${name} must not be packaged`).not.toContain(name)
    }
  })
})
