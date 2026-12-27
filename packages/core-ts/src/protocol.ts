export const DRYCOMMIT_PROTOCOL = 'drycommit/v1' as const
export const EXECUTION_PHASE_REHEARSAL = 'REHEARSAL_ONLY_NOT_COMMITTED' as const
export const ABSENT_FINGERPRINT = 'absent' as const

export type PolicyVerdict =
  | 'SELF_COMMITTABLE'
  | 'NEEDS_HUMAN_COUNTERSIGN'
  | 'HARD_BLOCKED'

export type BlastSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'

export type ChangeType = 'CREATE' | 'MODIFY' | 'DELETE' | 'CHMOD' | 'EXTERNAL'

export const DryCommitErrorCode = {
  TOKEN_NOT_FOUND_OR_EXPIRED: 'DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED',
  TOKEN_ALREADY_CONSUMED: 'DC_ERR_TOKEN_ALREADY_CONSUMED',
  STATE_DRIFT_CONFLICT: 'DC_ERR_STATE_DRIFT_CONFLICT',
  HUMAN_REJECTED: 'DC_ERR_HUMAN_REJECTED',
  THRASHING_CIRCUIT_OPEN: 'DC_ERR_THRASHING_CIRCUIT_OPEN',
} as const

export type DryCommitErrorCode =
  (typeof DryCommitErrorCode)[keyof typeof DryCommitErrorCode]

export class DryCommitError extends Error {
  public readonly code: DryCommitErrorCode
  public readonly details?: Record<string, unknown>

  public constructor(
    code: DryCommitErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(`[${code}] ${message}`)
    this.name = 'DryCommitError'
    this.code = code
    this.details = details
  }
}

export interface FileDiffPreview {
  readonly target: string
  readonly changeType: ChangeType
  readonly preStateFingerprint: string
  readonly preview: string
}

export interface BlastRadiusMetrics {
  readonly filesCreated: number
  readonly filesModified: number
  readonly filesDeleted: number
  readonly trackedDirtyFilesTouched: number
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly droppedExports?: readonly string[]
  readonly shrinkagePercent?: number
}

export interface BlastRadius {
  readonly severity: BlastSeverity
  readonly summary: string
  readonly metrics: BlastRadiusMetrics
  readonly warnings: readonly string[]
}

export interface RehearsalReceipt {
  readonly protocol: typeof DRYCOMMIT_PROTOCOL
  readonly executionPhase: typeof EXECUTION_PHASE_REHEARSAL
  readonly toolName: string
  readonly planToken: string | null
  readonly expiresAtEpochMs: number | null
  readonly policyVerdict: PolicyVerdict
  readonly errorCode?: DryCommitErrorCode
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly agentGuidance: string
}

export interface CommitStagedPlanInput {
  readonly planToken: string
  readonly justification: string
}

export interface CommitReceipt {
  readonly protocol: typeof DRYCOMMIT_PROTOCOL
  readonly planToken: string
  readonly toolName: string
  readonly status: 'COMMITTED'
  readonly summary: string
  readonly output: string
}

export interface PreStateEntry {
  readonly target: string
  readonly fingerprint: string
}

export const DEFAULT_AGENT_GUIDANCE =
  'Action NOT committed yet. Review warnings carefully: if unintended files or entities were matched, call the original tool again with narrower arguments. If the blast radius matches user intent, call commit_staged_plan(planToken, justification).'

export const HARD_BLOCKED_GUIDANCE =
  'Action HARD_BLOCKED by DryCommit safety policy and NOT staged. Do not retry the same destructive pattern; choose a safer, narrower approach or ask the user for clarification.'

export function buildRehearsalReceipt(input: {
  toolName: string
  planToken: string | null
  expiresAtEpochMs: number | null
  policyVerdict: PolicyVerdict
  errorCode?: DryCommitErrorCode
  blastRadius: BlastRadius
  diffs: readonly FileDiffPreview[]
  agentGuidance?: string
}): RehearsalReceipt {
  const receipt: RehearsalReceipt = {
    protocol: DRYCOMMIT_PROTOCOL,
    executionPhase: EXECUTION_PHASE_REHEARSAL,
    toolName: input.toolName,
    planToken: input.planToken,
    expiresAtEpochMs: input.expiresAtEpochMs,
    policyVerdict: input.policyVerdict,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    blastRadius: input.blastRadius,
    diffs: input.diffs,
    agentGuidance:
      input.agentGuidance ??
      (input.policyVerdict === 'HARD_BLOCKED'
        ? HARD_BLOCKED_GUIDANCE
        : DEFAULT_AGENT_GUIDANCE),
  }
  return receipt
}
