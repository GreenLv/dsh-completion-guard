import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { activationCanonical, activationDigest, sessionBirthIdentity } from '../src/domain/session-activation.js'
import { bindActivationInventoryPhysical, createActivationSelection, prepareSelectedActivationMigration, scanActivationInventory } from '../src/domain/activation-selection.js'
import { createActivationMigrationReceipt } from '../src/domain/activation-bindings.js'
// Only the standard library is needed. Avoid loading site packages on each
// cold start and allow for slow Python startup on busy Windows runners.
const PROBE_TIMEOUT_MS = 15_000
const ORACLE_TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = 3 * PROBE_TIMEOUT_MS + ORACLE_TIMEOUT_MS + 5_000
it('matches independent Python canonical bytes and SHA-256 for the binding/receipt input family', async () => {
  const probes: string[] = []
  const python = [process.env.DSH_TEST_PYTHON, 'python3', 'python'].filter((name): name is string => Boolean(name)).find(name => {
    const result = spawnSync(name, ['-S', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'], { timeout: PROBE_TIMEOUT_MS })
    probes.push(`${name}: ${result.error?.message ?? `exit=${result.status} signal=${result.signal}`}`)
    return result.status === 0
  })
  expect(python, `Python 3.11+ is required for cross-language conformance; ${probes.join('; ')}`).toBeTruthy()
  const identity = sessionBirthIdentity({ version: 4, id: '会话-Ω', createdAt: Number.MAX_SAFE_INTEGER, isSeeded: true,
    parentSession: 'parent', origin: 'subagent', delegationDepth: 2 }, 17)
  const receipt = createActivationMigrationReceipt([{ identity, mode: 'opt-in', cohort: 'old-中文' }],
    { source: '1'.repeat(64), '\uE000': '2'.repeat(64), '😀': '3'.repeat(64) })
  const header = { version: 4, id: 'selected-中文', createdAt: 7, isSeeded: false }
  const snapshot = await scanActivationInventory({ list: async () => [{ header, revision: 'rev-😀' }],
    open: async () => ({ header, inheritedEventCount: 0, close: async () => {} }), stat: async () => ({ header, revision: 'rev-😀' }) }, () => false)
  const physicalSnapshot = bindActivationInventoryPhysical(snapshot, 'a'.repeat(64))
  const selection = createActivationSelection(physicalSnapshot, [header.id])
  const selectedReceipt = prepareSelectedActivationMigration(physicalSnapshot, selection, { schema: 'dsh-activation-prior-modes/v1',
    previousPackage: { name: 'dsh-completion-guard', version: '0.8.4', sha256: '5'.repeat(64) }, sourceSha256: '6'.repeat(64),
    cohorts: [{ name: '旧来源', mode: 'opt-in', sessionIds: [header.id] }] }).receipt!
  const physicalReceipt = createActivationMigrationReceipt(selectedReceipt.entries, { ...selectedReceipt.inputs, physical_inventory: 'a'.repeat(64) })
  const vectors = [identity, receipt, snapshot, physicalSnapshot, selection, selectedReceipt, physicalReceipt, { schema: 'dsh-session-activation/v1', identity, initialMode: 'always',
    source: 'fresh_creation', provenanceSha256: '4'.repeat(64) }]
  // Sort UTF-16 code units independently, matching JSON object-key order for
  // non-BMP names too. This input family has safe integers, not JSON floats.
  const oracle = `import sys,json,hashlib
values=json.loads(sys.stdin.buffer.read().decode('utf-8'))
def canonical(value):
 if isinstance(value,dict):
  return '{'+','.join(json.dumps(k,ensure_ascii=False)+':'+canonical(value[k]) for k in sorted(value,key=lambda k:k.encode('utf-16-be','surrogatepass')))+'}'
 if isinstance(value,list): return '['+','.join(canonical(v) for v in value)+']'
 return json.dumps(value,ensure_ascii=False,separators=(',',':'),allow_nan=False)
sys.stdout.buffer.write(json.dumps([{'canonical':canonical(v),'sha256':hashlib.sha256(canonical(v).encode('utf-8')).hexdigest()} for v in values],ensure_ascii=False).encode('utf-8'))`
  // Exercise non-UTF-8 Python text streams too: the oracle transports explicit
  // UTF-8 bytes in both directions, independent of the host locale.
  const result = spawnSync(python!, ['-S', '-c', oracle], { input: JSON.stringify(vectors), encoding: 'utf8',
    timeout: ORACLE_TIMEOUT_MS, env: { ...process.env, PYTHONIOENCODING: 'cp1252:surrogateescape' } })
  expect(result.error, `Python oracle failed: ${result.error?.message ?? result.signal}`).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual(vectors.map(value => ({ canonical: activationCanonical(value), sha256: activationDigest(value) })))
}, TEST_TIMEOUT_MS)
