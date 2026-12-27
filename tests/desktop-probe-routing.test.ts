import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { hostManifestLoadingDigest } from '../src/domain/host-contract-program.js'
import { auditDesktopInstalledImplementation } from '../src/domain/host-desktop.js'
import type { HostRebindTrust, HostTrustedPackage } from '../src/domain/host-trust.js'

interface IndexEntry {
  files?: Record<string, IndexEntry>
  offset?: string
  size?: number
}

function asar(files: Record<string, Buffer>): Buffer {
  const index: Record<string, IndexEntry> = Object.create(null)
  let offset = 0
  for (const [path, bytes] of Object.entries(files)) {
    let entries = index
    const parts = path.split('/'), file = parts.pop()!
    for (const segment of parts) entries = (entries[segment] ??= { files: Object.create(null) }).files!
    entries[file] = { offset: String(offset), size: bytes.length }
    offset += bytes.length
  }
  const body = Buffer.from(JSON.stringify({ files: index }))
  const padding = Buffer.alloc((4 - body.length % 4) % 4)
  const header = Buffer.alloc(16)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(8 + body.length + padding.length, 4)
  header.writeUInt32LE(4 + body.length + padding.length, 8)
  header.writeUInt32LE(body.length, 12)
  return Buffer.concat([header, body, padding, ...Object.values(files)])
}

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const launcher = '@deepseek-ai/dsh-host-webserver'
const auxiliary = 'probe-auxiliary'
const nested = launcher + '/node_modules/' + auxiliary
const manifest = {
  name: auxiliary,
  version: '1.0.0',
  main: './reviewed.cjs',
  description: 'Published manifest',
  scripts: { test: 'example-check' },
  optionalDependencies: { 'probe-optional-platform': '1.0.0' },
}
type Manifest = Record<string, unknown>
interface RegistryRow extends HostTrustedPackage {
  loadingDigest?: string
}

function fixture(published: Manifest, installed: Manifest, omitLoadingDigest = false) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-probe-loading-'))
  const version = '0.4.0-rc.123'
  const rootManifest = JSON.stringify({ name: launcher, version, dependencies: { [auxiliary]: '1.0.0' } })
  const auxiliaryManifest = JSON.stringify(published)
  const reviewed = 'exports.value = 1\n', other = 'exports.value = 2\n'
  const files = Object.fromEntries(Object.entries({
    [`dsh/node_modules/${launcher}/package.json`]: rootManifest,
    [`dsh/node_modules/${nested}/package.json`]: JSON.stringify(installed),
    [`dsh/node_modules/${nested}/reviewed.cjs`]: reviewed,
    [`dsh/node_modules/${nested}/other.cjs`]: other,
  }).map(([name, value]) => [name, Buffer.from(value)]))
  // The distributor attests its own installed manifest. That does not
  // establish that its loading fields match the registry probe's inputs.
  files['dsh/desktop-runtime.json'] = Buffer.from(JSON.stringify({
    files: Object.entries(files).map(([path, bytes]) => ({ path: path.slice('dsh/'.length), sha256: digest(bytes) })),
  }))
  const app = join(root, 'app.asar')
  writeFileSync(app, asar(files))
  const core: RegistryRow = {
    name: launcher, version, integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64'),
    modules: { 'package.json': digest(rootManifest) }, loadingDigest: hostManifestLoadingDigest(rootManifest),
  }
  const helper: RegistryRow = {
    name: auxiliary, version: '1.0.0', integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64'),
    modules: { 'package.json': digest(auxiliaryManifest), 'reviewed.cjs': digest(reviewed), 'other.cjs': digest(other) },
    ...(omitLoadingDigest ? {} : { loadingDigest: hostManifestLoadingDigest(auxiliaryManifest) }),
  }
  const trust: HostRebindTrust = {
    schema: 'dsh-host-registry-trust/v1', source: 'https://registry.npmjs.org/',
    qualification: 'guard-host-contract/v2', binding: 'instance-graph/v1',
    contract: { schema: 'guard-host-contract/v2', receiptDigest: '', bindingDigest: '', conditionsDigest: '' },
    packages: [core], probeDependencies: [helper],
    probeGraph: {
      roots: { [launcher]: launcher },
      nodes: [core, helper].map(({ name, version, integrity }) => ({ id: name === launcher ? launcher : nested, name, version, integrity })),
      edges: [{ from: launcher, dependency: auxiliary, to: nested }],
    },
  }
  return { app, root, core, trust }
}

function audit(published: Manifest, installed: Manifest, omitLoadingDigest = false): boolean {
  const { app, root, core, trust } = fixture(published, installed, omitLoadingDigest)
  try {
    return auditDesktopInstalledImplementation(app, [core], undefined, trust)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('accepts descriptive and script metadata changes to an attested Desktop package with unchanged loading fields', () => {
  const { scripts: _stripped, ...rest } = manifest
  expect(audit(manifest, { ...rest, description: 'Desktop distribution description' })).toBe(true)
})

it('rejects switching main to a different existing archived program', () => {
  expect(audit(manifest, { ...manifest, main: './other.cjs' })).toBe(false)
})

it('rejects changing the active exports branch order', () => {
  const published = { ...manifest, exports: { node: './reviewed.cjs', default: './other.cjs' } }
  const installed = { ...manifest, exports: { default: './other.cjs', node: './reviewed.cjs' } }
  expect(audit(published, installed)).toBe(false)
})

it('rejects changing optional dependencies of an attested Desktop package', () => {
  expect(audit(manifest, { ...manifest, optionalDependencies: { 'probe-optional-platform': '2.0.0' } })).toBe(false)
})

it('requires registry loading evidence when an attested manifest differs byte for byte', () => {
  expect(audit(manifest, { ...manifest, description: 'Desktop distribution description' }, true)).toBe(false)
})
