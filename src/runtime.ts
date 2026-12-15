import type { DerivedEnvelope } from './domain/types.js'
import { ownedJobLifecycle } from './domain/job-lifecycle.js'
import './message-source.js'
import { privateStorageToolDenial } from './domain/private-storage-guard.js'
import { resolveActivationBindingsRoot, resolveSessionActivation, readActivationBinding } from './domain/activation-bindings.js'
import { sessionBirthIdentity, type SessionActivationRead } from './domain/session-activation.js'
import { evaluateActiveHostLock, evaluateConfiguredHostLock } from './domain/host-resolver.js'
import { JobId } from '@deepseek-ai/dsh-jobs'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { createRebindTool } from './tools/rebind.js'
import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from './domain/digest.js'
import {
  createProjection,
  type BoundaryDisposition,
  type BoundaryQualificationKind,
  type GuardBoundary,
  type GuardProjection,
} from './domain/types.js'
import { CONTROL_RECORD_PREFIX, isRootPauseRequest, latestRootInstruction, NO_PROGRESS_RECORD_PREFIX, progressFingerprint } from './domain/stop-policy.js'
import { deriveProjection, PROTOCOL_V6_NOTICE } from './domain/derive.js'
import { projectSessionCoreV2 } from './core-v2/session.js'
import { itemHoldsExecutionAuthority } from './domain/semantics.js'
import { claimedBatchHasRealRootInput, lifecyclePhase, previewFirstStepInjection, type LifecyclePhase } from './domain/lifecycle.js'
import { goalCompletionDenial } from './domain/goal-gate.js'
import { decideTurnBoundary } from './domain/stop-policy.js'
import { recoveryDigest, renderRecoveryPacket, recoveryTitle, type RecoveryCause } from './domain/recovery.js'
import { currentV6Feedback } from './domain/v6-feedback.js'
import { createCheckpointTool } from './tools/checkpoint.js'
import { createBoundaryTool } from './tools/boundary.js'
import { createPrepareTool } from './tools/prepare.js'
import { createInterpretTool } from './tools/interpret.js'
import { createReleaseTool } from './tools/release.js'
import { createNativeFileObserver, createNativeGitObserver, createTestReadinessObserver } from './tools/observe.js'
import { GIT_COMMAND_TEMPLATES, type GitAdapterAction } from './domain/git-adapter.js'
import {
  createActionTool,
  createEvidenceTool,
  type EvidenceToolRoots,
  type MutationAuthorizationDecision,
  type MutationAuthorizationRequest,
} from './tools/evidence.js'
import {
  createExternalOperationTool,
  type ExternalOperationCapability,
  type ExternalOperationSnapshot,
} from './tools/external-operation.js'
import {
  BOUNDARY_RECORD_PREFIX,
  effectuateBoundary,
  isCurrentAcceptedBoundary,
  qualifyBoundary,
  type GoalActivationState,
  type GoalBoundaryAccess,
} from './domain/boundary.js'
import {
  bindLiveGoalCapability,
  DEFAULT_HOST_LOCK,
  evaluateExternalWaitCapability,
  evaluateHostCapability,
  type HostCapabilityEvaluation,
  type HostLockEvaluation,
} from './domain/host-lock.js'
import { requestedTargetAuthorizesMutation, requestedTargetMatchesResolved, type StatefulAction } from './domain/protocol-manifest.js'
import { actionHasAdapter, evaluateCompatibility } from './domain/compatibility.js'
import {
  readbackSettlesContract, releaseContractFor, releasePreEffectDecision, reservationFor,
  type ReleaseSettlement,
} from './domain/release.js'
import { createContextGuardCommand } from './commands/context-guard.js'
import { resolveConfig, type ResolvedConfig } from './config.js'
import { auditedDefaultWorkdirProvider, auditedForegroundRenderers, revalidateDesktopCoreLock } from './domain/host-resolver.js'
import { createHostAuditSession, type HostAuditSession } from './domain/host-audit-session.js'
import { SessionApiError, snapshotSessionEvents } from './domain/session-events.js'
import { cwdEpochsFromEvents, effectiveCwdStateAt, isDirectoryChangeEvent } from './domain/cwd-timeline.js'
import { captureHostWorkdir, HOST_WORKDIR_PREFIX, sourcedNamedTestRoot } from './domain/host-workdir.js'
import { resolveAuditedRef } from './tools/evidence.js'
import { SESSION_FORMAT_VERSION as SUPPORTED_SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { appendPrivateLedger, applyPrivateLedger, hasPrivateRestartIntent, initializePrivateLedger, privateLedgerContractDigest,
  privateLedgerTargetDigest, readPrivateLedger, resolvePrivateLedgerRoot,
  type PrivateLedgerSnapshot } from './domain/private-ledger.js'

export const name = 'context-guard'
// Native readback and test-readiness tools require the host filesystem. Cordis
// refuses a service property read that was not declared in `inject`; without
// this declaration, session-start aborted halfway through tool registration.
export const inject = ['sessions', 'commands', 'fs'] as const

/**
 * GuardRuntime
 *
 * Context Guard derives all of its state from DSH-native session events
 * (`command/run`, `user/message`, `tool/call`, `tool/result`,
 * `compaction/summary`) and never appends custom event types, which the
 * persistence layer of the current harness would refuse to reload.
 */
export interface GuardRuntime {
  readonly projection: GuardProjection
  readonly replayedEvents?: readonly DerivedEnvelope[]
  /** Inspect the flushed status invocation. A query never advances the replay
   * watermark used for effects, certificates or stop decisions. */
  inspectStatus?: () => DerivedEnvelope | undefined
  readonly session: Session
  /** Startup lifecycle: armed (waiting for the first real root input), active, or disabled. */
  readonly initialActivation?: 'opt-in' | 'always'
  readonly lifecycle: LifecyclePhase
  /** The durable log already carries the 0.5 first-step protocol boundary. */
  readonly protocolV4Present: boolean
  /** The durable log already carries the 0.6 first-step protocol boundary. */
  readonly protocolV5Present: boolean
  readonly protocolV6Present?: boolean
  sync(_options?: RuntimeSyncOptions): void
  setEnabled(_enabled: boolean): void
  setDurability(confirmed: boolean): void
  markRecoveryNeeded(cause?: RecoveryCause): void
  consumeRecovery(): boolean
  /**
   * Why recovery is currently armed, recorded where the arm happened so the
   * injected title can name the real trigger. Empty when armed without an
   * auditable cause; the neutral title never fabricates compaction or resume
   * (DSH-RF-02). Cleared by {@link consumeRecovery}.
   */
  readonly recoveryCauses?: readonly string[]
  /**
   * Runs one bounded authorization entry — typically a single tool execution
   * that consults more than one host-lock gate (capability check, mutation
   * authorization, release pre-effect). Each entry has its own async context,
   * so concurrent entries of the same agent never share a result. Inside one
   * entry, fresh validations are shared only within a synchronous stretch:
   * the first request validates and later gates in the same stretch reuse it,
   * while any gate that runs after an await — after the entry's async
   * read-only preparation — triggers a fresh validation of its own. No
   * pre-await audit therefore ever authorizes a post-await effect. The final
   * effect still runs only after a gate decision that rested on a validation
   * taken with no await between it and the decision, and an unsupported,
   * drifted or failed result denies every gate it feeds, exactly as a
   * per-gate validation would.
   */
  runHostLockEntry<T>(_operation: () => Promise<T> | T): Promise<T>
}

export type RuntimeHostCapabilityEvaluator = (action: StatefulAction) => HostCapabilityEvaluation

/**
 * Options for one projection refresh. Projection rebuilds never rescan the
 * host graph on their own: they consume the host-lock result that was passed
 * in or that a previous refresh produced. `revalidateHostLock` requests this
 * entry's own full validation first, and only security-sensitive entries —
 * mutation authorization, release pre-effect, Goal/Stop boundary decisions,
 * completion certificates, trusted workdir evidence — may do that. A pending,
 * drifted or failed validation is refused by the same fail-closed codes as
 * before; nothing here turns an unfinished audit into a `supported` verdict.
 */
export interface RuntimeSyncOptions {
  revalidateHostLock?: boolean
}

/**
 * Bind an explicit mutation to one live root-owned contract item. Resolution
 * evidence is intentionally not authority: every effect rechecks the current
 * projection immediately before any command, HTTP request, or durable intent.
 */
export function authorizeMutationFromProjection(
  projection: GuardProjection,
  request: MutationAuthorizationRequest,
): MutationAuthorizationDecision {
  if (!projection.enabled) return { status: 'denied', reasonCode: 'mutation_guard_disabled' }
  if (projection.integrity !== 'valid') return { status: 'denied', reasonCode: 'mutation_integrity_unavailable' }
  if (projection.hostStatus !== 'supported') return { status: 'denied', reasonCode: 'mutation_host_lock_unavailable' }
  // A non-local or unknown execution host cannot authorize a local protected
  // mutation. The next local workspace-root selection clears this state.
  if (projection.cwdHost !== undefined) return { status: 'denied', reasonCode: 'mutation_execution_host_unavailable' }
  const item = projection.items.get(request.contractItemId)
  if (!item) return { status: 'denied', reasonCode: 'mutation_contract_item_missing' }
  if (!Number.isSafeInteger(request.contractItemRevision) || item.revision !== request.contractItemRevision) {
    return { status: 'denied', reasonCode: 'mutation_contract_item_revision_mismatch' }
  }
  if (item.status !== 'pending') return { status: 'denied', reasonCode: 'mutation_contract_item_not_pending' }
  // 0.6.3 K3: the SAME judgement `context_guard_prepare` renders is evaluated
  // here before any effect, so preparation and execution cannot disagree about
  // an item/action/target combination. The mutation denial codes below stay the
  // historical names the execution lane already reports; the shared verdict
  // only decides whether the assumption is even the item's own.
  const compatibility = evaluateCompatibility({
    action: request.action,
    itemAction: item.semanticAction ?? 'generic_run',
    itemRevision: request.contractItemRevision,
    currentRevision: item.revision,
    itemKind: item.kind,
    itemStatus: item.status,
    authority: item.authority,
    legacyFlags: item.legacyFlags,
    authorityDisposition: item.authorityDisposition,
    waitAuthorization: item.waitAuthorization,
    reboundFrom: item.reboundFrom,
    originalAuthority: item.reboundFrom
      ? (() => {
          const original = projection.items.get(item.reboundFrom.itemId)
          return original ? { semanticAction: original.semanticAction, requestedTarget: original.requestedTarget } : undefined
        })()
      : undefined,
    targetCaptureStatus: item.targetCaptureStatus,
    targetSourceKind: item.targetSource?.kind,
    requestedTarget: item.requestedTarget,
    adapterSupported: actionHasAdapter(request.action),
  }, (requested, resolved) => requestedTargetMatchesResolved(request.action, requested, resolved))
  if (compatibility.status === 'incompatible') {
    return compatibility.reasonCodes.includes('action_not_compatible_with_item')
      ? { status: 'denied', reasonCode: 'mutation_semantic_action_mismatch' }
      : { status: 'denied', reasonCode: 'rebind_does_not_authorize_mutation' }
  }
  // A root instruction that reserves the action for its own later confirmation
  // withholds execution authority: the obligation stays recorded and open, but
  // the mutation is refused until the root actually releases the wait. This is
  // checked before the target comparison so the refusal is reported for the
  // condition that caused it rather than as a target mismatch.
  if (item.authorityDisposition === 'conditional_wait' || item.waitAuthorization) {
    return {
      status: 'denied',
      reasonCode: item.authorityDisposition === 'conditional_wait'
        ? 'mutation_awaiting_root_condition'
        : 'mutation_awaiting_root_wait',
    }
  }
  if (item.authorityDisposition === 'human_actor') return { status: 'denied', reasonCode: 'mutation_human_executor' }
  if (item.kind !== 'requirement' || item.verification.enforced !== true) {
    return { status: 'denied', reasonCode: 'mutation_contract_item_not_authorizing' }
  }
  if (item.authority !== 'root_instruction' && item.authority !== 'root_adoption') {
    return { status: 'denied', reasonCode: 'mutation_root_authority_unavailable' }
  }
  if (item.legacyFlags?.length) return { status: 'denied', reasonCode: 'mutation_legacy_rebind_required' }
  if (item.reboundFrom) {
    const original = projection.items.get(item.reboundFrom.itemId)
    // A replacement retaining the original source may only use the original
    // action and target authority. A later root clarification keeps its own
    // independent source and was already authorizing before mapping.
    if (original?.sourceMessageId === item.sourceMessageId
      && (original.semanticAction !== request.action
        || !requestedTargetAuthorizesMutation(request.action, original.requestedTarget, request.resolvedTarget))) {
      return { status: 'denied', reasonCode: 'rebind_does_not_authorize_mutation' }
    }
  }
  if (item.semanticAction !== request.action) return { status: 'denied', reasonCode: 'mutation_semantic_action_mismatch' }
  if (item.targetCaptureStatus !== 'resolved') return { status: 'denied', reasonCode: 'mutation_target_clarification_required' }
  // 0.6.3 K2: the session's own working directory is environment context, never
  // a root selection. An obligation left on that default is refused explicitly
  // so the refusal names the real gap instead of looking like a target
  // mismatch, and so a caller cannot read the environment as authorization.
  if (item.targetSource?.kind === 'environment_default') {
    return { status: 'denied', reasonCode: 'mutation_target_environment_default' }
  }
  // A bounded file choice (C07) may land inside a directory the user picked
  // through a trusted host question in the same unit: the answer is root
  // authority from an audited tool source, recorded separately from sandbox
  // approvals. Any other target mismatch stays denied.
  const boundedAuthorized = (scope: unknown): boolean =>
    requestedTargetAuthorizesMutation(request.action, { ...item.requestedTarget, scope } as typeof item.requestedTarget, request.resolvedTarget)
  const selectionAuthorized = projection.trustedSelections.some((selection) =>
    selection.kind === 'directory'
    && typeof item.requestedTarget?.artifact_type === 'string'
    && item.unitId !== undefined
    && boundedAuthorized(selection.selected))
  if (!requestedTargetAuthorizesMutation(request.action, item.requestedTarget, request.resolvedTarget) && !selectionAuthorized) {
    return { status: 'denied', reasonCode: 'mutation_requested_target_mismatch' }
  }
  const conflictingProhibition = [...projection.items.values()].some((candidate) => (
    candidate.status === 'pending'
    && candidate.kind === 'prohibition'
    && (candidate.authority === 'root_instruction' || candidate.authority === 'root_adoption')
    && !candidate.legacyFlags?.length
    && candidate.semanticAction === request.action
    // A prohibition is a deny constraint, not positive authority: captured
    // identity fields may be partial, but each must match this resolution.
    && requestedTargetMatchesResolved(request.action, candidate.requestedTarget, request.resolvedTarget)
  ))
  if (conflictingProhibition) {
    return { status: 'denied', reasonCode: 'mutation_conflicting_prohibition' }
  }
  // Last resort before authorizing (review 9): an explanation whose sentence
  // mentions an action is not authority, because the action may be exactly what
  // the root asked to have explained — the absence of a protection pattern is
  // never proof that it left that scope. A question is barred for the same
  // reason. An `unresolved` clause that is NOT an explanation's scope keeps the
  // behaviour it always had, so an unrecognised instruction form is still
  // evaluated on its action and target. Every earlier refusal keeps reporting the
  // reason it always did.
  if (!itemHoldsExecutionAuthority(item)) {
    return { status: 'denied', reasonCode: 'mutation_item_not_executable' }
  }
  return { status: 'authorized', reasonCode: 'mutation_root_contract_authorized' }
}

export const PROTOCOL_CORRECTION_NOTICE = 'Context Guard protocol correction: root-authorized work remains pending; continue with tools or obtain a typed boundary.'

export interface RuntimeTurnStoppingAccess {
  flush(): Promise<boolean>
  goalAccess?: GoalBoundaryAccess
  /**
   * The host's own pause entry. Routing a real user's pause request here is not
   * impersonating a human: the human asked, and this is the lifecycle call that
   * carries their request. Guard never resumes through it — re-arming stays a
   * human action.
   */
  pauseAccess?: {
    pause(ref: { id: string; revision: number }): Promise<GoalActivationState | undefined>
    get(): Promise<GoalActivationState | undefined>
  }
  hostSupported: boolean
  externalWaitCapability?: ExternalOperationCapability
  /**
   * Read AFTER this entry's own fresh host validation: the runtime's recorded
   * lock is current by then, so the jobs capability reflects the validated
   * graph rather than the value captured before the flush.
   */
  refreshExternalWaitCapability?: () => ExternalOperationCapability | undefined
  readExternalOperation(id: string): ExternalOperationSnapshot | undefined
}


/**
 * Establish a Guard-owned boundary as a durable producer notice. V4 Stop hooks
 * run outside tool steps, so replay requalifies the notice request and verifies
 * its candidate digest instead of inventing a tool call/result envelope.
 *
 * Returns the boundary only after the durable flush succeeded. A failed flush
 * reports the failure instead of a boundary, because an unflushed record must
 * never be read back as an established boundary.
 */
async function establishBoundary(
  agent: Agent,
  runtime: GuardRuntime,
  flush: () => Promise<boolean>,
  request: { disposition: BoundaryDisposition; qualificationKind: BoundaryQualificationKind; qualificationIds: string[] },
): Promise<{ boundary?: GuardBoundary; reasonCode: string }> {
  const projection = runtime.projection
  const candidate = qualifyBoundary(projection, request)
  if (candidate.persistedResult !== 'accepted') return { reasonCode: candidate.reasonCode }
  const session = agent.session as unknown as {
    seq: number
    append: (type: string, data: unknown, options?: unknown) => unknown
  }
  // A Stop hook is outside a tool step. V4 forbids invented tool/call
  // envelopes; persist a producer-owned notice and revalidate it on replay.
  session.append('user/message', pluginNoticeMessage(
    `${BOUNDARY_RECORD_PREFIX}${JSON.stringify({ request, candidate_sha256: candidate.candidateSha256 })}`,
    'recording a qualified stop boundary',
  ), { surfaceOp: 'append' })
  let durable = false
  try {
    durable = await flush()
  } catch {
    durable = false
  }
  runtime.setDurability(durable)
  runtime.sync()
  if (!durable) return { reasonCode: 'boundary_flush_failed' }
  return { boundary: candidate, reasonCode: candidate.reasonCode }
}

/**
 * Effectuate a boundary Guard established in this turn, with the Goal revision
 * re-checked at the moment of the side effect.
 *
 * The progress fingerprint deliberately ignores the Goal revision, because an
 * edited Goal text is not progress. That is a statement about *detecting*
 * progress, not permission to act on a stale reference: before disarming, the
 * boundary's own Goal identity and revision are compared with the live readback,
 * so a Goal that changed under the boundary is refused rather than disarmed.
 */
async function effectuateOwnBoundary(
  runtime: GuardRuntime,
  boundary: GuardBoundary,
  access: RuntimeTurnStoppingAccess,
): Promise<string> {
  const goalAccess = access.goalAccess ?? { get: async () => undefined, disarm: async () => undefined }
  const recorded = boundary.goalRef
  const effect = await effectuateBoundary(boundary, {
    ...goalAccess,
    requalify: async () => {
      const live = await goalAccess.get()
      if (!live || !recorded) return false
      return live.id === recorded.id && live.revision === recorded.revision && live.activation === 'armed'
    },
  })
  if (effect.resumeRequired) {
    runtime.projection.integrity = 'unknown'
    runtime.projection.integrityViolations.push(effect.reasonCode)
  }
  return effect.reasonCode
}

const PAUSE_UNCONFIRMED = 'Context Guard could not confirm the pause. The Goal may continue. Check the current Goal and use Pause in DSH.'
// The Session owns the sequence namespace. Keep only the latest attempt while
// awaiting the host. Durable replay is governed by the Goal transition itself.
const pauseAttempts = new WeakMap<Session, number>()

function replayEvents(runtime: GuardRuntime, agent: Agent): readonly DerivedEnvelope[] {
  if (runtime.replayedEvents) return runtime.replayedEvents
  try { return snapshotSessionEvents(agent.session) as DerivedEnvelope[] } catch { return [] }
}

function pauseTarget(events: readonly DerivedEnvelope[], seq: number, session: Session) {
  if (isDelegatedSession(session) || seq < session.inheritedEventCount) return
  if (events[seq]?.seq !== seq || events.length !== session.seq) return
  const message = events[seq]?.data as { content?: Array<{ type: string }> } | undefined
  if (!isRootPauseRequest(latestRootInstruction([events[seq]!])?.text ?? '')
    || message?.content?.length !== 1 || message.content[0].type !== 'text') return
  // The request must still be the latest real input in this turn and epoch.
  // A subsequent Goal transition also consumes an old request, even if the
  // process crashed between committing the pause and recording the marker.
  for (let i = events.length - 1; i > seq; i--) {
    const event = events[i]
    if (['goal/change', 'turn/start', 'turn/end'].includes(event.type)) return
    const data = event.data as { source?: { kind?: string; plugin?: string }; name?: string; args?: string; content?: Array<{ text?: string }> }
    if (event.type === 'user/message' && (data.source?.kind === 'user'
      || (data.source?.kind === 'context-guard' && data.source.plugin === 'context-guard' && data.content?.[0]?.text === PAUSE_UNCONFIRMED))) return
    if (event.type === 'command/run' && data.source?.kind === 'user' && data.name === 'context-guard'
      && /^(?:on|off|clear)(?:\s|$)/.test(data.args?.trim() ?? '')) return
  }
  for (let i = seq - 1; i >= session.inheritedEventCount; i--) {
    if (events[i].type !== 'goal/change') continue
    const change = events[i].data as { operation?: string; goal?: { id: string; revision: number; phase: string } }
    const goal = change.goal
    if (change.operation !== 'clear' && goal?.id && Number.isSafeInteger(goal.revision) && goal.revision > 0
      && (goal.phase === 'active' || goal.phase === 'paused')) return { id: goal.id, revision: goal.revision, phase: goal.phase }
    return
  }
}

async function routeRootPause(agent: Agent, runtime: GuardRuntime, access: RuntimeTurnStoppingAccess,
  seq: number, target: { id: string; revision: number; phase: string }, durable: boolean): Promise<string> {
  const session = agent.session
  if ((pauseAttempts.get(session) ?? -1) >= seq) return 'root_pause_already_attempted'
  pauseAttempts.set(session, seq)
  const { id, revision } = target
  const matches = (rev: number, phase: string) => {
    const projection = runtime.projection
    return access.hostSupported && session === agent.session && agent.id === session.id
      && (!runtime.session || runtime.session === session)
      && projection.enabled && projection.integrity === 'valid' && projection.hostStatus === 'supported'
      && projection.currentGoalRef?.id === id && projection.currentGoalRef.revision === rev && projection.currentGoalPhase === phase
  }
  const api = access.pauseAccess
  if (!durable || !api || !matches(revision, target.phase)) return 'root_pause_unavailable'
  const initialSeq = session.seq
  try {
    const current = await api.get()
    runtime.sync({ revalidateHostLock: true })
    const verified = pauseTarget(replayEvents(runtime, agent), seq, session)
    if (session.seq !== initialSeq || verified?.id !== id || verified.revision !== revision || !matches(revision, target.phase)
      || current?.id !== id || current.revision !== revision || current.phase !== target.phase) return 'root_pause_target_changed'
    const alreadyPaused = current.phase === 'paused'
    const paused = alreadyPaused ? current : await api.pause({ id, revision })
    const expected = alreadyPaused ? revision : revision + 1
    const confirmed = (view?: GoalActivationState) => view?.id === id && view.revision === expected
      && view.phase === 'paused' && view.activation === 'disarmed'
    const committedSeq = session.seq
    if (!confirmed(paused) || !await access.flush()) return 'root_pause_commit_failed'
    const readback = await api.get()
    runtime.sync({ revalidateHostLock: true })
    if (session.seq !== committedSeq || !confirmed(readback) || !matches(expected, 'paused')) return 'root_pause_readback_failed'
    const after = replayEvents(runtime, agent)
    if (after.length !== committedSeq) return 'root_pause_transition_missing'
    if (!alreadyPaused) {
      const changes = after.slice(initialSeq).filter(event => event.type === 'goal/change')
      const change = changes[0]?.data as { operation?: string; goal?: { id: string; revision: number; phase: string } } | undefined
      if (changes.length !== 1 || change?.operation !== 'pause' || change.goal?.id !== id
        || change.goal.revision !== expected || change.goal.phase !== 'paused') return 'root_pause_transition_missing'
    }
    session.append('user/message', pluginNoticeMessage(CONTROL_RECORD_PREFIX + JSON.stringify({
      kind: 'root_pause', rootSeq: seq, goalId: id, revision, pausedRevision: expected,
    }), 'DSH paused the requested Goal'), { surfaceOp: 'append' })
    const markerSeq = session.seq
    if (!await access.flush() || markerSeq !== session.seq) return 'root_pause_record_failed'
    runtime.sync({ revalidateHostLock: true })
    if (!matches(expected, 'paused') || !runtime.projection.handledControlSeqs.has(seq)) return 'root_pause_record_failed'
    return 'root_pause_routed'
  } catch {
    return 'root_pause_host_failed'
  }
}

/** Production Stop boundary: durable replay first, then immutable/live checks. */
export async function handleGuardTurnStopping(
  agent: Agent,
  runtime: GuardRuntime,
  access: RuntimeTurnStoppingAccess,
): Promise<string> {
  // A rejected flush is as fatal as a false one: the V3 store rejects a flush
  // for a session that is no longer live (detached, prepared-but-not-entered,
  // or disposed), and an exception is not evidence that the durable log caught
  // up. Both paths report the boundary as failed and issue nothing.
  const beforeFlush = agent.session?.seq
  let durable = false
  try {
    durable = await access.flush()
  } catch {
    durable = false
  }
  runtime.setDurability(durable)
  // Establishing a Guard-owned stop/wait is a Goal/Stop authorization decision:
  // it validates the host lock freshly for THIS decision instead of reusing the
  // last projection refresh.
  runtime.sync({ revalidateHostLock: true })
  const events = replayEvents(runtime, agent)
  const rootInstruction = latestRootInstruction(events)
  if (runtime.projection.enabled && rootInstruction && isRootPauseRequest(rootInstruction.text)
    && !runtime.projection.handledControlSeqs.has(rootInstruction.seq)) {
    const target = pauseTarget(events, rootInstruction.seq, agent.session)
    if (target) return routeRootPause(agent, runtime, access, rootInstruction.seq, target, durable && beforeFlush === agent.session.seq)
  }
  if (!durable) return 'boundary_flush_failed'
  const modeFailure = runtime.projection.integrityViolations.find(code => code.startsWith('activation_'))
  if (modeFailure) return modeFailure
  const hostSupported = access.hostSupported && runtime.projection.hostStatus === 'supported'

  const decision = decideTurnBoundary(runtime.projection, rootInstruction?.text)
  // Spend the no-progress budget in the log, not in memory: the record is what
  // makes the bound survive a reload and what makes a replayed decision
  // idempotent, because the attempt it claims is stored in a set.
  if (decision.noProgressClaim) {
    const record = `${NO_PROGRESS_RECORD_PREFIX}${JSON.stringify(decision.noProgressClaim)}`
    const session = agent.session as unknown as { seq: number; append: (type: string, data: unknown, options?: unknown) => unknown }
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: record }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: boundContextSummary('recording a turn boundary without relevant progress') },
    }), { surfaceOp: 'append' })
    let recorded = false
    try {
      recorded = await access.flush()
    } catch {
      recorded = false
    }
    runtime.setDurability(recorded)
    runtime.sync()
    if (!recorded) return 'boundary_flush_failed'
  }
  if (decision.action === 'continue') {
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: PROTOCOL_CORRECTION_NOTICE }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: boundContextSummary('requesting the one allowed protocol correction step') },
    }))
    return decision.reason ?? 'protocol_correction_steer'
  }
  // Guard-owned stops and waits are established here, in the turn boundary,
  // rather than waiting for the model to call the boundary tool: a bounded stop
  // and a human wait are the guard's own reading of the session, and requiring
  // a model round trip for them is how a stalled task stays stalled.
  if (decision.reason === 'no_progress_bounded_disarm') {
    if (!access.goalAccess || !hostSupported) {
      runtime.projection.integrity = 'unknown'
      runtime.projection.integrityViolations.push('boundary_host_lock_unsupported')
      return 'boundary_host_lock_unsupported'
    }
    const established = await establishBoundary(agent, runtime, access.flush, {
      disposition: 'guard_bounded_stop',
      qualificationKind: 'guard_no_progress',
      qualificationIds: [progressFingerprint(runtime.projection)],
    })
    if (!established.boundary) return established.reasonCode
    return await effectuateOwnBoundary(runtime, established.boundary, access)
  }
  if (decision.reason === 'goal_round_driver_owns_continuation' && access.goalAccess) {
    // A trusted root human wait disarms the automatic continuation without
    // touching the open items: the work stays recorded and uncertified, and the
    // only thing that moves again is a matching trusted root input.
    const waiting = [...runtime.projection.items.values()]
      .filter((item) => item.status === 'pending' && item.waitAuthorization)
      .map((item) => item.waitAuthorization!.id)
      .sort()
    const current = runtime.projection.boundaries.at(-1)
    const alreadyCurrent = current && isCurrentAcceptedBoundary(runtime.projection, current)
      && current.disposition === 'user_wait'
      && current.qualificationIds.slice().sort().join(',') === waiting.join(',')
    if (waiting.length > 0 && !alreadyCurrent) {
      if (!hostSupported) {
        runtime.projection.integrity = 'unknown'
        runtime.projection.integrityViolations.push('boundary_host_lock_unsupported')
        return 'boundary_host_lock_unsupported'
      }
      const established = await establishBoundary(agent, runtime, access.flush, {
        disposition: 'user_wait',
        qualificationKind: 'root_explicit_wait',
        qualificationIds: waiting,
      })
      if (established.boundary) return await effectuateOwnBoundary(runtime, established.boundary, access)
      // A wait that cannot be established is reported, not asserted: the open
      // items keep their reservation and the caller sees why nothing stopped.
      return established.reasonCode
    }
  }
  if (decision.reason !== 'accepted_boundary_pending_effectuation') return decision.reason ?? 'safe_yield_pending_preserved'

  const boundary = runtime.projection.boundaries.at(-1)
  if (!boundary || !isCurrentAcceptedBoundary(runtime.projection, boundary)) return 'boundary_candidate_stale'
  if (boundary.goalRef && (!access.goalAccess || !hostSupported)) {
    runtime.projection.integrity = 'unknown'
    runtime.projection.integrityViolations.push('boundary_host_lock_unsupported')
    return 'boundary_host_lock_unsupported'
  }

  const requalify = boundary.disposition === 'external_wait'
    ? async () => {
      const capability = access.refreshExternalWaitCapability?.() ?? access.externalWaitCapability
      return capability?.status === 'supported'
        && boundary.qualificationIds.every((id) => {
          const row = access.readExternalOperation(id)
          return row?.status === 'running' || row?.status === 'pending'
        })
    }
    : undefined
  const goalAccess = access.goalAccess ?? {
    get: async () => undefined,
    disarm: async () => undefined,
  }
  const effect = await effectuateBoundary(boundary, { ...goalAccess, ...(requalify ? { requalify } : {}) })
  if (effect.resumeRequired) {
    runtime.projection.integrity = 'unknown'
    runtime.projection.integrityViolations.push(effect.reasonCode)
  }
  return effect.reasonCode
}

export function createHostCapabilityEvaluator(hostLock: HostLockEvaluation): RuntimeHostCapabilityEvaluator {
  return (action) => evaluateHostCapability(hostLock, { action })
}

/**
 * Durable session identity for the certificate binding, read from the
 * DSH Session V3 header plus the Session-owned inherited prefix length.
 *
 * Session V3 stamps `version: 3`, requires the `isSeeded` fork-lineage marker,
 * and moved the inherited-prefix length off the header onto the `Session`
 * (`inheritedEventCount`). Anything else is not a V3 identity: returning
 * `undefined` makes the projection report `session_ref_unavailable` instead of
 * certifying against a guessed identity.
 */
function sessionHeaderForDigest(session: Session): SessionHeader | undefined {
  const raw = session.header as unknown as Record<string, unknown> | undefined
  if (!raw || raw.version !== SUPPORTED_SESSION_FORMAT_VERSION) return undefined
  if (typeof raw.id !== 'string' || typeof raw.createdAt !== 'number') return undefined
  if (typeof raw.isSeeded !== 'boolean') return undefined
  const inherited = (session as unknown as { inheritedEventCount?: unknown }).inheritedEventCount
  if (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited < 0) return undefined
  return {
    version: raw.version, id: raw.id, createdAt: raw.createdAt,
    ...(typeof raw.parentSession === 'string' ? { parentSession: raw.parentSession } : {}),
    // V3 carries the same durable fact under a new owner: the inherited prefix
    // length moved from the header to the Session. The digest token keeps its
    // historical name so no certificate digest changes shape on a host upgrade.
    seedLength: inherited,
    ...(typeof raw.agentPreset === 'string' ? { agentPreset: raw.agentPreset } : {}),
    ...(typeof raw.origin === 'string' ? { origin: raw.origin } : {}),
    // DSH JSONL persistence materializes an omitted root depth as zero.
    // Hash that same persisted identity before and after a resume.
    delegationDepth: typeof raw.delegationDepth === 'number' ? raw.delegationDepth : 0,
  }
}

function isStatusQuery(input: string): boolean {
  return /^(?:status|diagnose)?$/.test(input.trim())
}

function statusId(row: DerivedEnvelope | undefined): string | undefined {
  if (row?.type !== 'command/run') return undefined
  const data = row.data as { name?: unknown; commandId?: unknown; args?: unknown; source?: { kind?: unknown } } | undefined
  return data?.name === 'context-guard' && data.source?.kind === 'user'
    && typeof data.args === 'string' && isStatusQuery(data.args)
    && typeof data.commandId === 'string' && data.commandId ? data.commandId : undefined
}

/** A status reply uses no inputs from the query itself except the displayed
 * sequence number. Only accept exact pairs of prior successful queries and
 * their completions, followed by the current query. Other appends replay. */
function onlyStatusAppended(events: readonly DerivedEnvelope[], previous: readonly unknown[]): boolean {
  if (events.length <= previous.length) return false
  for (let i = 0; i < previous.length; i++) if (events[i] !== previous[i]) return false
  let i = previous.length
  if (events[i]?.type === 'command/done') i--
  for (; i < events.length; i += 2) {
    const id = statusId(events[i])
    if (!id) return false
    if (i === events.length - 1) return true
    const done = events[i + 1]!
    const data = done.data as { commandId?: string; kind?: string } | undefined
    if (done.type !== 'command/done' || data?.commandId !== id || data.kind !== 'success') return false
  }
  return false
}

export function createRuntime(
  agent: Agent,
  config: ResolvedConfig,
  hostLock: HostLockEvaluation = DEFAULT_HOST_LOCK,
  readGoalState?: () => unknown,
  refreshHostLock?: () => HostLockEvaluation,
  readPrivateRecords?: () => PrivateLedgerSnapshot,
  initializePrivateRecords?: () => boolean,
  readActivation?: () => SessionActivationRead,
): GuardRuntime {
  const projection = createProjection()
  const session = agent.session
  let pendingRecovery = false
  let pendingRecoveryCauses = new Set<RecoveryCause>()
  let durabilityConfirmed = false
  let durabilityWatermark: GuardProjection['durabilityWatermark'] = 'unknown'
  let observedEpoch = -1
  let observedCompactionSeq = -1
  let observedContractRevision = -1
  let protocolV4Present = false
  let protocolV5Present = false
  let protocolV6Present = false
  let realRootInputSeen = false
  let lifecycle: LifecyclePhase = 'armed'
  let synchronizedOnce = false
  const continuationAttempts = projection.continuationAttempts
  const persistenceCorrectionAttempts = projection.persistenceCorrectionAttempts

  /**
   * CG-083-PERF01/R1: the unchanged fast path is keyed on the CURRENT,
   * validated snapshot identity — not on sequence counters. Every sync takes
   * the snapshot through the same envelope-validating adapter the rebuild
   * uses; reuse requires the snapshot to be ELEMENT-WISE the same immutable
   * object list the last full rebuild consumed, so an equal-length snapshot
   * replacement, a deletion/reorder/gap, or a snapshot API failure can never
   * be mistaken for "unchanged". The Goal readback and the private ledger are
   * read ONCE per sync and the SAME versions feed both the cache key and the
   * rebuild overlay, so key and state can never bind different readbacks. A
   * snapshot/flush/Goal/ledger failure invalidates the cached state; the
   * next successful sync re-derives. A security-sensitive entry's
   * `revalidateHostLock` always rebuilds, so fresh-validation semantics are
   * untouched.
   */
  interface SyncInputs {
    events: readonly unknown[]
    headerRef: unknown
    immutableAtRead: boolean
    durability: boolean
    goalKey: string
    ledgerKey: string
    refreshEpoch: number
    activationKey: string
  }
  let refreshEpoch = 0
  let lastFullSync: SyncInputs | undefined
  let activationRead: SessionActivationRead | undefined
  let originalActivationKey: string | undefined
  const sameSnapshotIdentity = (candidate: readonly unknown[], consumed: readonly unknown[]): boolean => {
    if (candidate.length !== consumed.length) return false
    for (let index = 0; index < candidate.length; index += 1) {
      if (candidate[index] !== consumed[index]) return false
    }
    return true
  }
  /**
   * F2/R1: element-wise identity alone cannot protect the fast path when the
   * session view hands out the SAME MUTABLE array (or mutably nested event
   * objects): the saved reference compares equal to itself while its content
   * drifts. The adapter only validates envelopes, not immutability, so the
   * fast path is served ONLY for snapshots whose immutability is PROVABLE:
   * every container in the snapshot is Object.isFrozen, checked recursively
   * under a node budget. A snapshot that fails (or exhausts) the check is
   * "not provable" and always takes the full rebuild — fail-closed, never
   * cached. Passing results are remembered per fully proven container:
   * freezing is irreversible. Appending an event creates a new snapshot
   * array, but does not invalidate proofs of its unchanged frozen children.
   */
  const provenImmutableContainers = new WeakSet<object>()
  const IMMUTABILITY_PROOF_NODE_BUDGET = 400_000
  /**
   * F2 (round 3): freezing a container does NOT freeze its content when a
   * property is an accessor — a frozen getter's return value follows its
   * closure. Eligibility therefore requires every property to be an ordinary
   * DATA descriptor whose value is itself provably immutable. Accessor
   * descriptors (get/set) make the whole snapshot unprovable: full rebuild,
   * never cached. The value of a data descriptor is read for the recursion
   * only — a single read is not treated as a permanent immutability proof of
   * anything mutable; only the descriptor SHAPE plus frozen containers are.
   */
  const snapshotIsProvablyImmutable = (events: readonly unknown[]): boolean => {
    if (provenImmutableContainers.has(events)) return true
    let visited = 0
    const active = new WeakSet<object>()
    const walk = (value: unknown): boolean => {
      if (value === null || typeof value !== 'object') return true
      if (provenImmutableContainers.has(value)) return true
      if (++visited > IMMUTABILITY_PROOF_NODE_BUDGET) return false
      if (!Object.isFrozen(value)) return false
      // Object.freeze covers owned descriptors, never inherited accessors or
      // mutable class state. Official decoded JSON uses only these ordinary
      // prototypes; exotic/custom prototypes must always rebuild.
      const prototype = Object.getPrototypeOf(value)
      if (prototype !== null && prototype !== (Array.isArray(value) ? Array.prototype : Object.prototype)) return false
      // Cyclic input is outside the host JSON contract; never cache it.
      if (active.has(value)) return false
      active.add(value)
      // F2 (round 5): Object.keys enumerates only ENUMERABLE keys, so a
      // non-enumerable accessor would be skipped and its getter — whose
      // return value follows its closure — would silently pass the proof.
      // Enumerate ALL owned string keys (symbols cannot be read by the
      // string-keyed consumers) and require every property to be an ordinary
      // data descriptor.
      for (const key of Object.getOwnPropertyNames(value as object)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (!descriptor) return false
        if (descriptor.get !== undefined || descriptor.set !== undefined) return false
        if (descriptor.value !== undefined && !walk(descriptor.value)) return false
      }
      active.delete(value)
      // Publish only after ALL children and descriptor shapes passed. A
      // budget failure may retain completed subtree proofs, never a proof
      // of the unfinished parent or of a mutable/accessor-backed child.
      provenImmutableContainers.add(value)
      return true
    }
    // Deep/exotic synthetic graphs may throw during reflection or recursion.
    // An incomplete proof is never eligible for reuse.
    try { return walk(events) } catch { return false }
  }
  interface GoalRead { state: GoalActivationState | undefined; failed: boolean }
  const readGoalOnce = (): GoalRead => {
    if (!readGoalState) return { state: undefined, failed: false }
    try { return { state: normalizeGoalState(readGoalState()), failed: false } }
    catch { return { state: undefined, failed: true } }
  }
  const goalKeyOf = (goal: GoalRead): string =>
    goal.failed ? 'error'
      : goal.state ? `${goal.state.id}\0${goal.state.revision}\0${goal.state.phase}\0${goal.state.activation}`
        : 'none'
  const ledgerSnapshotKey = (snapshot: PrivateLedgerSnapshot): string =>
    `${snapshot.records.length}\0${snapshot.records.at(-1)?.record_sha256 ?? ''}\0${snapshot.damaged ? 'd' : '-'}\0${snapshot.anchored ? 'a' : '-'}`

  const rebuild = (events: readonly unknown[], goal: GoalRead, ledger: PrivateLedgerSnapshot | undefined) => {
    // An input mutated and then frozen after the fold cannot prove the
    // identity of the earlier read. Require the proof at consumption time.
    const immutableAtRead = durabilityConfirmed && snapshotIsProvablyImmutable(Object.freeze([events, session.header]))
    const previousReleaseContracts = projection.releaseContracts.length
    // Host authority is an explicit input, never an implicit rescan: rebuild
    // consumes the host-lock result this runtime was given (or that a caller's
    // fresh sync produced). One attach therefore performs at most one full
    // host validation, shared by ensure → createRuntime → attach.sync.
    const header = session.header as { cwd?: unknown } | undefined
    // The recovery digest is runtime-owned liveness state like the per-turn
    // attempt cap; Object.assign would otherwise flush it with the fresh
    // projection's undefined.
    const priorRecoveryDigest = projection.lastRecoveryDigest
    const sessionHeader = sessionHeaderForDigest(session)
    const derived = deriveProjection(
      events as Parameters<typeof deriveProjection>[0],
      { activation: readActivation ? (activationRead?.status === 'bound' ? activationRead.mode : 'opt-in') : config.activation, policy: config.policy },
      { cwd: typeof header?.cwd === 'string' ? header.cwd : '', sessionHeader },
      durabilityConfirmed,
      hostLock,
    )
    Object.assign(projection, derived.projection)
    if (readActivation && activationRead?.status !== 'bound') {
      projection.enabled = false
      projection.integrity = 'unknown'
      projection.integrityViolations.push(activationRead?.reasonCode ?? 'activation_mode_unknown')
    }
    if (readPrivateRecords && ledger) {
      let privateSnapshot = ledger
      if (!synchronizedOnce && events.length === 0 && !privateSnapshot.damaged && !privateSnapshot.anchored
        && initializePrivateRecords?.()) privateSnapshot = readPrivateRecords()
      if (projection.releaseContracts.length > 0 && !privateSnapshot.damaged && !privateSnapshot.anchored) {
        if (synchronizedOnce && previousReleaseContracts === 0 && initializePrivateRecords?.()) privateSnapshot = readPrivateRecords()
        else privateSnapshot = { records: [], damaged: true, anchored: false }
      }
      applyPrivateLedger(projection, privateSnapshot)
      // Record the exact ledger view this rebuild actually applied (the
      // initialization paths above may have re-read it within this entry).
      ledger = privateSnapshot
    }
    synchronizedOnce = true
    // Record the exact inputs this full rebuild consumed, so a later plain
    // sync can prove nothing changed instead of replaying the history fold.
    lastFullSync = {
      events,
      headerRef: session.header,
      immutableAtRead,
      durability: durabilityConfirmed,
      goalKey: goalKeyOf(goal),
      ledgerKey: ledger ? ledgerSnapshotKey(ledger) : '',
      activationKey: activationRead?.key ?? 'explicit-runtime',
      refreshEpoch,
    }
    if (!sessionHeader) {
      projection.integrity = 'unknown'
      if (!projection.integrityViolations.includes('session_ref_unavailable')) {
        projection.integrityViolations.push('session_ref_unavailable')
      }
    }
    if (goal.failed) {
      projection.integrity = 'unknown'
      projection.integrityViolations.push('goal_readback_unavailable')
    } else if (goal.state && projection.currentGoalRef?.id === goal.state.id && projection.currentGoalRef.revision === goal.state.revision) {
      projection.currentGoalPhase = goal.state.phase
      projection.currentGoalActivation = goal.state.activation
    }
    // Liveness state must survive rebuilds: the per-turn attempt cap, the
    // one-shot recovery arm, and the durability watermark are owned by the
    // runtime, not the projection.
    projection.continuationAttempts = continuationAttempts
    projection.persistenceCorrectionAttempts = persistenceCorrectionAttempts
    projection.lastRecoveryDigest = priorRecoveryDigest
    projection.durabilityWatermark = durabilityWatermark
    if (projection.boundaryProtocol === 6 && durabilityWatermark === 'confirmed') {
      try {
        const displayOrigins: NonNullable<GuardProjection['coreV2RequirementOrigins']> = new Map()
        // CG-083-PERF01: consume the same validated snapshot the derive fold
        // used instead of taking a second full session snapshot for core/v2.
        projection.coreV2 = projectSessionCoreV2(events as never, projection, displayOrigins)
        projection.coreV2RequirementOrigins = projection.coreV2 ? displayOrigins : undefined
        projection.coreV2Reason = projection.coreV2 ? undefined : 'source_not_projectable'
      } catch {
        projection.coreV2 = undefined
        projection.coreV2RequirementOrigins = undefined
        projection.coreV2Reason = 'projection_failed'
      }
    }
    // Startup lifecycle facts for the first-step injection decision and the
    // status surface: the v4 boundary and the real-input observation are both
    // derived from the same durable log as the contract.
    protocolV4Present = derived.protocolV4Present
    protocolV5Present = derived.boundaryV5
    protocolV6Present = derived.boundaryV6
    realRootInputSeen = derived.realRootInputSeen
    lifecycle = lifecyclePhase({ enabled: projection.enabled, realInputSeen: realRootInputSeen })
    // A newly observed epoch means enablement transitioned since the last
    // rebuild; the first rebuild only records the baseline. Recovery re-arms
    // and the content dedup forgets the last packet, so the first reminder
    // after a transition is always injected.
    if (observedEpoch >= 0 && derived.projection.epoch > observedEpoch) {
      pendingRecovery = true
      pendingRecoveryCauses.add('guard_reenabled')
      projection.lastRecoveryDigest = undefined
    }
    observedEpoch = derived.projection.epoch
    if (observedContractRevision >= 0 && projection.contractRevision !== observedContractRevision) {
      pendingRecovery = true
      pendingRecoveryCauses.add('contract_updated')
    }
    observedContractRevision = projection.contractRevision
    // Compaction summaries stay in the historical log forever, so only re-arm
    // recovery when a NEW summary is observed, keyed by its sequence.
    if (derived.lastCompactionSeq > observedCompactionSeq) {
      pendingRecovery = true
      pendingRecoveryCauses.add('compaction')
      projection.lastRecoveryDigest = undefined
      observedCompactionSeq = derived.lastCompactionSeq
    }
  }

  // One bounded entry's shared validation lives in an async context, so
  // concurrent entries of the same agent never see each other's result. The
  // cell's staleness marker bounds the sharing to one SYNCHRONOUS stretch:
  // it fires on the microtask queue before any await inside the entry
  // resumes, so a gate that runs after an async readback always revalidates
  // instead of trusting a pre-await audit to authorize the final effect.
  const entryStorage = new AsyncLocalStorage<{ lock: HostLockEvaluation; stale: boolean }>()
  const refresh = (options?: RuntimeSyncOptions, inspect = false): DerivedEnvelope | undefined => {
    if (options?.revalidateHostLock && refreshHostLock) {
      const cell = entryStorage.getStore()
      if (cell && !cell.stale) {
        hostLock = cell.lock
      } else {
        hostLock = refreshHostLock()
        if (cell) {
          cell.lock = hostLock
          cell.stale = false
          queueMicrotask(() => { cell.stale = true })
        }
      }
      // A security-sensitive entry always rebuilds on its fresh validation:
      // the fast path below never serves a revalidation entry.
      refreshEpoch += 1
    }
    // CG-083-PERF01/R1: take the CURRENT snapshot through the same validating
    // adapter every sync. A failed or replaced snapshot invalidates the fast
    // path; the fast path may only serve an element-wise identical snapshot.
    let events: readonly unknown[]
    try {
      events = snapshotSessionEvents(session)
    } catch (error) {
      // A session that does not expose the V3 snapshot API is an unsupported
      // host, not an empty log: fail closed, keep the previous derivation but
      // mark it unreadable, and invalidate the cache so the next successful
      // snapshot re-derives instead of being served from the fast path.
      const code = error instanceof SessionApiError ? error.code : 'session_snapshot_failed'
      projection.integrity = 'unknown'
      if (!projection.integrityViolations.includes(code)) projection.integrityViolations.push(code)
      lastFullSync = undefined
      return
    }
    // ONE read per input per sync: the same Goal readback and the same
    // private-ledger view feed both the cache key and, on a miss, the rebuild.
    if (readActivation) {
      try {
        activationRead = readActivation()
        if (activationRead.status === 'bound') {
          if (originalActivationKey === undefined) originalActivationKey = activationRead.key
          else if (activationRead.key !== originalActivationKey) activationRead = { status: 'unavailable', reasonCode: 'activation_binding_changed', key: 'changed' }
        }
      }
      catch { activationRead = { status: 'unavailable', reasonCode: 'activation_storage_unavailable', key: 'error' } }
    }
    const goal = readGoalOnce()
    const ledger = readPrivateRecords ? readPrivateRecords() : undefined
    if (lastFullSync
      && lastFullSync.activationKey === (activationRead?.key ?? 'explicit-runtime')
      && lastFullSync.refreshEpoch === refreshEpoch
      && Object.is(lastFullSync.headerRef, session.header)
      && lastFullSync.durability === durabilityConfirmed
      && lastFullSync.goalKey === goalKeyOf(goal)
      && (!readPrivateRecords || lastFullSync.ledgerKey === ledgerSnapshotKey(ledger!))) {
      if (inspect && lastFullSync.immutableAtRead && projection.integrity === 'valid'
        && durabilityConfirmed && snapshotIsProvablyImmutable(events)
        && onlyStatusAppended(events as readonly DerivedEnvelope[], lastFullSync.events)) {
        // This is a transient display read. Leave lastFullSync, the replayed
        // log and all authorization state untouched for the next real sync.
        return events.at(-1) as DerivedEnvelope
      }
      if (!inspect && sameSnapshotIdentity(events, lastFullSync.events) && snapshotIsProvablyImmutable(events)) return
    }
    rebuild(events, goal, ledger)
    return events.at(-1) as DerivedEnvelope | undefined
  }
  const sync = (options?: RuntimeSyncOptions): void => { refresh(options) }
  const runHostLockEntry = async <T>(operation: () => Promise<T> | T): Promise<T> => {
    if (!refreshHostLock) return await operation()
    return await entryStorage.run({ lock: undefined as never, stale: true }, async () => await operation())
  }

  const setEnabled = (_enabled: boolean) => {
    // Enablement is derived from the already-logged `command/run`; this entry
    // point re-syncs so the projection reflects the new state. Toggling
    // protection is a user-facing decision, so it keeps validating the host
    // lock freshly as it did when every rebuild rescanned.
    sync({ revalidateHostLock: true })
  }

  const setDurability = (confirmed: boolean) => {
    durabilityConfirmed = confirmed
    // The watermark is runtime-owned liveness state like the attempt caps: it
    // records what the most recent public entry observed, and a rebuild must
    // not reset it to the fresh projection's default.
    durabilityWatermark = confirmed ? 'confirmed' : 'failed'
    projection.durabilityWatermark = durabilityWatermark
  }
  const markRecoveryNeeded = (cause?: RecoveryCause) => {
    pendingRecovery = true
    pendingRecoveryCauses.add(cause ?? 'explicit')
  }
  const consumeRecovery = () => {
    const was = pendingRecovery
    pendingRecovery = false
    pendingRecoveryCauses = new Set()
    return was
  }

  // Initial attach: the sync entry takes and validates the snapshot through the
  // same path as every later sync, so the first projection and the fast-path
  // key are bound to the same validated snapshot version.
  sync()
  return {
    projection,
    session,
    inspectStatus: () => refresh(undefined, true),
    get replayedEvents() { return (lastFullSync?.events ?? []) as readonly DerivedEnvelope[] },
    get initialActivation() { return readActivation ? (activationRead?.status === 'bound' ? activationRead.mode : undefined) : config.activation },
    get lifecycle() { return lifecycle },
    get protocolV4Present() { return protocolV4Present },
    get protocolV5Present() { return protocolV5Present },
    get protocolV6Present() { return protocolV6Present },
    get recoveryCauses() { return [...pendingRecoveryCauses] },
    sync,
    runHostLockEntry,
    setEnabled,
    setDurability,
    markRecoveryNeeded,
    consumeRecovery,
  }
}

/** The durable session working directory, when the V3 header carries one. */
function sessionCwd(session: Session): string | undefined {
  const header = session.header as { cwd?: unknown } | undefined
  return typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined
}

/**
 * The local directory the host's working-directory service resolves relative
 * paths against RIGHT NOW: the last committed workspace-root epoch, not the
 * immutable header project. `undefined` when the timeline cannot be proven
 * or a non-local execution host is selected, so the private storage guard
 * fails closed instead of treating an unknown/remote path as local.
 */
function effectiveSessionCwd(session: Session): string | undefined {
  const header = sessionCwd(session)
  if (header === undefined) return undefined
  const epochs = cwdEpochsFromEvents(snapshotSessionEvents(session) as DerivedEnvelope[], header)
  if (!epochs) return undefined
  const state = effectiveCwdStateAt(epochs, header, Number.POSITIVE_INFINITY)
  return state && state.host === undefined ? state.cwd : undefined
}

/** A bounded signal for a short trusted readback performed by the gate. */
function requestSignal(): AbortSignal {
  return AbortSignal.timeout(5_000)
}

/**
 * Delegated/subagent sessions never receive root-conversation injections.
 * `parentSession` is FORK LINEAGE, not delegation: a plain user fork is a
 * root conversation (the host's roots registry admits resumed forks). Only
 * the host's explicit subagent markers — `origin=subagent` or a positive
 * `delegationDepth` — delegate, so contradictory or unknown fields stay
 * delegated and never gain root privileges.
 */
function isDelegatedSession(session: Session): boolean {
  const header = session.header as { delegationDepth?: unknown; origin?: unknown } | undefined
  return header?.origin === 'subagent'
    || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

/** Never reinterpret a legacy injected snapshot as freshly accepted core/v1. */
export function revalidateCoreLock(config: ResolvedConfig, expected: HostLockEvaluation,
  providedSession?: HostAuditSession): HostLockEvaluation {
  if (config.hostLockPolicy !== 'dsh-core/v1' || !config.hostLockRuntimeRoot || !config.hostLockProfileRoot) {
    return { ...expected, status: 'unavailable', goalAvailable: false, reasonCode: 'host_lock_migration_required' }
  }
  // A desktop runtime root is the official app archive, not a package tree:
  // its graph readback goes through the desktop adapter with the same fresh
  // validation and digest comparison as a CLI profile.
  if (config.hostLockProfile === 'desktop') {
    if (!config.hostLockDesktopDigest) return {
      ...expected, status: 'unavailable', goalAvailable: false, reasonCode: 'host_lock_migration_required',
    }
    try {
      const configured = evaluateConfiguredHostLock(config.hostLockPackages ?? [], {
        platform: config.hostLockPlatform, profileKind: 'desktop',
      }, config.hostLockTrust, config.hostLockProfileRoot)
      if (configured.status !== 'supported') return configured
      const actual = revalidateDesktopCoreLock(config.hostLockRuntimeRoot, config.hostLockProfileRoot, expected, config.hostLockTrust)
      if (actual.status !== 'supported') return actual
      const currentRows = evaluateConfiguredHostLock(actual.packages, {
        platform: config.hostLockPlatform, profileKind: 'desktop',
      }, config.hostLockTrust, config.hostLockProfileRoot)
      if (actual.digest !== config.hostLockDesktopDigest || currentRows.digest !== configured.digest) return {
        ...actual, status: 'unsupported', goalAvailable: false, reasonCode: 'host_lock_installed_graph_drift',
      }
      return actual
    } catch {
      return { ...expected, status: 'unavailable', goalAvailable: false, reasonCode: 'host_lock_missing' }
    }
  }
  // ONE bounded validation: the graph readback, the byte/route audit and the
  // renderer audit share a single operation-scoped memo table, so the same
  // real path, manifest or digest is read once per validation and never
  // cached across entries.
  const session = providedSession ?? createHostAuditSession()
  try {
    const runtimeRoot = session.realpath(config.hostLockRuntimeRoot)
    const profileRoot = session.realpath(config.hostLockProfileRoot)
    const actual = evaluateActiveHostLock(runtimeRoot, profileRoot, {
      platform: config.hostLockPlatform, profileKind: config.hostLockProfile,
    }, session, config.hostLockTrust)
    if (actual.status !== 'supported') return actual
    if (actual.digest !== expected.digest) return { ...actual, status: 'unsupported', goalAvailable: false, reasonCode: 'host_lock_installed_graph_drift' }
    const audited = auditedForegroundRenderers(runtimeRoot, profileRoot, session)
    return audited.length ? { ...actual, auditedForegroundRenderers: audited,
      digest: createHash('sha256').update(`dsh.core-host-renderer/v1\0${actual.digest}\0${audited.join(',')}`).digest('hex') } : actual
  } catch {
    return { ...expected, status: 'unavailable', goalAvailable: false, reasonCode: 'host_lock_missing' }
  }
}

/** Observe one actual Host dispatch through Cordis without joining its gate. */
export function registerPassiveHostWorkdirObserver(agent: Agent,
  hostLockAtCall: (audit?: HostAuditSession) => HostLockEvaluation,
  attestedRouteAtCall: (tool: 'bash' | 'pwsh', provider: unknown, policyProvider: unknown,
    audit?: HostAuditSession) => Promise<boolean> | boolean,
  sourcedRootAtCall?: (exec: { arguments: unknown }) => number | undefined): () => void {
  if (typeof agent.ctx.on !== 'function') return () => {}
  const pending = new WeakMap<object, ReturnType<typeof captureHostWorkdir>>()
  const pre = agent.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent === agent && (exec.name === 'bash' || exec.name === 'pwsh')) {
      // CG-083-PERF04 cheap conservative pre-filter, extracted from the
      // necessary conditions of `captureHostWorkdir` + `sourcedNamedTestRoot`
      // (the receipt predicate itself stays the only authority). A call that
      // cannot possibly produce a workdir receipt — anything but a foreground
      // root `npm test` / `pnpm test` with no explicit workdir — skips the
      // projection sync, the full host audit and the route attestation
      // entirely. A call that MIGHT produce one keeps the original fresh
      // path; when in doubt this filter never excludes.
      const args = (typeof exec.arguments === 'object' && exec.arguments !== null ? exec.arguments : {}) as Record<string, unknown>
      const command = String(args.command ?? '').trim()
      const maybeReceiptTarget = exec.parent === undefined
        && exec.host === undefined
        && exec.rootCallId === exec.callId
        && !Object.hasOwn(args, 'workdir')
        && args.run_in_background !== true
        && /^(?:npm|pnpm)\s+test$/u.test(command)
      if (maybeReceiptTarget) {
        try {
          // Context.get is the read-only service lookup without an inject
          // requirement. The same scoped sandboxPolicy service is used by the
          // audited Bash producer. A missing service produces no receipt.
          const policy = agent.ctx.get('sandboxPolicy') as { resolve(request: { session: Session }): unknown } | undefined
          // Trusted workdir evidence is validated fresh at each dispatch, and
          // the lock readback and the route attestation share ONE bounded
          // validation's memo table for this call.
          const audit = createHostAuditSession()
          const receipt = captureHostWorkdir(agent.session, exec, hostLockAtCall(audit), policy,
            await attestedRouteAtCall(exec.name, agent.ctx.get('shell'), policy, audit), sourcedRootAtCall?.(exec) ?? null, SUPPORTED_SESSION_FORMAT_VERSION)
          const directory = agent.ctx.get('workingDirectory') as {
            get(session: Session): unknown
            host?(session: Session): unknown
          } | undefined
          const localHost = typeof directory?.host === 'function' ? directory.host(agent.session) === undefined : true
          if (receipt && localHost && directory?.get(agent.session) === receipt.effectiveCwd) pending.set(exec, receipt)
        } catch { /* Observation failure cannot deny an ordinary Host tool. */ }
      }
    }
    return next()
  })
  const post = agent.ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    const receipt = pending.get(exec)
    pending.delete(exec)
    if (!receipt || exec.agent !== agent) return decision
    // ensure() may have recovered a missing directory after pre-execute.
    // Even a round trip invalidates the pre-execute execution assumption.
    try {
      const events = snapshotSessionEvents(agent.session) as DerivedEnvelope[]
      const directory = agent.ctx.get('workingDirectory') as {
        get(session: Session): unknown
        host?(session: Session): unknown
      } | undefined
      const localHost = typeof directory?.host === 'function' ? directory.host(agent.session) === undefined : true
      if (!directory || !localHost || directory.get(agent.session) !== receipt.effectiveCwd
        || events.some((event) => event.seq > receipt.callSeq && isDirectoryChangeEvent(event))) return decision
    } catch { return decision }
    const context = createUserMessage({
      content: [{ type: 'text', text: `${HOST_WORKDIR_PREFIX}${JSON.stringify(receipt)}` }],
      source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: 'read-only Host workdir observation' },
    })
    return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], context] }
  })
  return () => { pre(); post() }
}

/**
 * Executor and network seams for acceptance runs. They replace ONLY the two
 * things a deterministic test cannot do for real — spawning the mutation
 * binary and reaching the registry — and never the authorization gate, the
 * reservation/settlement records, or the evidence producers. Production
 * callers omit them and get the real implementations.
 */
export interface RuntimeExecutorSeams {
  commandRunner?: EvidenceToolRoots['commandRunner']
  fetcher?: EvidenceToolRoots['fetcher']
  /** Isolated acceptance override for the executable-identity reader. */
  readExecutableIdentity?: EvidenceToolRoots['readExecutableIdentity']
  allowLoopbackHttpRegistry?: boolean
  /**
   * Pin the audited host cohort instead of reading a live profile graph. An
   * acceptance run that already declared its cohort needs this because the
   * migration revalidation reads real filesystem roots; it replaces ONLY the
   * host-lock EVALUATION. The release ticket gate, the reservation and
   * settlement records, the evidence producers and the replay stay production
   * code, and the host lock keeps its own dedicated suites and native
   * acceptance.
   */
  hostLock?: HostLockEvaluation
  /** Isolated acceptance override for the provider-invisible durable ledger. */
  privateLedgerRoot?: string
  /** Isolated storage location only; never bypasses mode resolution. */
  activationBindingsRoot?: string
  /**
   * Invoked once per full host-lock validation the runtime actually performs —
   * the attach-time validation and every security-sensitive entry's fresh
   * validation. It observes; it never replaces the audit. Production callers
   * omit it, so deterministic tests and acceptance harnesses can count full
   * validations without instrumenting the filesystem.
   */
  onHostLockValidation?: () => void
}

export function apply(ctx: Context, rawConfig: {
  activation?: unknown
  hostLockPackages?: unknown
  hostLockPlatform?: unknown
  hostLockProfile?: unknown
  hostLockPolicy?: unknown
  hostLockRuntimeRoot?: unknown
  hostLockProfileRoot?: unknown
  hostLockTrust?: unknown
  hostLockDesktopDigest?: unknown
} = {}, seams: RuntimeExecutorSeams = {}): void {
  const config: ResolvedConfig = resolveConfig(rawConfig)
  // Runtime authority must come from the active profile/package graph, not a
  // nearest lockfile (profiles and the DSH runtime have separate locks). The
  // acceptance installer injects this bounded identity; absence is unknown.
  const configuredHostLock = seams.hostLock ?? evaluateConfiguredHostLock(config.hostLockPackages ?? [], {
    platform: config.hostLockPlatform,
    profileKind: config.hostLockProfile,
  }, config.hostLockTrust, config.hostLockProfileRoot)
  const installedHostLock = seams.hostLock ?? (config.hostLockProfile === 'desktop' && config.hostLockDesktopDigest
    ? { ...configuredHostLock, digest: config.hostLockDesktopDigest } : configuredHostLock)
  const runtimes = new Map<Agent, GuardRuntime>()
  const privateLedgerRoot = seams.privateLedgerRoot
    ?? resolvePrivateLedgerRoot(undefined, process.env.DSH_HOME, homedir())
  const activationBindingsRoot = seams.activationBindingsRoot
    ?? resolveActivationBindingsRoot(process.env.DSH_HOME, homedir())
  const startSources = new WeakMap<Agent, string>()
  const hostLocks = new Map<Agent, HostLockEvaluation>()
  const qualifiedGoalService = (agent: Agent) => (hostLocks.get(agent) ?? installedHostLock).goalQualificationFailure
    ? undefined : optionalGoalService(ctx, agent)
  const ledgerContext = (agent: Agent, fallback: HostLockEvaluation = installedHostLock) => ({
    sessionId: String(agent.session.id),
    sessionHeader: structuredClone(agent.session.header) as unknown as Record<string, unknown>,
    cwd: sessionCwd(agent.session) ?? '', hostLockDigest: (hostLocks.get(agent) ?? fallback).digest,
  })
  const registrations = new Map<Agent, Array<() => unknown>>()
  const detach = (agent: Agent) => {
    const disposers = registrations.get(agent)
    registrations.delete(agent)
    for (const dispose of disposers?.slice().reverse() ?? []) dispose()
    runtimes.delete(agent)
    hostLocks.delete(agent)
  }
  ctx.effect?.(() => () => { for (const agent of registrations.keys()) detach(agent) })
  ctx.on('agent/disposed', ({ agent }) => { detach(agent) })
  /** One full host-lock validation for the named agent, recorded as the
   * agent's current authority. Every fresh-validation entry funnels here. */
  const fullHostLockValidation = (): HostLockEvaluation => {
    const evaluated = revalidateCoreLock(config, installedHostLock)
    seams.onHostLockValidation?.()
    return evaluated
  }
  const refreshAgentHostLock = (agent: Agent): HostLockEvaluation => {
    const evaluated = seams.hostLock ?? fullHostLockValidation()
    const current = bindLiveGoalCapability(evaluated,
      Boolean(qualifiedGoalService(agent)) && hasPinnedUpdateGoalTool(agent))
    hostLocks.set(agent, current)
    return current
  }
  const ensure = (agent: Agent): { runtime: GuardRuntime; created: boolean } => {
    let runtime = runtimes.get(agent)
    let created = false
    if (!runtime) {
      const goals = qualifiedGoalService(agent)
      // Exactly ONE full validation per attach: its result seeds the runtime
      // and every rebuild until a security-sensitive entry requests its own
      // fresh validation. The stale-write-back of the earlier double refresh
      // is gone with the second refresh itself.
      const agentHostLock = refreshAgentHostLock(agent)
      let birth: ReturnType<typeof sessionBirthIdentity> | undefined
      let initialization: SessionActivationRead
      try {
        birth = sessionBirthIdentity(agent.session.header, agent.session.inheritedEventCount)
        const qualified = agentHostLock.status === 'supported'
          && ctx.get?.('agents')?.get(agent.id) === agent
          && ctx.sessions.get?.(agent.session.id) === agent.session
        initialization = resolveSessionActivation(activationBindingsRoot, birth, config, startSources.get(agent), qualified)
      } catch { initialization = { status: 'unavailable', reasonCode: 'activation_identity_unavailable', key: 'identity' } }
      // F05: a qualified FIRST creation that lost a brief writer-lock race is
      // not terminal. The same creation is retried while its intent is still
      // provable — source still `startup`, identity still qualified, and no
      // binding written yet — bounded by attempts and a deadline. A session
      // that was ever successfully created never enters this path, so a
      // deleted binding is never recreated; a different mode written by
      // another host surfaces as a conflict, not a guess.
      let creationRetry = initialization.status === 'unavailable' && initialization.reasonCode === 'activation_writer_unavailable'
        ? { source: startSources.get(agent), attempts: 0, deadline: Date.now() + 60_000 } : undefined
      // Only qualified creation/adoption writes. Subsequent reads cannot
      // recreate a missing record, even if the original source was startup —
      // except the bounded first-creation retry above.
      const readMode = (): SessionActivationRead => {
        if (!birth) return initialization
        try {
          const currentBirth = sessionBirthIdentity(agent.session.header, agent.session.inheritedEventCount)
          const fresh = readActivationBinding(activationBindingsRoot, currentBirth, config.activationSource === 'explicit' ? config.activation : undefined)
          // RF04: once a binding EXISTS — written by this retry or by any
          // other writer — the first-creation intent is consumed for good.
          // Clearing the retry here is what keeps a later deletion,
          // replacement or conflict from ever recreating the file: the retry
          // is only for "no binding was ever written", not for restoring a
          // lost one.
          if (fresh.status === 'bound') {
            creationRetry = undefined
            return fresh
          }
          if (fresh.status === 'unavailable' && fresh.reasonCode === 'activation_mode_unknown' && initialization.status === 'unavailable') {
            if (creationRetry !== undefined && creationRetry.source === 'startup' && creationRetry.attempts < 8 && Date.now() <= creationRetry.deadline
              && agentHostLock.status === 'supported'
              && ctx.get?.('agents')?.get(agent.id) === agent
              && ctx.sessions.get?.(agent.session.id) === agent.session) {
              creationRetry.attempts += 1
              const retried = resolveSessionActivation(activationBindingsRoot, currentBirth, config, creationRetry.source, true)
              if (retried.status === 'bound' || retried.reasonCode !== 'activation_writer_unavailable') initialization = retried
              return retried
            }
            return { ...initialization, key: fresh.key }
          }
          return fresh
        } catch { return { status: 'unavailable', reasonCode: 'activation_identity_unavailable', key: 'identity' } }
      }

      runtime = createRuntime(agent, config, agentHostLock, goals ? () => goals.get(agent) : undefined,
        () => refreshAgentHostLock(agent),
        privateLedgerRoot ? () => readPrivateLedger(privateLedgerRoot, ledgerContext(agent, agentHostLock)) : undefined,
        privateLedgerRoot ? () => initializePrivateLedger(privateLedgerRoot, ledgerContext(agent, agentHostLock)) : undefined,
        readMode)
      runtimes.set(agent, runtime)
      created = true
    }
    return { runtime, created }
  }

  // Register the slash command on the root commands service so it is visible
  // in the Web command directory and participates in first-slash parsing. The
  // per-agent runtime is resolved from the handler's `agent`.
  ctx.commands.register(createContextGuardCommand(
    (agent) => ensure(agent).runtime.projection,
    (agent, enabled) => ensure(agent).runtime.setEnabled(enabled),
    (agent) => ensure(agent).runtime.sync(),
    (agent) => ensure(agent).runtime.lifecycle,
    async ({ agent, commandId, rawInput, signal }, reply) => {
      const { runtime } = ensure(agent)
      const session = agent.session
      const watermark = session.seq
      const unavailable = () => {
        runtime.setDurability(false)
        return { kind: 'error' as const, text: 'Context Guard could not confirm this command. Check the current session with /context-guard status.' }
      }
      // command/done is written only after this handler returns. Never wait for
      // it or treat a concurrent append as part of the prefix just flushed.
      try {
        if (!await ctx.sessions.flush(session) || agent.session !== session || session.seq !== watermark || signal.aborted) return unavailable()
        runtime.setDurability(true)
        const inspect = isStatusQuery(rawInput) ? runtime.inspectStatus : undefined
        if (!inspect) runtime.sync({ revalidateHostLock: /^\s*(?:on|off|release)(?:\s|$)/.test(rawInput) })
        const event = inspect ? inspect() : runtime.replayedEvents?.at(-1)
        const data = event?.data as { name?: string; commandId?: string; args?: string; source?: { kind?: string } } | undefined
        if (session.seq !== watermark || runtime.session !== session || agent.id !== session.id || runtime.projection.integrity !== 'valid'
          || event?.type !== 'command/run' || event.seq !== watermark - 1 || (!inspect && runtime.projection.lastObservedSourceSeq !== event.seq)
          || data?.name !== 'context-guard' || data.commandId !== commandId || data.args !== rawInput || data.source?.kind !== 'user') return unavailable()
        return reply(event.seq)
      } catch { return unavailable() }
    },
  ))

  // T0 stays silent: agent/created registers tools and the runtime, reads
  // history, and arms recovery for resume/compact. It never appends Guard
  // messages, so a fresh session remains blank (seq 0) and the Web mode
  // picker can still stage a preset before the first real input.
  const attach = (agent: Agent, source?: string): undefined => {
    if (registrations.has(agent)) {
      if (source === 'resume' || source === 'compact') {
        const { runtime } = ensure(agent)
        runtime.sync()
        runtime.projection.lastRecoveryDigest = undefined
        runtime.markRecoveryNeeded(source === 'resume' ? 'resume' : 'compaction')
      }
      return
    }
    const disposers: Array<() => unknown> = []
    registrations.set(agent, disposers)
    const own = (dispose: (() => unknown) | void) => { if (dispose) disposers.push(dispose) }
    const ownedTools = {
      register: (...args: Parameters<typeof agent.ctx.tools.register>) => own(agent.ctx.tools.register(...args)),
      guard: (...args: Parameters<typeof agent.ctx.tools.guard>) => own(agent.ctx.tools.guard(...args)),
    }
    try {
    // CG-083-PERF01: a freshly created runtime has already performed its one
    // full rebuild inside createRuntime; attach adds no second projection of
    // the identical log. An existing runtime (resume/compact on a live agent,
    // or re-registration after a partial detach) still syncs so the history
    // state is current before recovery is armed.
    const { runtime, created } = ensure(agent)
    if (!created) runtime.sync()
    if (source === 'resume' || source === 'compact') {
      // Forgetting the last injected digest guarantees the post-resume or
      // post-compaction reminder is injected at least once, even when the
      // packet content is unchanged.
      runtime.projection.lastRecoveryDigest = undefined
      runtime.markRecoveryNeeded(source === 'resume' ? 'resume' : 'compaction')
    }
    // Passive call-time Host context. This listener never changes the tool
    // decision: a missing policy, physical identity or durable note only makes
    // later completion evidence insufficient. The Host has already appended
    // tool/call before invoking this waterfall, so the note can bind its seq.
    own(registerPassiveHostWorkdirObserver(agent,
      (audit) => {
        if (seams.hostLock) return seams.hostLock
        const evaluated = revalidateCoreLock(config, installedHostLock, audit)
        seams.onHostLockValidation?.()
        return evaluated
      },
      (tool, provider, policy, audit) => config.hostLockRuntimeRoot && config.hostLockProfileRoot
        ? auditedDefaultWorkdirProvider(config.hostLockRuntimeRoot, config.hostLockProfileRoot, tool, provider, policy, audit, agent.ctx.get('workingDirectory'))
        : false,
      (exec) => {
        runtime.sync()
        return sourcedNamedTestRoot(runtime.projection, agent.session, exec.arguments)
      }))
    ownedTools.register(createRebindTool(() => runtime.projection, async () => {
      const durable = await ctx.sessions.flush(agent.session)
      runtime.setDurability(durable)
      runtime.sync()
      return durable
    }))
    ownedTools.register(createCheckpointTool(
      () => runtime.projection,
      () => runtime.markRecoveryNeeded('checkpoint_followup'),
      async () => {
        const durable = await ctx.sessions.flush(agent.session)
        runtime.setDurability(durable)
        runtime.sync()
        return durable
      },
      // A completion certificate is authority: it records the host lock only
      // after this entry's own full validation. Read-only feedback queries on
      // the same tool skip the revalidation.
      () => runtime.sync({ revalidateHostLock: true }),
    ))
    ownedTools.register(createBoundaryTool(
      () => runtime.projection,
      async () => {
        const durable = await ctx.sessions.flush(agent.session)
        runtime.setDurability(durable)
        runtime.sync()
        return durable
      },
      () => runtime.markRecoveryNeeded('boundary_update'),
    ))
    /** Persist release state outside provider-visible Session history. */
    const persistReleaseRecord = async (toolAgent: Agent, kind: 'release_reservation' | 'release_settlement',
      payload: Record<string, unknown>): Promise<boolean> => {
      if (toolAgent.session !== agent.session) return false
      if (!sessionCwd(agent.session)) return false
      const durable = appendPrivateLedger(privateLedgerRoot, ledgerContext(agent), kind, payload)
      runtime.sync()
      return durable
    }
    // Read-only evidence producers follow the latest recorded validation
    // without triggering their own; the authorization entries below are the
    // ones that must validate freshly.
    const hostCapabilityFromCache = (action: StatefulAction) =>
      createHostCapabilityEvaluator(hostLocks.get(agent) ?? installedHostLock)(action)
    const evidenceOptions: EvidenceToolRoots & { hostCapability: RuntimeHostCapabilityEvaluator } = {
      hostCapability: hostCapabilityFromCache,
      ...(seams.commandRunner ? { commandRunner: seams.commandRunner } : {}),
      ...(seams.fetcher ? { fetcher: seams.fetcher } : {}),
      ...(seams.readExecutableIdentity ? { readExecutableIdentity: seams.readExecutableIdentity } : {}),
      ...(seams.allowLoopbackHttpRegistry ? { allowLoopbackHttpRegistry: true } : {}),
      // The pre-effect veto is the FINAL fresh host judgment of an action
      // entry: the effect path calls it after its own last await, with no
      // yield between it and the effect start, so no pre-await audit can
      // authorize the effect.
      preEffectVeto: () => {
        runtime.sync({ revalidateHostLock: true })
        return runtime.projection.hostStatus === 'supported'
      },
      prepareMutation: async (toolAgent) => {
        if (toolAgent.session !== agent.session) return false
        const durable = await ctx.sessions.flush(agent.session)
        runtime.setDurability(durable)
        runtime.sync()
        return durable
      },
      authorizeMutation: (request) => {
        // prepareMutation has already flushed and replayed the exact session.
        // A final sync keeps authorization bound to any synchronous append
        // performed between the durable gate and this check — and because
        // tool authorization decides authority, that sync validates the host
        // lock freshly for this very decision.
        runtime.sync({ revalidateHostLock: true })
        return authorizeMutationFromProjection(runtime.projection, request)
      },
      marketOrigin: optionalMarketOrigin(ctx, agent),
      hasRestartIntent: (resolutionCallId, serviceId, preGeneration) => hasPrivateRestartIntent(
        readPrivateLedger(privateLedgerRoot, ledgerContext(agent)), resolutionCallId, serviceId, preGeneration),
      // C10 explicit release: the gate is consulted before any publish effect.
      // It applies once a contract has been adopted OR the session policy is
      // `release`; before that, publishing keeps its existing Guard-owned
      // mutation authorization chain and nothing new is required. A granted
      // decision persists the one-shot reservation BEFORE the effect, and a
      // reservation that cannot be made durable is a denial, not a warning.
      releaseGate: async (request) => {
        // A release pre-effect decision grants a publish reservation. The ref
        // resolution may await a git subprocess, so it is ASYNC PREPARATION
        // and runs first: the fresh validation below must not precede any
        // await, and the pre-effect veto in the effect path revalidates again
        // after the effect's own last await.
        const observed = { ...request.observed }
        const declaredContract = releaseContractFor(runtime.projection, request.operation)
        const declaredRef = declaredContract?.candidate.ref
        if (declaredRef !== undefined && observed.ref === undefined) {
          const cwd = sessionCwd(runtime.session)
          const refSha = await resolveAuditedRef(cwd, declaredRef, evidenceOptions, requestSignal())
          if (refSha !== undefined) {
            observed.ref = declaredRef
            observed.refSha = refSha
          }
        }
        // The reservation is a durable decision: it validates the host lock
        // freshly AFTER the preparation await above.
        runtime.sync({ revalidateHostLock: true })
        const projection = runtime.projection
        const applicable = projection.policy === 'release' || projection.releaseContracts.length > 0
        if (!applicable) return { status: 'denied', reasonCode: 'release_contract_not_adopted' }
        if (projection.hostStatus !== 'supported') {
          return { status: 'denied', reasonCode: projection.hostReasonCode ?? 'host_lock_unavailable' }
        }
        const decision = releasePreEffectDecision(projection, {
          operation: request.operation,
          observed,
          resolvedTarget: request.resolvedTarget,
          nowEpochMs: Date.now(),
        })
        if (decision.status !== 'granted' || decision.contractId === undefined) {
          return { status: 'denied', reasonCode: decision.reasonCode }
        }
        const grantedContract = projection.releaseContracts.find((entry) => entry.contractId === decision.contractId)
        if (!grantedContract) return { status: 'denied', reasonCode: 'release_state_damaged' }
        const persisted = await persistReleaseRecord(agent, 'release_reservation', {
          contractId: decision.contractId,
          operation: request.operation,
          callId: request.callId,
          startedAtSeq: 0,
          status: 'in_flight',
          contract_sha256: privateLedgerContractDigest(grantedContract),
          target_sha256: privateLedgerTargetDigest(request.resolvedTarget),
          // Record the SRI the producer read, so a contract that froze only the
          // byte SHA-256 can still be reconciled later instead of becoming
          // permanently unsettleable.
          ...(observed.artifactSri !== undefined ? { observedArtifactSri: observed.artifactSri } : {}),
        })
        return persisted
          ? { status: 'granted', reasonCode: decision.reasonCode, contractId: decision.contractId }
          : { status: 'denied', reasonCode: 'release_reservation_not_durable' }
      },
      releaseSettle: async (request) => {
        // The runtime owns the final outcome because only it can compare the
        // readback with the adopted contract. A readback that names DIFFERENT
        // bytes than the contract froze is not a settlement: the attempt stays
        // unknown and locked, and the mismatch is reported.
        const contractId = request.contractId
          ?? releaseContractFor(runtime.projection, request.operation)?.contractId
          ?? 'unknown'
        const contract = runtime.projection.releaseContracts.find((entry) => entry.contractId === contractId)
        const reservation = reservationFor(runtime.projection, contractId, request.callId)
        let outcome: ReleaseSettlement['outcome'] = request.effect === 'not_effected' ? 'not_effected' : 'unknown'
        if (request.effect === 'completed' && contract) {
          const settled = readbackSettlesContract(contract, request.readback, reservation?.observedArtifactSri)
          outcome = settled === 'settled' ? 'settled' : 'unknown'
        }
        await persistReleaseRecord(agent, 'release_settlement', {
          // The settlement belongs to the contract the granted reservation
          // belonged to. Derive pins settledAtSeq to the durable event, so the
          // payload's placeholder cannot be forged by a replay.
          contractId,
          operation: request.operation,
          callId: request.callId,
          settledAtSeq: 0,
          readback: request.readback,
          outcome,
          settlement_source: 'effect',
        })
      },
      persistRestartIntent: async (toolAgent, intent) => {
        if (toolAgent.session !== agent.session) return false
        if (!sessionCwd(agent.session)) return false
        const snapshot = readPrivateLedger(privateLedgerRoot, ledgerContext(agent))
        if (snapshot.damaged || !snapshot.anchored) return false
        const durable = appendPrivateLedger(privateLedgerRoot, ledgerContext(agent), 'restart_intent', {
          resolution_call_id: intent.resolutionCallId,
          service_id: intent.serviceId,
          pre_generation: intent.preGeneration,
        })
        runtime.sync()
        return durable
      },
    }
    ownedTools.register(createEvidenceTool(evidenceOptions))
    ownedTools.register(createNativeFileObserver({
      fs: (ctx as unknown as Parameters<typeof createNativeFileObserver>[0]).fs,
      flush: (session) => ctx.sessions.flush(session as Session),
    }))
    ownedTools.register(createNativeGitObserver({ flush: (session) => ctx.sessions.flush(session as never) }))
    ownedTools.register(createTestReadinessObserver({
      getProjection: () => runtime.projection,
      fs: (ctx as unknown as Parameters<typeof createTestReadinessObserver>[0]).fs,
      flush: (session) => ctx.sessions.flush(session as Session),
    }))
    // An action execution is a tool authorization: the capability check runs
    // against this call's own full host validation, not a frozen attach-time
    // evaluation. The validation goes through runtime.sync so it shares the
    // entry's single result with the later authorization and release gates.
    const actionTool = createActionTool({
      ...evidenceOptions,
      hostCapability: (action) => {
        runtime.sync({ revalidateHostLock: true })
        return createHostCapabilityEvaluator(hostLocks.get(agent) ?? installedHostLock)(action)
      },
    })
    ownedTools.register({
      ...actionTool,
      // One publish decision crosses three host-lock gates (capability check,
      // mutation authorization, release pre-effect). They share THIS
      // execution's single full validation; the entry's end invalidates it,
      // so the next execution validates again and fail-closed semantics are
      // unchanged.
      execute: (...args: Parameters<typeof actionTool.execute>) =>
        runtime.runHostLockEntry(() => actionTool.execute(...args)),
    })
    ownedTools.register(createPrepareTool({
      getProjection: () => runtime.projection,
      hostCapability: (action) => {
        const evaluation = createHostCapabilityEvaluator(hostLocks.get(agent) ?? installedHostLock)(action)
        return { status: evaluation.status, reasonCode: evaluation.reasonCode }
      },
      commandTemplate: (action) => GIT_COMMAND_TEMPLATES[action as GitAdapterAction],
      // 0.6.0 fresh projection: prepare is a public read entry, so it must see
      // the input this step persisted — a pre-step sync alone is older than the
      // step's own root message, which is how a correct ID still missed.
      refreshProjection: async () => {
        const durable = await ctx.sessions.flush(agent.session)
        runtime.setDurability(durable)
        runtime.sync()
        return durable
      },
    }))
    ownedTools.register(createInterpretTool({
      getProjection: () => runtime.projection,
      refreshProjection: async () => {
        const durable = await ctx.sessions.flush(agent.session)
        runtime.setDurability(durable)
        runtime.sync()
        return durable
      },
    }))
    ownedTools.register(createReleaseTool({
      getProjection: () => runtime.projection,
      fetcher: evidenceOptions.fetcher,
      ...(evidenceOptions.allowLoopbackHttpRegistry ? { allowLoopbackHttpRegistry: true } : {}),
      persistSettlement: async (request) => persistReleaseRecord(request.agent as Agent, 'release_settlement', {
        contractId: request.contractId,
        operation: request.operation,
        callId: request.callId,
        settledAtSeq: 0,
        readback: request.readback,
        outcome: request.outcome,
        settlement_source: 'reconcile',
      }),
    }))
    ownedTools.register(createExternalOperationTool(
      (id, toolAgent) => readExternalOperation(ctx, toolAgent as Agent | undefined, id),
      () => evaluateExternalWaitCapability(hostLocks.get(agent) ?? installedHostLock),
    ))
    ownedTools.guard((exec) => {
      const privateDenial = privateStorageToolDenial(exec.name, exec.arguments, effectiveSessionCwd(agent.session),
        [activationBindingsRoot, ...(privateLedgerRoot ? [privateLedgerRoot] : [])], parsePatch)
      if (privateDenial) return privateDenial
      const goalAction = exec.name === 'update_goal'
        ? (exec.arguments as { action?: unknown } | undefined)?.action
        : undefined
      // A model-visible definition named `update_goal` whose parameters drift
      // from the pinned Goal contract is not the host-approved tool. When the
      // SDK supplies the resolved definition, fail closed before any Goal
      // completion can pass through a non-pinned shape.
      if (goalAction === 'complete' && exec.definition !== undefined && !isPinnedUpdateGoalDefinition(exec.definition)) {
        return 'Context Guard denial [unpinned_update_goal]: the update_goal tool definition does not match the pinned Goal contract.'
      }
      if (goalAction === 'complete') {
        runtime.sync()
        const modeFailure = runtime.projection.integrityViolations.find(code => code.startsWith('activation_'))
        if (modeFailure) return `[${modeFailure}] Session initial activation is unavailable; inspect/adopt its binding before certification.`
      }
      // A completion decision is a Goal/Stop authorization. Only the calls the
      // gate judges pay for this entry's own full host validation; every other
      // tool call is judged from the shared projection without rescanning.
      if (goalAction === 'complete' && runtime.projection.enabled) {
        runtime.sync({ revalidateHostLock: true })
      }
      return goalCompletionDenial(
        runtime.projection,
        exec.name,
        exec.arguments,
      )
    })
    } catch (error) {
      detach(agent)
      throw error
    }
  }
  ctx.on('agent/created', ({ agent, source, signal }) => {
    signal?.throwIfAborted()
    startSources.set(agent, source)
    return attach(agent, source)
  })
  // rc.2 does not replay creation when a plugin is enabled on live agents.
  // Attach existing agents once, without inventing a startup/resume cause.
  for (const agent of ctx.get?.('agents')?.list() ?? []) attach(agent)
  // T1 activation: the loop claims this step's input before persisting it, so
  // first-step injections are decided from the validated claim (pure preview)
  // and delivered INSIDE the same step batch, ahead of the root message. The
  // formal projection still derives only from durable events.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const durability = await ctx.sessions.flush(agent.session)
    const { runtime } = ensure(agent)
    runtime.setDurability(durability)
    runtime.sync()
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const injected: ReturnType<typeof createUserMessage>[] = []
    const delegated = isDelegatedSession(agent.session)
    let boundaryPending = !runtime.protocolV6Present
    const firstStep = previewFirstStepInjection(
      { activation: runtime.initialActivation ?? 'opt-in', enabled: runtime.projection.enabled, boundaryV5Present: runtime.protocolV5Present, boundaryV6Present: runtime.protocolV6Present, targetProtocol: 6, boundaryPresent: runtime.protocolV4Present, delegated, policy: runtime.projection.policy },
      claimedBatchHasRealRootInput(decision.messages),
    )
    if (firstStep) {
      injected.push(pluginNoticeMessage(firstStep.boundary, 'Context Guard recorded a replay version boundary'))
      if (runtime.lifecycle === 'armed') injected.push(pluginNoticeMessage(firstStep.guidance, 'Context Guard first-step protection guidance'))
      boundaryPending = false
    }
    // Read the auditable trigger set BEFORE consuming the arm: the consume
    // clears it, and the title must still name why this reminder exists.
    const armedRecoveryCauses = runtime.recoveryCauses ?? []
    if (runtime.projection.enabled && runtime.consumeRecovery()) {
      // Open work is judged by the SAME view the packet renders (DSH-RF-01):
      // in the default v6 ordinary lane a confirmed-observed closure has
      // nothing current to recover, while standing prohibitions and an
      // unavailable view still deserve their bounded reminder. Outside that
      // lane the historical pending/rejection semantics decide.
      const current = currentV6Feedback(runtime.projection)
      const standingConstraints = current
        ? Object.values(current.predicates).filter((state) => state === 'constraint_active').length
        : 0
      const hasOpenWork = current
        ? current.status !== 'observed' || standingConstraints > 0
        : [...runtime.projection.items.values()].some((item) => item.status === 'pending')
      const hasRejections = current === undefined
        && (runtime.projection.lastCheckpointRejections?.length ?? 0) > 0
      const recovery = hasOpenWork || hasRejections
        ? renderRecoveryPacket(runtime.projection, { charBudget: 4000 })
        : undefined
      const digest = recovery ? recoveryDigest(recovery, runtime.projection) : undefined
      if (recovery && digest !== runtime.projection.lastRecoveryDigest) {
        // Content dedup (v0.2.1): a rejection loop with an unchanged packet
        // injects once; new evidence or a new contract changes the digest and
        // is reminded again.
        runtime.projection.lastRecoveryDigest = digest
        // The first 0.5 write into a pre-0.5 session is the explicit version
        // cut: duties and certificates before it keep their historical rules.
        // At most one boundary rides per step, never one per injection path.
        if (boundaryPending && !delegated) {
          injected.push(pluginNoticeMessage(PROTOCOL_V6_NOTICE, 'Context Guard recorded a replay version boundary'))
          boundaryPending = false
        }
        // The title names the auditable trigger(s); an unknown cause renders
        // the neutral form instead of claiming compaction or resume that never
        // happened (DSH-RF-02).
        const title = recoveryTitle(armedRecoveryCauses)
        injected.push(createUserMessage({
          content: [{ type: 'text', text: `${title}\n${recovery}` }],
          source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: boundContextSummary('recovering open task requirements') },
        }))
      }
    }
    if (injected.length > 0) decision.messages = [...injected, ...decision.messages]
    return decision
  })
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const { runtime } = ensure(agent)
    const goals = qualifiedGoalService(agent)
    const session = agent.session
    const result = await handleGuardTurnStopping(agent, runtime, {
      flush: () => ctx.sessions.flush(agent.session),
      hostSupported: runtime.projection.hostStatus === 'supported',
      externalWaitCapability: evaluateExternalWaitCapability(hostLocks.get(agent) ?? installedHostLock),
      refreshExternalWaitCapability: () => evaluateExternalWaitCapability(hostLocks.get(agent) ?? installedHostLock),
      ...(goals ? { goalAccess: {
        get: async () => normalizeGoalState(await goals.get(agent)),
        disarm: async () => normalizeGoalState(await goals.disarm(agent)),
      } } : {}),
      ...(goals?.pause ? { pauseAccess: {
        get: async () => normalizeGoalState(await qualifiedGoalService(agent)?.get(agent)),
        pause: async ref => {
          if (qualifiedGoalService(agent) !== goals || !hostLocks.get(agent)?.goalAvailable || !hasPinnedUpdateGoalTool(agent)) return
          return normalizeGoalState(await goals.pause?.(agent, ref))
        },
      } } : {}),
      readExternalOperation: (id) => readExternalOperation(ctx, agent, id, runtime.projection),
    })
    if (result.startsWith('root_pause_') && result !== 'root_pause_routed' && result !== 'root_pause_already_attempted'
      && session === agent.session) {
      runtime.setDurability(false)
      // A passive host notice is visible without steering or queueing a turn.
      session.append('user/message', pluginNoticeMessage(PAUSE_UNCONFIRMED, PAUSE_UNCONFIRMED), { surfaceOp: 'append' })
      try { await ctx.sessions.flush(session) } catch { /* the live notice is still visible */ }
    }
  })
}

export function readExternalOperation(ctx: Context, agent: Agent | undefined, id: string,
  projection?: Pick<GuardProjection, 'jobLifecycle' | 'integrity'>): ExternalOperationSnapshot | undefined {
  if (!agent || !id) return undefined
  if (!agent.session || agent.id !== agent.session.id) return undefined
  let status: ExternalOperationSnapshot['status'] | undefined
  try {
    const service = agent.ctx.get('jobs') ?? ctx.get('jobs')
    if (service) {
      const row = service.get(JobId(id), agent.id)
      // Official unowned jobs are public; a present owner must match exactly.
      if (row && row.id === id && (row.owner === undefined || row.owner === agent.id)) {
        status = row.status === 'running' ? 'running'
          : row.status === 'stopping' ? 'pending'
            : row.status === 'completed' ? 'completed'
              : row.status === 'killed' || row.status === 'failed' ? 'failed' : 'unknown'
      }
    }
  } catch {
    // fall through to the durable settlement record below
  }
  // 0.2.1: the durable `job/settled` record outranks the process-local live
  // row for terminal outcomes — the registry does not survive a restart, the
  // persisted settlement does. A `completed` settlement only counts as
  // completed when the producer itself reported fulfilment; killed/failed
  // are explicit failures and an unreported completion is unconfirmed. A
  // settlement NEVER substitutes for resource cleanup, file readback, or
  // external side-effect acceptance — it only ends the wait.
  const job = projection?.jobLifecycle?.get(id)
  const settled = job?.settled
  let owned = false
  try { owned = ownedJobLifecycle(job, agent.id, snapshotSessionEvents(agent.session) as DerivedEnvelope[]) } catch { /* unavailable history grants no control */ }
  if (settled && owned && projection?.integrity === 'valid') {
    status = settled.status === 'completed'
      ? (settled.cause === 'producer' && settled.producerReported ? 'completed' : 'unknown')
      : 'failed'
  }
  if (!status) return undefined
  return { id, status, adapterId: 'dsh.jobs.v1' }
}

function optionalMarketOrigin(ctx: Context, agent: Agent): string | undefined {
  for (const owner of [agent.ctx, ctx] as unknown as Array<{ get?: (name: string) => unknown }>) {
    try {
      const service = owner.get?.('webServer') as { host?: unknown; port?: unknown } | undefined
      if (!service || (service.host !== '127.0.0.1' && service.host !== '::1')
        || typeof service.port !== 'number' || !Number.isInteger(service.port) || service.port < 1 || service.port > 65535) continue
      return `http://${service.host === '::1' ? '[::1]' : '127.0.0.1'}:${service.port}`
    } catch {
      // Headless profiles intentionally do not expose the Web carrier.
    }
  }
  return undefined
}

/** Build one host-approved plugin notice user/message for step-batch delivery. */
function pluginNoticeMessage(text: string, summaryLabel: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'context-guard', plugin: 'context-guard', form: 'notice', summary: boundContextSummary(summaryLabel) },
  })
}

interface OptionalGoalService {
  pause?(agent: Agent, ref: { id: string; revision: number }): unknown | Promise<unknown>
  get(agent: Agent): unknown | Promise<unknown>
  disarm(agent: Agent): unknown | Promise<unknown>
}

/** Validate one live tool definition against the pinned Goal tool contract. */
export function isPinnedUpdateGoalDefinition(tool: unknown): boolean {
  try {
    if (!tool || typeof tool !== 'object') return false
    const row = tool as Record<string, unknown>
    if (row.name !== 'update_goal' || typeof row.execute !== 'function') return false
    const parameters = row.parameters as Record<string, unknown> | undefined
    if (!parameters || parameters.type !== 'object' || !parameters.properties || typeof parameters.properties !== 'object') return false
    const fields = parameters.properties as Record<string, unknown>
    const requiredNames = parameters.required
    if (!Array.isArray(requiredNames)
      || JSON.stringify([...requiredNames].sort()) !== JSON.stringify(['action', 'goal_id', 'revision'])) return false
    if (JSON.stringify(Object.keys(fields).sort()) !== JSON.stringify([
      'action', 'blocked_reason', 'goal_id', 'max_goal_rounds', 'objective', 'revision',
    ])) return false
    const required = (name: string, type: string) => {
      const field = fields[name]
      return Boolean(field && typeof field === 'object'
        && (field as Record<string, unknown>).type === type
        && requiredNames.includes(name))
    }
    const action = fields.action as Record<string, unknown> | undefined
    return required('goal_id', 'string') && required('revision', 'number') && required('action', 'string')
      && Array.isArray(action?.enum)
      && JSON.stringify(action.enum) === JSON.stringify(['edit', 'pause', 'resume', 'complete', 'blocked'])
  } catch {
    return false
  }
}

export function hasPinnedUpdateGoalTool(agent: Agent): boolean {
  try {
    const runtime = (agent.ctx as unknown as { tools?: { get?: (name: string, scope?: unknown) => unknown } }).tools
    // Only the root's public entries are inspected. A PTC root exposes just its
    // program entry (run_code); its bindings are deliberately not enumerated,
    // so an unverifiable Goal schema fails closed here.
    return isPinnedUpdateGoalDefinition(runtime?.get?.('update_goal', agent))
  } catch {
    return false
  }
}

function optionalGoalService(ctx: Context, agent: Agent): OptionalGoalService | undefined {
  for (const owner of [agent.ctx, ctx] as unknown as Array<{ get?: (name: string) => unknown }>) {
    try {
      const service = owner.get?.('goals') as Partial<OptionalGoalService> | undefined
      if (service && typeof service.get === 'function' && typeof service.disarm === 'function') return service as OptionalGoalService
    } catch {
      // Optional peer: a profile without Goal must still load.
    }
  }
  return undefined
}

function normalizeGoalState(value: unknown): GoalActivationState | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const goal = (record.goal && typeof record.goal === 'object' ? record.goal : record) as Record<string, unknown>
  const id = goal.id
  const revision = goal.revision
  const phase = goal.phase
  const activation = record.activation ?? goal.activation
  if (typeof id !== 'string' || typeof revision !== 'number') return undefined
  if (!['active', 'paused', 'blocked', 'complete'].includes(String(phase))) return undefined
  if (activation !== 'armed' && activation !== 'disarmed') return undefined
  return { id, revision, phase: phase as GoalActivationState['phase'], activation }
}
