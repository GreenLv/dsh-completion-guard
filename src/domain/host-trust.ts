import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { auditedManifestFor } from './audited-cohort-selection.js'
import type { ByteAuditManifest } from './byte-audit-manifest.js'
import type { PackageRow } from './digest.js'
import { mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync, existsSync } from 'node:fs'
import { join, sep } from 'node:path'
import { hostProgramDigest, hostManifestLoadingDigest } from './host-contract-program.js'
import { HOST_CONTRACT_SCHEMA, HOST_CONTRACT_CONSUMERS, runHostContractProbe, type ProbeArchive } from './host-contract-probe.js'
import { hostNodeConditions } from './host-node-conditions.js'
import { parseHostVersion } from './host-version.js'
import { MAX_PROBE_EDGES, MAX_PROBE_PACKAGES, probeArchiveKey, probeInstanceId, probePackageName,
  type HostProbeEdge, type HostProbeGraph, type HostProbeIdentity, type HostProbeNode } from './host-probe-graph.js'

export type { HostProbeGraph, HostProbeIdentity } from './host-probe-graph.js'

export interface HostTrustedPackage extends PackageRow {
  version: string
  integrity: string
  modules: Record<string, string>
  loadingDigest?: string
}
/** Operator-owned output of registry acquisition, never package self-report. */
export interface HostRebindTrust {
  schema: 'dsh-host-registry-trust/v1'
  source: 'https://registry.npmjs.org/'
  qualification: 'guard-host-contract/v2'
  packages: HostTrustedPackage[]
  probeDependencies?: HostTrustedPackage[]
  probeGraph?: HostProbeGraph
  binding?: 'instance-graph/v1' | 'desktop-lockstep/v1'
  contract: { schema: typeof HOST_CONTRACT_SCHEMA; receiptDigest: string; bindingDigest: string; conditionsDigest: string }
  /** Recomputed qualification, not caller-reported compatibility. */
  unqualifiedOptionalPackages?: string[]
}
export class HostTrustError extends Error {
  /** Sanitized failure context (package/identity/member names and the rejected
   * condition). Never carries credentials, profiles or transport details. */
  constructor(readonly code: string, readonly detail?: string) { super(code); this.name = 'HostTrustError' }
}
const fail = (code: string, detail?: string): never => { throw new HostTrustError(code, detail) }

interface ContractReceipt {
  schema: typeof HOST_CONTRACT_SCHEMA
  bindingDigest: string
  conditionsDigest: string
  checks: string[]
  unqualifiedOptionalPackages: string[]
  graphAuthority?: {
    packages: HostTrustedPackage[]
    probeDependencies: HostTrustedPackage[]
    probeGraph: HostProbeGraph
  }
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => current && typeof current === 'object' && !Array.isArray(current)
    ? Object.fromEntries(Object.entries(current).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : current)
}
const hash = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex')
// A full dependency graph lives in a bounded, digest-addressed local receipt.
const MAX_GRAPH_RECEIPT_BYTES = 64 * 1024 * 1024

function bindingDigest(packages: readonly HostTrustedPackage[], dependencies: readonly HostTrustedPackage[] = [], graph?: HostProbeGraph): string {
  if (graph) {
    return hash({ schema: 'guard-host-instance-graph/v1', packages, dependencies, graph })
  }
  return hash([...packages, ...dependencies].sort((a, b) => a.name < b.name ? -1 : 1))
}

function receiptPath(profileRoot: string, digest: string): string {
  return join(profileRoot, '.dsh-completion-guard', 'host-contracts', digest + '.json')
}

function readReceipt(profileRoot: string | undefined, trust: HostRebindTrust): ContractReceipt {
  if (!profileRoot || trust.contract?.schema !== HOST_CONTRACT_SCHEMA || !/^[a-f0-9]{64}$/.test(trust.contract.receiptDigest)) return fail('host_trust_contract_receipt_missing')
  const root = realpathSync(profileRoot), path = receiptPath(root, trust.contract.receiptDigest)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== path || !path.startsWith(root + sep)) return fail('host_trust_contract_receipt_invalid')
    const limit = trust.binding !== undefined ? MAX_GRAPH_RECEIPT_BYTES : 256 * 1024
    if (stat.size > limit) return fail('host_trust_contract_receipt_invalid')
    const bytes = readFileSync(path)
    if (bytes.length > limit) return fail('host_trust_contract_receipt_invalid')
    const receipt = JSON.parse(bytes.toString()) as ContractReceipt
    if (receipt.schema !== HOST_CONTRACT_SCHEMA || hash(receipt) !== trust.contract.receiptDigest
      || receipt.bindingDigest !== trust.contract.bindingDigest
      || receipt.conditionsDigest !== hostNodeConditions().digest
      || receipt.conditionsDigest !== trust.contract.conditionsDigest
      || !Array.isArray(receipt.checks) || !receipt.checks.length || !Array.isArray(receipt.unqualifiedOptionalPackages)) return fail('host_trust_contract_binding_mismatch')
    return receipt
  } catch (error) {
    if (error instanceof HostTrustError) throw error
    return fail('host_trust_contract_receipt_missing')
  }
}

function validateGraph(graph: HostProbeGraph, packages: readonly HostTrustedPackage[], dependencies: readonly HostTrustedPackage[]): void {
  if (!graph || !graph.roots || typeof graph.roots !== 'object' || Array.isArray(graph.roots)
    || !Array.isArray(graph.nodes) || graph.nodes.length > MAX_PROBE_PACKAGES
    || !Array.isArray(graph.edges) || graph.edges.length > MAX_PROBE_EDGES) return fail('host_trust_identity_invalid')
  const total = [...packages, ...dependencies]
  const archives = new Set(total.map(probeArchiveKey))
  const names = new Set(packages.map(row => row.name))
  const instances = new Map<string, HostProbeNode>()
  const used = new Set<string>()
  for (const node of graph.nodes) {
    if (!node || !probeInstanceId.test(node.id) || instances.has(node.id)
      || !archives.has(probeArchiveKey(node)) || (names.has(node.name) && graph.roots[node.name] !== node.id)) {
      return fail('host_trust_identity_invalid')
    }
    instances.set(node.id, node)
    used.add(probeArchiveKey(node))
  }
  if (used.size !== archives.size || Object.keys(graph.roots).length !== packages.length) return fail('host_trust_identity_invalid')
  for (const row of packages) {
    const node = instances.get(graph.roots[row.name])
    if (!node || probeArchiveKey(node) !== probeArchiveKey(row)) return fail('host_trust_identity_invalid')
  }
  const routes = new Map<string, Set<string>>()
  const outgoing = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (!edge || !instances.has(edge.from) || instances.get(edge.to)?.name !== edge.dependency) return fail('host_trust_identity_invalid')
    const prior = routes.get(edge.from) ?? new Set<string>()
    if (prior.has(edge.dependency)) return fail('host_trust_identity_invalid')
    prior.add(edge.dependency)
    routes.set(edge.from, prior)
    const targets = outgoing.get(edge.from) ?? []
    targets.push(edge.to)
    outgoing.set(edge.from, targets)
  }
  const reachable = new Set(Object.values(graph.roots)), queue = [...reachable]
  for (const importer of queue) for (const target of outgoing.get(importer) ?? []) {
    if (!reachable.has(target)) {
      reachable.add(target)
      queue.push(target)
    }
  }
  if (reachable.size !== instances.size) return fail('host_trust_identity_invalid')
}

/** Use the same version-specific bytes for trust acquisition and runtime checks. */
function baselineFor(rows: readonly { name?: string; version?: string }[]): ByteAuditManifest {
  return auditedManifestFor(rows.find(row => row.name === '@deepseek-ai/dsh')?.version)
}
/** Validate generator-issued operator-owned authority. The descriptor cannot
 * assert compatibility: changed bytes require the independently issued cache
 * receipt, whose complete byte graph and startup conditions are bound. */
export function qualifyHostTrust(value: unknown, profileRoot?: string): HostRebindTrust {
  const trust = value as HostRebindTrust | undefined
  if (trust?.schema !== 'dsh-host-registry-trust/v1' || trust.source !== 'https://registry.npmjs.org/'
    || trust.qualification !== HOST_CONTRACT_SCHEMA || (trust.binding !== undefined && trust.binding !== 'instance-graph/v1' && trust.binding !== 'desktop-lockstep/v1')) return fail('host_trust_source_untrusted')
  const receipt = readReceipt(profileRoot, trust)
  const graphMode = trust.binding !== undefined
  if (graphMode !== Boolean(receipt.graphAuthority)) return fail('host_trust_contract_binding_mismatch')
  const packages = receipt.graphAuthority?.packages ?? trust.packages
  const dependencies = receipt.graphAuthority?.probeDependencies ?? trust.probeDependencies
  const graph = receipt.graphAuthority?.probeGraph
  if (!Array.isArray(packages) || (dependencies !== undefined && !Array.isArray(dependencies))
    || packages.length + (dependencies?.length ?? 0) > MAX_PROBE_PACKAGES) return fail('host_trust_identity_invalid')
  if (!packages.every(row => row && typeof row.name === 'string')) return fail('host_trust_identity_invalid')
  const known = new Set(baselineFor(packages).packages.map(p => p.name)), names = new Set<string>(), identities = new Set<string>()
  for (const row of [...packages, ...(dependencies ?? [])]) {
    if (!row || !probePackageName.test(row.name) || row.name.length > 214
      || !parseHostVersion(row.version) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity)
      || !row.modules || Array.isArray(row.modules) || !/^[a-f0-9]{64}$/.test(row.modules['package.json'])) return fail('host_trust_identity_invalid')
    const identity = graphMode ? probeArchiveKey(row) : row.name
    if (identities.has(identity)) return fail('host_trust_identity_invalid')
    identities.add(identity)
    for (const [file, digest] of Object.entries(row.modules)) if (!/^[a-f0-9]{64}$/.test(digest) || file.startsWith('/') || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..')) return fail('host_trust_identity_invalid')
  }
  for (const row of packages) {
    if (names.has(row.name) || !known.has(row.name)) return fail('host_trust_identity_invalid')
    names.add(row.name)
  }
  if (graphMode) {
    if (!graph || (trust.binding === 'desktop-lockstep/v1') !== (graph.desktopLockstep !== undefined)
      || (trust.probeGraph && hash(trust.probeGraph) !== hash(graph))
      || (trust.packages && hash(trust.packages) !== hash(packages))
      || (trust.probeDependencies && hash(trust.probeDependencies) !== hash(dependencies))) {
      return fail('host_trust_contract_binding_mismatch')
    }
    validateGraph(graph, packages, dependencies ?? [])
  } else if (trust.probeGraph !== undefined) {
    return fail('host_trust_contract_binding_mismatch')
  }
  if (bindingDigest(packages, dependencies, graph) !== receipt.bindingDigest) return fail('host_trust_contract_binding_mismatch')
  if (!graphMode) return JSON.parse(JSON.stringify({ ...trust, unqualifiedOptionalPackages: receipt.unqualifiedOptionalPackages })) as HostRebindTrust

  const reference = { schema: trust.schema, source: trust.source, qualification: trust.qualification, binding: trust.binding, contract: trust.contract }
  const restored: HostRebindTrust = { ...reference, packages, probeDependencies: dependencies, probeGraph: graph,
    unqualifiedOptionalPackages: receipt.unqualifiedOptionalPackages }
  // The YAML patch and verify-dump comparison continue to serialize the
  // descriptor. Hydrated data stays local to this operation and the receipt.
  Object.defineProperty(restored, 'toJSON', { value: () => reference })
  return restored
}
export function parseHostTrust(text: string, profileRoot?: string): HostRebindTrust {
  if (text.length > 4 * 1024 * 1024) return fail('host_trust_identity_invalid')
  try { return qualifyHostTrust(JSON.parse(text), profileRoot) } catch (error) {
    if (error instanceof HostTrustError) throw error
    return fail('host_trust_identity_invalid')
  }
}
export function hostTrustDigest(trust: HostRebindTrust): string {
  const packages = [...trust.packages].sort((a, b) => a.name.localeCompare(b.name)).map((row) => ({
    name: row.name, version: row.version, integrity: row.integrity,
    modules: Object.fromEntries(Object.entries(row.modules).sort(([a], [b]) => a.localeCompare(b))),
  }))
  return createHash('sha256').update(JSON.stringify({ ...trust, packages })).digest('hex')
}

interface PaxRecords { path?: string; size?: number; nodeType?: string }
const paxMetadataKeys = new Set(['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'comment', 'SCHILY.dev', 'SCHILY.ino', 'SCHILY.nlink', 'LIBARCHIVE.creationtime'])
function archiveText(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return fail('host_trust_archive_invalid', 'archive contains invalid UTF-8') }
}
/** Parse the entire length-delimited PAX body. Unsupported semantic keys and
 * ambiguous/malformed records never fall back to the stored tar header. */
function parsePaxRecords(data: Buffer): PaxRecords {
  const records: PaxRecords = {}, seen = new Set<string>()
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(0x20, offset)
    const lengthText = space < 0 ? '' : data.subarray(offset, space).toString('ascii')
    if (!/^[1-9][0-9]*$/.test(lengthText)) return fail('host_trust_archive_invalid', 'invalid PAX record length')
    const length = Number(lengthText), end = offset + length
    if (!Number.isSafeInteger(length) || length <= space - offset + 3 || end > data.length || data[end - 1] !== 0x0a) {
      return fail('host_trust_archive_invalid', 'incomplete PAX record')
    }
    const record = archiveText(data.subarray(space + 1, end - 1)), equals = record.indexOf('=')
    const key = record.slice(0, equals), value = record.slice(equals + 1)
    if (equals < 1 || !/^[A-Za-z0-9_.-]+$/.test(key) || seen.has(key) || value.includes('\0')) {
      return fail('host_trust_archive_invalid', 'invalid or duplicate PAX key')
    }
    seen.add(key)
    if (key === 'path') {
      if (!value) return fail('host_trust_archive_invalid', 'empty PAX path')
      records.path = value
    } else if (key === 'size') {
      if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) return fail('host_trust_archive_invalid', 'invalid PAX size')
      records.size = Number(value)
    } else if (key === 'NODETAR.type') {
      // This legacy npm metadata describes the same member; it must not
      // silently reinterpret a directory or link as a regular file.
      if (value !== 'File') return fail('host_trust_archive_invalid', 'unsupported NODETAR member type')
      records.nodeType = value
    } else if (key === 'NODETAR.follow') {
      if (value !== 'false') return fail('host_trust_archive_invalid', 'unsupported NODETAR follow')
    } else if (key === 'SCHILY.nlink') {
      if (value !== '1') return fail('host_trust_archive_invalid', 'unsupported PAX link count')
    } else if (/^NODETAR\.(?:depth|blksize|blocks)$/u.test(key)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return fail('host_trust_archive_invalid', 'invalid NODETAR numeric metadata')
    } else if (/^NODETAR\.ignoreFiles\.[0-9]+$/u.test(key) || /^NODETAR\.package\.[A-Za-z0-9_.-]+$/u.test(key)) {
      // Archive producer metadata; none of these fields changes tar semantics.
    } else if (!paxMetadataKeys.has(key)) {
      return fail('host_trust_archive_invalid', 'unsupported PAX semantic key')
    }
    offset = end
  }
  return records
}

/** Project regular JS/JSON files without extracting or executing the archive.
 * Supports ustar prefixes, PAX path/size, dot aliases and one publisher root.
 * Local PAX overrides global state; only an identical file at a DISTINCT dot
 * alias can repeat. Roots, directories and exact paths never bypass type or
 * duplicate checks. Unsupported extensions fail closed. */
export function registryArchiveFiles(bytes: Buffer, row: PackageRow): Record<string, Buffer> {
  if (bytes.length === 0 || bytes.length > 64 * 1024 * 1024
    || `sha512-${createHash('sha512').update(bytes).digest('base64')}` !== row.integrity) return fail('host_trust_archive_integrity_mismatch')
  const tar = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 })
  const entries = new Map<string, { type: number; body: Buffer; paths: Set<string> }>(), parents = new Set<string>(), files: Record<string, Buffer> = {}
  let manifest: Record<string, unknown> | undefined, root: string | undefined
  let globalPax: PaxRecords = {}, localPax: PaxRecords | undefined, terminated = false
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) {
      if (tar.subarray(offset).some(byte => byte !== 0)) return fail('host_trust_archive_invalid', 'data after archive terminator')
      terminated = true
      break
    }
    const field = (start: number, end: number): string => {
      const bytes = header.subarray(start, end), nul = bytes.indexOf(0)
      return archiveText(nul < 0 ? bytes : bytes.subarray(0, nul))
    }
    const name = field(0, 100), prefix = field(345, 500), type = header[156]
    const sizeText = field(124, 136).trim(), start = offset + 512
    const declaredSize = /^[0-7]+$/.test(sizeText) ? Number.parseInt(sizeText, 8) : Number.NaN
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0 || start + declaredSize > tar.length) return fail('host_trust_archive_invalid', 'out-of-range tar size field')
    if (type === 120 || type === 103) {
      if (localPax !== undefined) return fail('host_trust_archive_invalid', 'unconsumed local PAX header')
      const records = parsePaxRecords(tar.subarray(start, start + declaredSize))
      if (type === 103) globalPax = { ...globalPax, ...records }
      else localPax = records
      offset = start + Math.ceil(declaredSize / 512) * 512
      continue
    }
    const stored = localPax?.path ?? globalPax.path ?? (prefix ? `${prefix}/${name}` : name)
    const size = localPax?.size ?? globalPax.size ?? declaredSize
    const nodeType = localPax?.nodeType ?? globalPax.nodeType
    localPax = undefined
    if (nodeType && type !== 0 && type !== 48) return fail('host_trust_archive_invalid', 'NODETAR type conflicts with tar member')
    if (!Number.isSafeInteger(size) || size < 0 || start + Math.ceil(size / 512) * 512 > tar.length) return fail('host_trust_archive_invalid', 'out-of-range tar member size')
    const body = tar.subarray(start, start + size)
    offset = start + Math.ceil(size / 512) * 512
    if (![0, 48, 53].includes(type) || (type === 53 && size !== 0)) return fail('host_trust_archive_invalid', `member '${stored}' has unsupported type or directory content`)
    if (stored.startsWith('/') || stored.includes('\\') || /[\u0000-\u001f\u007f]/u.test(stored)) return fail('host_trust_archive_invalid', `member '${stored}' is not a relative portable path`)
    const parts = stored.split('/'), trailingSlash = parts.at(-1) === ''
    if (trailingSlash) parts.pop()
    if (parts.some(part => part === '' || part === '..')) return fail('host_trust_archive_invalid', `member '${stored}' has no portable path under one root`)
    const normalized = parts.filter(part => part !== '.')
    if (!normalized.length) return fail('host_trust_archive_invalid', 'empty normalized member path')
    const member = normalized.join('/')
    root ??= normalized[0]
    if (normalized[0] !== root) return fail('host_trust_archive_invalid', `member '${member}' escapes the single root`)
    if ((member === root && type !== 53) || (trailingSlash && type !== 53)) return fail('host_trust_archive_invalid', `member '${member}' is not a directory`)
    if (type !== 53 && parents.has(member)) return fail('host_trust_archive_invalid', `member '${member}' conflicts with a directory`)
    for (let i = 1; i < normalized.length; i++) {
      const parent = normalized.slice(0, i).join('/')
      const entry = entries.get(parent)
      if (entry && entry.type !== 53) return fail('host_trust_archive_invalid', `member '${member}' conflicts with a file ancestor`)
      parents.add(parent)
    }
    const previous = entries.get(member)
    if (previous) {
      if (type === 53 || previous.type === 53 || previous.paths.has(stored) || !previous.body.equals(body)) return fail('host_trust_archive_invalid', `duplicate member '${member}'`)
      previous.paths.add(stored)
      continue
    }
    entries.set(member, { type, body, paths: new Set([stored]) })
    if (type === 53) continue
    const file = member.slice(root.length + 1)
    if (file === 'package.json') manifest = JSON.parse(archiveText(body)) as Record<string, unknown>
    if (/\.(?:[cm]?js|json)$/.test(file)) files[file] = Buffer.from(body)
  }
  if (!terminated || localPax !== undefined) return fail('host_trust_archive_invalid', 'incomplete archive or PAX state')
  if (manifest?.name !== row.name || manifest.version !== row.version) return fail('host_trust_archive_identity_mismatch')
  return files
}
export function registryArchiveModules(bytes: Buffer, row: PackageRow): Record<string, string> {
  return Object.fromEntries(Object.entries(registryArchiveFiles(bytes, row)).map(([file, content]) => [file, createHash('sha256').update(content).digest('hex')]))
}

/** Fetch exact public registry identity at trusted inspect/rebind time.
 * Lockfile integrity is compared with HTTPS registry metadata AND archive bytes.
 * The production origin is fixed; tests can inject a fetch transport. */
export interface HostTrustAcquisitionOptions {
  profileRoot: string
  /** An outer caller may include its own setup in the same operation budget. */
  signal?: AbortSignal
  /** Resolves the exact installed identity of a not-yet-acquired dependency
   * reached through a consumed adapter's imports. May be async: the Desktop
   * lane reads the app-graph manifest first and then completes the identity
   * with the trusted registry integrity for exactly that name@version. */
  dependencyIdentity?: (name: string, importer: string, signal: AbortSignal, importerIdentity: HostProbeIdentity) => HostProbeIdentity | Promise<HostProbeIdentity>
  /** Select the verified installation instance for each unique critical root.
   * When present, every dependency resolver result must also carry an instance ID. */
  rootInstance?: (row: PackageRow) => string
  /** Desktop only. Revalidate the signed importer paths before issuing a receipt. */
  signedDesktop?: (routes: NormalizedEdge[]) => string
}

const MAX_PROBE_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_PROBE_PROJECTED_BYTES = 1024 * 1024 * 1024
export const HOST_TRUST_DURATION_MS: number = 10 * 60_000

export async function awaitSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return fail('host_contract_probe_timeout')
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new HostTrustError('host_contract_probe_timeout'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, timeout]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
}

export async function readBoundedResponse(response: Response, limit: number, code: string, signal: AbortSignal, detail?: string, charge?: (bytes: number) => boolean): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return fail(code)
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await awaitSignal(reader.read(), signal)
      if (done) break
      size += value.byteLength
      if (size > limit || (charge && !charge(value.byteLength))) {
        void reader.cancel().catch(() => {})
        return fail(code, detail)
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    if (error instanceof HostTrustError) throw error
    void reader.cancel().catch(() => {})
    return fail('host_trust_registry_unavailable', detail)
  } finally { reader.releaseLock() }
}

export function parseRegistryMetadata(bytes: Buffer, detail: string): { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } } {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('host_trust_registry_metadata_invalid', detail)
    return value as { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } }
  }
  catch { return fail('host_trust_registry_metadata_invalid', detail) }
}

/** Fetch independent core rows concurrently, preserving the input order for
 * the receipt and the probe. Stop scheduling and drain on the first failure. */
export async function mapRegistryRows<T, R>(rows: readonly T[], work: (row: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(rows.length)
  let next = 0, stopped = false
  const worker = async (): Promise<void> => {
    while (!stopped && next < rows.length) {
      const index = next++
      try { results[index] = await work(rows[index]) }
      catch (error) { stopped = true; throw error }
    }
  }
  const workers = Array.from({ length: Math.min(6, rows.length) }, worker)
  try { await Promise.all(workers) } catch (error) { await Promise.allSettled(workers); throw error }
  return results
}

/** Retry one transient GET under the original deadline. Never retry a
 * rejected identity, malformed body, redirect or exhausted byte budget. */
export async function registryRequest(fetcher: typeof fetch, url: string, detail: string, deadline: AbortSignal):
Promise<{ response: Response; signal: AbortSignal }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deadline.aborted) return fail('host_contract_probe_timeout', detail)
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(30_000)])
    try {
      const response = await awaitSignal(fetcher(url, { signal, redirect: 'error' }), signal)
      if (response.ok) return { response, signal }
      void response.body?.cancel().catch(() => {})
      if (![408, 502, 503, 504].includes(response.status)) return fail('host_trust_registry_unavailable', detail)
    } catch (error) {
      if (deadline.aborted) return fail('host_contract_probe_timeout', detail)
      if (error instanceof HostTrustError && !signal.aborted) throw new HostTrustError(error.code, detail)
      const cause = (error as { cause?: { code?: string } } | null)?.cause
      if (!signal.aborted && !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(cause?.code ?? '')) {
        return fail('host_trust_registry_unavailable', detail)
      }
    }
  }
  return fail('host_trust_registry_unavailable', detail)
}

type AcquiredProbeArchive = { files: Record<string, Buffer>; identity: HostTrustedPackage }
type NormalizedEdge = { importer: string; dependency: string; version: string }

function requiredProbeDependencies(archive: AcquiredProbeArchive): string[] {
  const manifest = JSON.parse(archive.files['package.json'].toString()) as {
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
  }
  return Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })
    .filter(name => !manifest.peerDependenciesMeta?.[name]?.optional || name in (manifest.dependencies ?? {}))
}

async function acquireProbeGraph(packages: readonly HostTrustedPackage[], targets: ReadonlySet<string>,
  normalized: readonly NormalizedEdge[], resolveRoot: NonNullable<HostTrustAcquisitionOptions['rootInstance']>,
  resolveDependency: HostTrustAcquisitionOptions['dependencyIdentity'], signal: AbortSignal,
  acquire: (row: PackageRow) => Promise<AcquiredProbeArchive>, archives: Map<string, AcquiredProbeArchive>):
  Promise<{ graph: HostProbeGraph; dependencies: HostTrustedPackage[] }> {
  const roots = Object.fromEntries(packages.map(row => [row.name, resolveRoot(row)]))
  const nodes = new Map<string, HostProbeNode>()
  const outgoing = new Map<string, Map<string, string>>()
  const declaredIntegrity = new Map<string, string>()
  const dependencies: HostTrustedPackage[] = []
  let edgeCount = 0
  const addNode = (id: string, identity: PackageRow): HostProbeNode => {
    if (typeof id !== 'string' || !probeInstanceId.test(id) || !identity.version || !identity.integrity) return fail('host_contract_probe_dependency_unbound')
    const existing = nodes.get(id)
    if (existing && probeArchiveKey(existing) !== probeArchiveKey(identity)) return fail('host_contract_probe_dependency_conflict')
    if (Object.hasOwn(roots, identity.name) && roots[identity.name] !== id) return fail('host_contract_probe_dependency_conflict')
    const registryKey = JSON.stringify([identity.name, identity.version])
    const integrity = declaredIntegrity.get(registryKey)
    if (integrity && integrity !== identity.integrity) return fail('host_contract_probe_dependency_conflict')
    declaredIntegrity.set(registryKey, identity.integrity)
    if (existing) return existing
    if (nodes.size >= MAX_PROBE_PACKAGES) return fail('host_contract_probe_graph_too_large')
    const node = { id, name: identity.name, version: identity.version, integrity: identity.integrity }
    nodes.set(id, node)
    return node
  }
  for (const row of packages) addNode(roots[row.name], row)

  type Request = { importer: HostProbeNode; dependency: string; version?: string }
  const bind = async (requests: readonly Request[]) => {
    if (requests.length + edgeCount > MAX_PROBE_EDGES) return fail('host_contract_probe_graph_too_large')
    const selected = await mapRegistryRows(requests, async ({ importer, dependency, version }) => {
      if (!probePackageName.test(dependency)) return fail('host_contract_probe_dependency_unbound')
      const identity = await awaitSignal(Promise.resolve().then(() => resolveDependency?.(dependency, importer.name, signal, {
        name: importer.name, version: importer.version, integrity: importer.integrity, instanceId: importer.id,
      })), signal)
      if (!identity || identity.name !== dependency || (version !== undefined && identity.version !== version)
        || !identity.instanceId || !identity.version || !identity.integrity) return fail('host_contract_probe_dependency_unbound')
      return identity
    })
    const newArchives = new Map<string, HostProbeNode>()
    const reached: HostProbeNode[] = []
    for (let index = 0; index < requests.length; index++) {
      const { importer, dependency } = requests[index]
      const identity = selected[index], target = addNode(identity.instanceId!, identity)
      const edges = outgoing.get(importer.id) ?? new Map<string, string>()
      const prior = edges.get(dependency)
      if (prior !== undefined && prior !== target.id) return fail('host_contract_probe_dependency_conflict')
      if (!prior) edgeCount++
      edges.set(dependency, target.id)
      outgoing.set(importer.id, edges)
      const key = probeArchiveKey(target)
      if (!archives.has(key)) newArchives.set(key, target)
      reached.push(target)
    }
    const obtained = await mapRegistryRows([...newArchives.values()], acquire)
    for (const archive of obtained) {
      archives.set(probeArchiveKey(archive.identity), archive)
      dependencies.push(archive.identity)
    }
    return reached
  }

  const extra = await bind(normalized.map(edge => ({
    importer: nodes.get(roots[edge.importer])!, dependency: edge.dependency, version: edge.version,
  })))
  const visited = new Set<string>()
  let layer = [...packages.filter(row => targets.has(row.name)
    || (HOST_CONTRACT_CONSUMERS as readonly string[]).includes(row.name)).map(row => nodes.get(roots[row.name])!), ...extra]
  while (layer.length) {
    const requests: Request[] = []
    for (const importer of layer) {
      if (visited.has(importer.id)) continue
      visited.add(importer.id)
      for (const dependency of requiredProbeDependencies(archives.get(probeArchiveKey(importer))!)) {
        if (requests.length >= MAX_PROBE_EDGES) return fail('host_contract_probe_graph_too_large')
        requests.push({ importer, dependency })
      }
    }
    layer = await bind(requests)
  }
  const edges: HostProbeEdge[] = []
  for (const [from, targets] of outgoing) {
    for (const [dependency, to] of targets) edges.push({ from, dependency, to })
  }
  return {
    graph: { roots, nodes: [...nodes.values()], edges },
    dependencies,
  }
}

/** Exact packaging-only update. The comparison is stricter than program
 * equivalence: the entire registry inventory, including JSON and all JS,
 * must reproduce the baseline after reversing literal internal version pins. */
export function identicalReleaseFiles(row: HostTrustedPackage, manifest: Buffer, baseline: ByteAuditManifest, version: string): boolean {
  const reference = baseline.packages.find(item => item.name === row.name)
  if (!reference || Object.keys(row.modules).length !== Object.keys(reference.modules).length) return false
  if (row.modules['package.json'] !== createHash('sha256').update(manifest).digest('hex')) return false
  if (row.integrity === reference.integrity && row.version === reference.version) {
    return Object.entries(reference.modules).every(([path, digest]) => row.modules[path] === digest)
  }
  if (row.version !== version || reference.version !== baseline.hostVersion
    || !/^@deepseek-ai\/dsh(?:-|$)/.test(row.name) || !parseHostVersion(version)) return false
  for (const [path, digest] of Object.entries(reference.modules)) {
    if (path !== 'package.json' && row.modules[path] !== digest) return false
  }
  const text = manifest.toString('utf8')
  const restored = text.replaceAll(JSON.stringify(version), JSON.stringify(baseline.hostVersion))
  if (createHash('sha256').update(restored).digest('hex') !== reference.modules['package.json']) return false
  const published = JSON.parse(text)
  if (published.version !== version || published.name !== row.name) return false
  published.version = baseline.hostVersion
  for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    for (const [name, value] of Object.entries(published[key] ?? {})) {
      if (value === version && /^@deepseek-ai\/dsh(?:-|$)/.test(name)) published[key][name] = baseline.hostVersion
    }
  }
  return JSON.stringify(published) === JSON.stringify(JSON.parse(restored))
}

export async function acquireHostTrust(rows: readonly PackageRow[], fetcher: typeof fetch = fetch,
  options?: HostTrustAcquisitionOptions): Promise<HostRebindTrust> {
  const packages: HostTrustedPackage[] = [], dependencies: HostTrustedPackage[] = [], archives: ProbeArchive[] = []
  const acquired = new Map<string, AcquiredProbeArchive>()
  const identities = new Map<string, PackageRow>()
  let archiveBytes = 0, projectedBytes = 0
  const duration = AbortSignal.timeout(HOST_TRUST_DURATION_MS)
  const deadline = options?.signal ? AbortSignal.any([options.signal, duration]) : duration
  const request = (url: string, detail: string) => registryRequest(fetcher, url, detail, deadline)
  // Concurrent downloads share one budget. Charge each chunk before retaining it.
  const charge = (size: number) => (archiveBytes += size) <= MAX_PROBE_ARCHIVE_BYTES
  if (rows.length > MAX_PROBE_PACKAGES || new Set(rows.map(row => row.name)).size !== rows.length) return fail('host_contract_probe_graph_too_large')
  // The equivalence baseline follows the acquired launcher version (rc.3 vs
  // rc.2); qualifiedHostTrust re-derives it the same way for validation.
  const baseline = baselineFor(rows)
  const acquire = async (row: PackageRow): Promise<AcquiredProbeArchive> => {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(row.name) || row.name.length > 214
      || !row.version || !parseHostVersion(row.version) || !row.integrity) return fail('host_trust_identity_invalid')
    const metadataDetail = `package ${row.name}@${row.version}: metadata request failed`
    const fetchedMetadata = await request(`https://registry.npmjs.org/${encodeURIComponent(row.name)}/${encodeURIComponent(row.version)}`, metadataDetail)
    const metadata = parseRegistryMetadata(await readBoundedResponse(fetchedMetadata.response, 4 * 1024 * 1024, 'host_trust_registry_metadata_too_large', fetchedMetadata.signal, metadataDetail), metadataDetail)
    if (metadata.name !== row.name || metadata.version !== row.version || metadata.dist?.integrity !== row.integrity) return fail('host_trust_registry_identity_mismatch')
    const url = new URL(metadata.dist?.tarball ?? '')
    if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password) return fail('host_trust_source_untrusted')
    const archiveDetail = `package ${row.name}@${row.version}: archive request failed`
    const archive = await request(url.href, archiveDetail)
    let files: Record<string, Buffer>
    try {
      const bytes = await readBoundedResponse(archive.response, Math.min(64 * 1024 * 1024, MAX_PROBE_ARCHIVE_BYTES - archiveBytes), 'host_contract_probe_archive_budget_exceeded', archive.signal, archiveDetail, charge)
      files = registryArchiveFiles(bytes, row)
      projectedBytes += Object.values(files).reduce((sum, content) => sum + content.length, 0)
      if (projectedBytes > MAX_PROBE_PROJECTED_BYTES) return fail('host_contract_probe_archive_budget_exceeded')
    } catch (error) {
      if (error instanceof HostTrustError) {
        // Package-level context around the sanitized member detail; the
        // acquisition phase (identity/registry/SRI/tar projection) stays visible.
        throw new HostTrustError(error.code, `package ${row.name}@${row.version}${error.detail ? `: ${error.detail}` : ''}`)
      }
      throw error
    }
    return { files, identity: { name: row.name, version: row.version, integrity: row.integrity,
      ...(options?.rootInstance ? { loadingDigest: hostManifestLoadingDigest(files['package.json'].toString('utf8')) } : {}),
      modules: Object.fromEntries(Object.entries(files).map(([file, content]) => [file, createHash('sha256').update(content).digest('hex')])) } }
  }
  const register = ({ files, identity }: Awaited<ReturnType<typeof acquire>>): HostTrustedPackage => {
    archives.push({ name: identity.name, version: identity.version, integrity: identity.integrity, files })
    acquired.set(probeArchiveKey(identity), { files, identity })
    identities.set(identity.name, identity)
    return identity
  }
  for (const result of await mapRegistryRows(rows, acquire)) packages.push(register(result))
  if (!options?.profileRoot) return fail('host_trust_receipt_root_missing')
  const targets: string[] = [], checks: string[] = [], equivalent = new Set<string>()
  const normalizedEdges: NormalizedEdge[] = []
  const reviewedEquivalent = (row: HostTrustedPackage, files: Record<string, Buffer>, allowLockstepRewrite = false): boolean => {
    // A previous release may have reviewed an incompatible API. Only
    // the selected baseline can qualify executable and loading bytes here.
    const manifest = baseline
    const reference = manifest.packages.find(p => p.name === row.name)
    if (!reference) return false
    const referenceDigest = (reference as unknown as { loadingDigest?: string }).loadingDigest
    let loadingDigest = hostManifestLoadingDigest(files['package.json'].toString())
    const launcherVersion = rows.find(packageRow => packageRow.name === '@deepseek-ai/dsh')?.version
    let normalized = false
    const rewritten: string[] = []
    // Official lockstep builds rewrite exact internal DSH dependency and peer
    // versions. Compare that narrowly normalized manifest against a reviewed
    // release, keeping names, all other fields and every executable byte bound.
    // This does not normalize a new range, an external dependency or code.
    if (allowLockstepRewrite && loadingDigest !== referenceDigest && launcherVersion && row.version === launcherVersion) {
      const published = JSON.parse(files['package.json'].toString()) as Record<string, unknown>
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
        const dependencies = published[field]
        if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
        for (const [name, version] of Object.entries(dependencies)) {
          if ((name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) && version === launcherVersion) {
            ;(dependencies as Record<string, unknown>)[name] = manifest.hostVersion
            const optionalPeers = published.peerDependenciesMeta as Record<string, { optional?: boolean }> | undefined
            if (field === 'dependencies' || (field === 'peerDependencies' && !optionalPeers?.[name]?.optional)) rewritten.push(name)
          }
        }
      }
      loadingDigest = hostManifestLoadingDigest(JSON.stringify(published))
      normalized = true
    }
    if (loadingDigest !== referenceDigest) return false
    if (normalized) {
      const currentFiles = Object.keys(row.modules).filter(file => file !== 'package.json').sort()
      const referenceFiles = Object.keys(reference.modules).filter(file => file !== 'package.json').sort()
      if (JSON.stringify(currentFiles) !== JSON.stringify(referenceFiles)) return false
    }
    const modulesOk = Object.entries(reference.modules).filter(([file]) => file !== 'package.json').every(([file, digest]) => {
      if (!files[file]) return false
      if (row.modules[file] === digest) return true
      const programs = (reference as unknown as { programs?: Record<string, string> }).programs
      try { return !!programs?.[file] && hostProgramDigest(files[file].toString('utf8')) === programs[file] } catch { return false }
    })
    if (modulesOk) {
      if (normalized && launcherVersion) for (const dependency of rewritten) normalizedEdges.push({ importer: row.name, dependency, version: launcherVersion })
      return true
    }
    return false
  }
  for (const row of packages) {
    const reference = baseline.packages.find((p) => p.name === row.name)
    if (!reference) return fail('host_trust_identity_invalid')
    const files = archives.find((a) => a.name === row.name)!.files
    const same = reviewedEquivalent(row, files, true)
    if (same) equivalent.add(row.name)
    else targets.push(row.name)
  }
  let graph: HostProbeGraph | undefined
  if (options.rootInstance) {
    // A version-only publication does not make every reverse-referenced
    // UI package a consumer of Guard's host contract. Check the signed
    // lockstep routes separately. The full transitive closure of every real
    // consumer remains mandatory, including all probe-only dependencies.
    const version = packages.find(row => row.name === '@deepseek-ai/dsh')?.version
    const lockstep = options.signedDesktop && version && normalizedEdges.length > 0
      && packages.length === baseline.packages.length && equivalent.size === packages.length
      && packages.every(row => identicalReleaseFiles(row, acquired.get(probeArchiveKey(row))!.files['package.json'], baseline, version))
      ? { headerSha256: options.signedDesktop(normalizedEdges), version, routes: normalizedEdges } : undefined
    const closure = await acquireProbeGraph(packages, new Set(targets), lockstep ? [] : normalizedEdges, options.rootInstance,
      options.dependencyIdentity, deadline, acquire, acquired)
    graph = closure.graph
    if (lockstep) graph.desktopLockstep = lockstep
    dependencies.push(...closure.dependencies)
    // Deduplicate registry bytes, but retain all caller instances separately.
    for (const row of dependencies) {
      const archive = acquired.get(probeArchiveKey(row))!
      archives.push({ name: row.name, version: row.version, integrity: row.integrity, files: archive.files })
    }
    const byInstance = new Map(graph.nodes.map(node => [node.id, node]))
    const outgoing = new Map<string, string[]>()
    for (const edge of graph.edges) {
      const routes = outgoing.get(edge.from) ?? []
      routes.push(edge.to)
      outgoing.set(edge.from, routes)
    }
    const knownEquivalent = new Set(packages.filter(row => equivalent.has(row.name)).map(probeArchiveKey))
    const consumers = new Set<string>(HOST_CONTRACT_CONSUMERS)
    // Compare each concrete graph, even when its archive bytes are reused by
    // another peer instance. Unknown transitive behavior still requires a run.
    const graphEquivalent = (id: string, seen = new Set<string>()): boolean => {
      if (seen.has(id)) return true
      seen.add(id)
      return knownEquivalent.has(probeArchiveKey(byInstance.get(id)!))
        && (outgoing.get(id) ?? []).every(target => graphEquivalent(target, seen))
    }
    for (const node of graph.nodes) {
      if (!consumers.has(node.name) && graph.roots[node.name] !== node.id) continue
      const key = probeArchiveKey(node)
      if (!knownEquivalent.has(key)) {
        if (consumers.has(node.name)) targets.push(node.name)
      } else if (consumers.has(node.name) && !graphEquivalent(node.id)) {
        targets.push(node.name)
        checks.push('reviewed_program_bytes:' + node.name)
      } else checks.push('reviewed_program_equivalence:' + node.name)
    }
  } else {
    // Validate each rewritten edge against the actual importer's installed
    // dependency. Rows outside the critical inventory get their SRI from the
    // registry as well; version strings alone never establish that identity.
    const normalizedIntegrity = new Map<string, string>()
    if (normalizedEdges.length > MAX_PROBE_EDGES) return fail('host_contract_probe_graph_too_large')
    for (const edge of normalizedEdges) {
      const importerIdentity = identities.get(edge.importer)!
      const identity = await awaitSignal(Promise.resolve().then(() => options.dependencyIdentity?.(edge.dependency, edge.importer, deadline, importerIdentity)), deadline)
      if (!identity || identity.name !== edge.dependency || identity.version !== edge.version || !identity.integrity) {
        return fail('host_contract_probe_dependency_unbound')
      }
      const known = identities.get(identity.name)
      if (known && (known.version !== identity.version || known.integrity !== identity.integrity)) return fail('host_contract_probe_dependency_conflict')
      const previous = normalizedIntegrity.get(identity.name)
      if (previous && previous !== identity.integrity) return fail('host_contract_probe_dependency_conflict')
      if (!known && !previous) {
        const detail = `package ${identity.name}@${identity.version}: metadata request failed`
        const fetched = await request(`https://registry.npmjs.org/${encodeURIComponent(identity.name)}/${encodeURIComponent(identity.version)}`, detail)
        const metadata = parseRegistryMetadata(await readBoundedResponse(fetched.response, 4 * 1024 * 1024, 'host_trust_registry_metadata_too_large', fetched.signal, detail), detail)
        if (metadata.name !== identity.name || metadata.version !== identity.version || metadata.dist?.integrity !== identity.integrity) {
          return fail('host_trust_registry_identity_mismatch')
        }
        normalizedIntegrity.set(identity.name, identity.integrity)
      }
    }
    // Follow every consumed adapter's actual installed
    // imports to independently acquired dependency identities; no range/latest
    // selection and no local manifest/SRI assertion establishes provenance.
    const visited = new Set<string>(), queue = [...new Set([...targets, ...packages.filter(p => (HOST_CONTRACT_CONSUMERS as readonly string[]).includes(p.name)).map(p => p.name)])]
    let edges = 0
    while (queue.length) {
      const name = queue.shift()!
      if (visited.has(name)) continue
      visited.add(name)
      if (visited.size > MAX_PROBE_PACKAGES) return fail('host_contract_probe_graph_too_large')
      const archive = archives.find((a) => a.name === name)!
      const manifest = JSON.parse(archive.files['package.json'].toString()) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }
      for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }).filter((dependency) => !manifest.peerDependenciesMeta?.[dependency]?.optional || dependency in (manifest.dependencies ?? {}))) {
        if (++edges > MAX_PROBE_EDGES) return fail('host_contract_probe_graph_too_large')
        if (!identities.has(dependency) && identities.size >= MAX_PROBE_PACKAGES) return fail('host_contract_probe_graph_too_large')
        const importerIdentity = identities.get(name)!
        const identity = await awaitSignal(Promise.resolve().then(() => options.dependencyIdentity?.(dependency, name, deadline, importerIdentity)), deadline)
        if (!identity || identity.name !== dependency || !identity.version || !identity.integrity) return fail('host_contract_probe_dependency_unbound')
        const existing = identities.get(dependency)
        if (existing && (existing.version !== identity.version || existing.integrity !== identity.integrity)) {
          return fail('host_contract_probe_dependency_conflict', `dependency ${dependency} resolves to conflicting identities`)
        }
        if (!existing) {
          if (identities.size >= MAX_PROBE_PACKAGES) return fail('host_contract_probe_graph_too_large')
          dependencies.push(register(await acquire(identity)))
        }
        queue.push(dependency)
      }
    }
    for (const row of dependencies.filter(p => (HOST_CONTRACT_CONSUMERS as readonly string[]).includes(p.name))) {
      if (reviewedEquivalent(row, archives.find(a => a.name === row.name)!.files)) equivalent.add(row.name)
      else targets.push(row.name)
    }
    // Equivalence of an adapter's own old file is not equivalence of its
    // dependency graph. Unknown/changed dependencies are exercised through the
    // consumed adapters in both actual loading lanes and bound in the receipt.
    const graphEquivalent = (name: string, seen = new Set<string>()): boolean => {
      if (seen.has(name)) return true
      seen.add(name)
      if (!equivalent.has(name)) return false
      const archive = archives.find(a => a.name === name)!
      const manifest = JSON.parse(archive.files['package.json'].toString()) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }
      return Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }).filter(n => !manifest.peerDependenciesMeta?.[n]?.optional || n in (manifest.dependencies ?? {})).every(n => graphEquivalent(n, seen))
    }
    for (const row of [...packages, ...dependencies.filter(p => (HOST_CONTRACT_CONSUMERS as readonly string[]).includes(p.name))]) if (equivalent.has(row.name)) {
      if ((HOST_CONTRACT_CONSUMERS as readonly string[]).includes(row.name) && !graphEquivalent(row.name)) {
        targets.push(row.name); checks.push('reviewed_program_bytes:' + row.name)
      } else checks.push('reviewed_program_equivalence:' + row.name)
    }
  }
  const result = targets.length ? runHostContractProbe(archives, [...new Set(targets)], graph) : { schema: HOST_CONTRACT_SCHEMA, checks: [], failures: [] }
  const coreFailure = result.failures.find((code) => code !== 'host_contract_goal_qualification_required')
  if (coreFailure) return fail(coreFailure)
  const optional = result.failures.length ? targets.filter((name) => ['@deepseek-ai/dsh-goal', '@deepseek-ai/dsh-tool-goal'].includes(name)) : []
  const receipt: ContractReceipt = { schema: HOST_CONTRACT_SCHEMA, bindingDigest: bindingDigest(packages, dependencies, graph),
    conditionsDigest: hostNodeConditions().digest, checks: [...checks, ...result.checks].sort(), unqualifiedOptionalPackages: optional.sort(),
    ...(graph ? { graphAuthority: { packages, probeDependencies: dependencies, probeGraph: graph } } : {}) }
  const receiptText = canonical(receipt)
  if (Buffer.byteLength(receiptText) > (graph ? MAX_GRAPH_RECEIPT_BYTES : 256 * 1024)) return fail('host_trust_contract_receipt_invalid')
  const receiptDigest = createHash('sha256').update(receiptText).digest('hex'), path = receiptPath(realpathSync(options.profileRoot), receiptDigest)
  const profile = realpathSync(options.profileRoot)
  for (const parent of [join(profile, '.dsh-completion-guard'), join(profile, '.dsh-completion-guard', 'host-contracts')]) {
    if (existsSync(parent)) {
      if (lstatSync(parent).isSymbolicLink() || !lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) return fail('host_trust_contract_receipt_invalid')
    } else mkdirSync(parent, { mode: 0o700 })
  }
  if (!existsSync(path)) writeFileSync(path, receiptText, { flag: 'wx', mode: 0o600 })
  const trust: HostRebindTrust = { schema: 'dsh-host-registry-trust/v1', source: 'https://registry.npmjs.org/',
    qualification: HOST_CONTRACT_SCHEMA, packages, probeDependencies: dependencies,
    ...(graph ? { binding: graph.desktopLockstep ? 'desktop-lockstep/v1' : 'instance-graph/v1', probeGraph: graph } : {}),
    contract: { schema: HOST_CONTRACT_SCHEMA, bindingDigest: receipt.bindingDigest, receiptDigest, conditionsDigest: receipt.conditionsDigest } }
  return qualifyHostTrust(trust, options.profileRoot)
}
