import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { deriveItemDiagnosis } from '../domain/diagnostics.js'
import { migrationReport } from '../domain/migration.js'
import { normalizeReleaseContract, releaseCoverage, RELEASE_OPERATION_SURFACES, RELEASE_OPERATIONS } from '../domain/release.js'
import { currentV6Feedback, sourceItemForCoreRequirement } from '../domain/v6-feedback.js'
import type { ReleaseContract } from '../domain/release.js'
import type { GuardProjection } from '../domain/types.js'

function contractTerms(contract: ReleaseContract): string {
  return JSON.stringify([contract.candidate, contract.operations, contract.readinessRefs, contract.closureCertRef, contract.expiresAtEpochMs])
}

function inFlight(projection: GuardProjection, contractId?: string) {
  const closed = new Set(projection.releaseSettlements.filter(row =>
    row.outcome === 'settled' || row.outcome === 'not_effected').map(row => row.callId))
  return projection.releaseReservations.filter(row => (contractId === undefined || row.contractId === contractId) && !closed.has(row.callId))
}

function pendingCount(projection: GuardProjection): number {
  return [...projection.items.values()].filter((item) => item.status === 'pending').length
}

/**
 * The release surface. Adoption is deliberately NOT performed here: the
 * derivation adopts a contract only from the durable root `command/run` for
 * `/context-guard release adopt <json>`, so the command handler's job is to
 * report the resulting state (and to explain what is not protectable), never
 * to grant authority itself.
 */
function releaseResponse(projection: GuardProjection, rawInput: string): { kind: 'success' | 'error'; text: string } {
  if (projection.releaseStateDamaged) return {
    kind: 'error', text: JSON.stringify({ state_damaged: true, diagnostics: projection.releaseDiagnostics,
      message: 'Context Guard cannot verify the release ledger. Release operations remain unavailable.' }),
  }
  const rest = rawInput.trim().slice('release'.length).trim()
  const [verb] = rest.split(/\s+/, 1)
  if (verb === 'adopt') {
    // Adoption AUTHORITY comes only from the durable root `command/run` that
    // the derivation reads; this handler validates the same payload and reports
    // exactly what was adopted, so the visible result can never disagree with
    // the permission state that will actually apply.
    const payload = rest.slice('adopt'.length).trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return { kind: 'error', text: 'Context Guard release adopt: the contract must be one JSON object.' }
    }
    const normalized = normalizeReleaseContract(parsed, { seq: -1, digest: '' })
    if (!normalized.contract) {
      return { kind: 'error', text: `Context Guard release adopt rejected: ${normalized.errors.join(', ')}` }
    }
    const contract = normalized.contract
    const adopted = projection.releaseContracts.find(entry => entry.contractId === contract.contractId)
    if (!adopted || adopted.revokedAtSeq !== undefined || contractTerms(adopted) !== contractTerms(contract)) {
      return { kind: 'error', text: 'No active contract matches this request. Check /context-guard release status for a conflicting or revoked ID.' }
    }
    return { kind: 'success', text: JSON.stringify({
      status: 'adopted',
      contract_id: adopted.contractId,
      candidate: adopted.candidate,
      operations: releaseCoverage(adopted),
      readiness_refs: adopted.readinessRefs,
      closure_cert_ref: adopted.closureCertRef ?? null,
      expires_at_epoch_ms: adopted.expiresAtEpochMs ?? null,
      note: 'The contract becomes authoritative from the durable root command that carried it. It grants no authority in this process.',
    }) }
  }
  if (verb === 'revoke') {
    const contractId = rest.slice('revoke'.length).trim()
    if (!contractId) return { kind: 'error', text: 'Usage: /context-guard release revoke <contract_id>' }
    const contract = projection.releaseContracts.find((entry) => entry.contractId === contractId)
    if (!contract) return { kind: 'error', text: `Context Guard release revoke: unknown contract ${contractId}` }
    if (contract.revokedAtSeq === undefined) return { kind: 'error', text: 'Context Guard could not confirm revocation.' }
    return { kind: 'success', text: JSON.stringify({
      status: 'revoked',
      contract_id: contractId,
      revoked_at_seq: contract.revokedAtSeq ?? null,
      in_flight: inFlight(projection, contractId).map(({ operation, callId }) => ({ operation, call_id: callId })),
      note: 'Revocation is recorded durably and keeps the audit trail. It denies the next effect; an operation already in flight still needs its trusted readback to be reconciled.',
    }) }
  }
  if (verb !== '' && verb !== 'status') {
    return {
      kind: 'error',
      text: 'Usage: /context-guard release status | release adopt <json contract> | release revoke <contract_id>. '
        + 'Adoption and revocation are recorded from this command itself; they never grant authority in-process.',
    }
  }
  const contracts = projection.releaseContracts.map((contract) => ({
    contract_id: contract.contractId,
    adopted_at_seq: contract.adoptedBy.seq,
    revoked_at_seq: contract.revokedAtSeq ?? null,
    candidate: contract.candidate,
    readiness_refs: contract.readinessRefs,
    closure_cert_ref: contract.closureCertRef ?? null,
    operations: releaseCoverage(contract),
    expires_at_epoch_ms: contract.expiresAtEpochMs ?? null,
    consumed_operations: projection.releaseSettlements
      .filter((settlement) => settlement.contractId === contract.contractId && settlement.outcome === 'settled')
      .map((settlement) => settlement.operation),
    in_flight: inFlight(projection, contract.contractId).map(({ operation, callId, startedAtSeq, ledgerPosition }) => ({ operation, call_id: callId,
        ...(ledgerPosition === undefined ? { started_at_seq: startedAtSeq }
          : { record_position: { channel: 'private_ledger', position: ledgerPosition } }) })),
    settlements: projection.releaseSettlements
      .filter((settlement) => settlement.contractId === contract.contractId)
      .map(({ operation, callId, outcome, readback, settledAtSeq, ledgerPosition }) => ({ operation, call_id: callId, outcome, readback,
        ...(ledgerPosition === undefined ? { settled_at_seq: settledAtSeq }
          : { record_position: { channel: 'private_ledger', position: ledgerPosition } }) })),
  }))
  return {
    kind: 'success',
    text: JSON.stringify({
      profile_applicable: projection.policy === 'release' || contracts.length > 0,
      policy: projection.policy,
      state_damaged: projection.releaseStateDamaged,
      adopted_contracts: contracts,
      // The coverage table is machine-readable: an operation with no
      // Guard-owned execution surface is refused before any effect, and the
      // operator is never told to fall back to a plain shell command.
      coverage_surface: RELEASE_OPERATIONS.map((operation) => ({ operation, ...RELEASE_OPERATION_SURFACES[operation] })),
      diagnostics: projection.releaseDiagnostics,
      note: 'A release is never implicit: only an explicit root adoption creates a contract, and only operations with a Guard execution surface can be protected.',
    }),
  }
}

type Invocation = Parameters<CommandDefinition['handler']>[0]
type Reply = { kind: 'success' | 'error'; text: string }

export function createContextGuardCommand(
  projectionFor: (agent: Agent) => GuardProjection,
  setEnabled: (agent: Agent, enabled: boolean) => void,
  clearContract: (agent: Agent) => void,
  lifecycleFor?: (agent: Agent) => 'armed' | 'active' | 'disabled',
  readCurrent?: (invocation: Invocation, reply: (seq: number) => Reply) => Promise<Reply>,
): CommandDefinition {
  const reply = ({ agent, rawInput }: Invocation, seq?: number): Reply => {
    const projection = projectionFor(agent)
    const [subcommand] = rawInput.trim().split(/\s+/, 1)
    const resolved = subcommand || 'status'
    if (resolved === 'on' || resolved === 'off') {
      const enabled = resolved === 'on'
      if (seq === undefined) setEnabled(agent, enabled)
      else if (projection.enabled !== enabled) return { kind: 'error', text: 'Context Guard could not verify the new mode.' }
      return { kind: 'success', text: enabled ? 'Context Guard enabled.' : 'Context Guard disabled; history retained.' }
    }
    if (resolved === 'clear') {
      const before = pendingCount(projection)
      if (seq === undefined) clearContract(agent)
      const after = seq === undefined ? pendingCount(projectionFor(agent)) : before
      const cleared = seq === undefined ? before - after : projection.clearReceipts?.get(seq)?.itemIds.size
      if (cleared === undefined) return { kind: 'error', text: 'Context Guard could not verify the cleared requirements.' }
      return {
        kind: 'success',
        text: `Context Guard contract cleared: ${cleared} requirement/acceptance item(s) superseded; ${after} pending remain (prohibitions retained).`,
      }
    }
    if (resolved === 'release') return releaseResponse(projection, rawInput)
    if (resolved === 'migration') return { kind: 'success', text: JSON.stringify(migrationReport(projection)) }
    if (resolved !== 'status' && resolved !== 'diagnose') {
      return { kind: 'error', text: 'Usage: /context-guard on|off|clear|status|diagnose|migration|release status|release adopt <json>|release revoke <id>' }
    }
    const passed = [...projection.items.values()].filter((item) => item.status === 'passed').length
    // 0.6.2 D062-01: the status split follows the shared capability remedy,
    // so a capability this build simply lacks is never reported as a user
    // input gap. Historical uncertified items stay visible; the guard never
    // shrinks the certification scope.
    let certifiable_missing_evidence = 0
    let unsupported = 0
    let input_required = 0
    let capability_limited = 0
    const reason_classes: Record<string, number> = {}
    const feedback = projection.enabled && projection.currentUnitId ? currentV6Feedback(projection) : undefined
    const pending = feedback && feedback.status !== 'unknown'
      ? feedback.openIds.map(id => sourceItemForCoreRequirement(projection, id)?.item)
      : [...projection.items.values()].filter(item => item.status === 'pending')
    for (const item of pending) {
      if (!item) { unsupported += 1; continue }
      const diagnosis = deriveItemDiagnosis(projection, item)
      reason_classes[diagnosis.reason_class] = (reason_classes[diagnosis.reason_class] ?? 0) + 1
      switch (diagnosis.capability.remedy) {
        case 'collect_evidence': certifiable_missing_evidence += 1; break
        case 'supply_target':
        case 'await_root_input': input_required += 1; break
        case 'fresh_root_instruction':
        case 'restore_host': capability_limited += 1; break
        default: unsupported += 1
      }
    }
    const migration = migrationReport(projection)
    const response = {
      enabled: projection.enabled,
      // Startup lifecycle: armed = waiting for the first real root input;
      // never a certification fact.
      lifecycle: lifecycleFor?.(agent) ?? (projection.enabled ? 'active' : 'disabled'),
      policy: projection.policy,
      epoch: projection.epoch,
      contract_revision: projection.contractRevision,
      pending: pending.length,
      passed,
      diagnosis: { certified: passed, certifiable_missing_evidence, input_required, capability_limited, unsupported, reason_classes },
      evidence: projection.evidence.size,
      integrity: projection.integrity,
      last_source_seq: seq ?? projection.lastObservedSourceSeq,
      migration: {
        rule_mode: migration.ruleMode,
        certificate_version: migration.certificateVersion,
        unit_closure: migration.unitClosure,
        legacy_open_items: migration.legacyItemIds.length,
      },
      release: {
        policy: projection.policy,
        state_damaged: projection.releaseStateDamaged,
        adopted_contracts: projection.releaseContracts.length,
        in_flight: inFlight(projection).length,
        applicable: projection.policy === 'release' || projection.releaseContracts.length > 0,
      },
    }
    return { kind: 'success', text: JSON.stringify(response) }
  }
  return {
    name: 'context-guard',
    description: 'Enable, disable, clear, inspect, diagnose, or manage the explicit release contract for this session.',
    recordInput: true,
    input: { hint: 'on|off|clear|status|diagnose|migration|release status|release adopt <json>|release revoke <id>' },
    handler: invocation => readCurrent ? readCurrent(invocation, seq => reply(invocation, seq)) : reply(invocation),
  }
}
