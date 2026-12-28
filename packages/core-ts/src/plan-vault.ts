import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { canonicalJson, computeFingerprintMerkleRoot } from './canonical-json.js'
import {
  DryCommitError,
  DryCommitErrorCode,
  type BlastRadius,
  type FileDiffPreview,
  type PolicyVerdict,
  type PreStateEntry,
} from './protocol.js'

export type PlanRecordState = 'STAGED' | 'COMMITTING' | 'CONSUMED'

export interface SealedPlanRecord<TArtifact = unknown> {
  readonly planToken: string
  readonly signature: string
  readonly sessionId: string
  readonly toolName: string
  readonly lockedArgs: unknown
  readonly preStateFingerprints: readonly PreStateEntry[]
  readonly merkleRoot: string
  readonly policyVerdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly artifact: TArtifact
  readonly createdAtEpochMs: number
  readonly expiresAtEpochMs: number
  state: PlanRecordState
}

export interface SealPlanInput<TArtifact> {
  readonly sessionId: string
  readonly toolName: string
  readonly lockedArgs: unknown
  readonly preStateFingerprints: readonly PreStateEntry[]
  readonly policyVerdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly artifact: TArtifact
  readonly ttlMs?: number
}

export interface PlanVaultOptions {
  readonly secret?: Buffer
  readonly defaultTtlMs?: number
  readonly maxActivePerSession?: number
  readonly cleanupIntervalMs?: number
  readonly onExpire?: (record: SealedPlanRecord<unknown>) => void
  readonly now?: () => number
}

const DEFAULT_TTL_MS = 300_000
const DEFAULT_MAX_ACTIVE_PER_SESSION = 32
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000

/**
 * In-memory vault holding cryptographically bound rehearsal records.
 * Enforces session binding, HMAC integrity, TTL expiration, and single-use consumption.
 */
export class PlanVault<TArtifact = unknown> {
  private readonly secret: Buffer
  private readonly defaultTtlMs: number
  private readonly maxActivePerSession: number
  private readonly onExpire?: (record: SealedPlanRecord<TArtifact>) => void
  private readonly now: () => number
  private readonly records = new Map<string, SealedPlanRecord<TArtifact>>()
  private readonly sessionTokens = new Map<string, string[]>()
  private cleanupTimer?: NodeJS.Timeout

  public constructor(options: PlanVaultOptions = {}) {
    this.secret = options.secret ?? randomBytes(32)
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS
    this.maxActivePerSession =
      options.maxActivePerSession ?? DEFAULT_MAX_ACTIVE_PER_SESSION
    this.onExpire = options.onExpire as
      | ((record: SealedPlanRecord<TArtifact>) => void)
      | undefined
    this.now = options.now ?? (() => Date.now())

    const intervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.pruneExpired()
      }, intervalMs)
      this.cleanupTimer.unref()
    }
  }

  public seal(input: SealPlanInput<TArtifact>): SealedPlanRecord<TArtifact> {
    const createdAtEpochMs = this.now()
    const expiresAtEpochMs = createdAtEpochMs + (input.ttlMs ?? this.defaultTtlMs)
    const merkleRoot = computeFingerprintMerkleRoot(input.preStateFingerprints)
    const signature = this.computeSignature({
      sessionId: input.sessionId,
      toolName: input.toolName,
      lockedArgs: input.lockedArgs,
      merkleRoot,
      expiresAtEpochMs,
    })

    const nonce = randomBytes(8).toString('hex')
    const shortTag = signature.slice(0, 8)
    const planToken = `pln_${createdAtEpochMs.toString(36)}_${nonce}_${shortTag}`

    const record: SealedPlanRecord<TArtifact> = {
      planToken,
      signature,
      sessionId: input.sessionId,
      toolName: input.toolName,
      lockedArgs: input.lockedArgs,
      preStateFingerprints: [...input.preStateFingerprints],
      merkleRoot,
      policyVerdict: input.policyVerdict,
      blastRadius: input.blastRadius,
      diffs: [...input.diffs],
      artifact: input.artifact,
      createdAtEpochMs,
      expiresAtEpochMs,
      state: 'STAGED',
    }

    this.records.set(planToken, record)
    this.trackSessionToken(input.sessionId, planToken)
    return record
  }

  /**
   * Validates existence, session ownership, TTL, HMAC integrity, and unused state.
   */
  public peek(planToken: string, sessionId: string): SealedPlanRecord<TArtifact> {
    const record = this.records.get(planToken)
    if (!record) {
      throw new DryCommitError(
        DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED,
        `Plan token '${planToken}' was not found or has expired. Re-run the original tool to rehearse again.`,
      )
    }

    if (record.sessionId !== sessionId) {
      throw new DryCommitError(
        DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED,
        `Plan token '${planToken}' is not valid for the current session.`,
      )
    }

    if (this.now() > record.expiresAtEpochMs) {
      this.evictRecord(planToken)
      throw new DryCommitError(
        DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED,
        `Plan token '${planToken}' has expired. Re-run the original tool to generate a fresh plan.`,
      )
    }

    const expectedSignature = this.computeSignature({
      sessionId: record.sessionId,
      toolName: record.toolName,
      lockedArgs: record.lockedArgs,
      merkleRoot: record.merkleRoot,
      expiresAtEpochMs: record.expiresAtEpochMs,
    })

    if (!this.safeEqualHex(record.signature, expectedSignature)) {
      this.evictRecord(planToken)
      throw new DryCommitError(
        DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED,
        `Plan token '${planToken}' failed cryptographic integrity verification.`,
      )
    }

    if (record.state !== 'STAGED') {
      throw new DryCommitError(
        DryCommitErrorCode.TOKEN_ALREADY_CONSUMED,
        `Plan token '${planToken}' has already been consumed or is currently committing.`,
      )
    }

    return record
  }

  /**
   * Atomically transitions a staged token to COMMITTING to prevent concurrent double-spends.
   */
  public beginCommit(planToken: string, sessionId: string): SealedPlanRecord<TArtifact> {
    const record = this.peek(planToken, sessionId)
    record.state = 'COMMITTING'
    return record
  }

  /**
   * Permanently marks an in-flight token as CONSUMED.
   */
  public completeCommit(planToken: string): void {
    const record = this.records.get(planToken)
    if (record) {
      record.state = 'CONSUMED'
    }
  }

  /**
   * Reverts a COMMITTING token back to STAGED only when no side effects were attempted.
   */
  public abortCommitToStaged(planToken: string): void {
    const record = this.records.get(planToken)
    if (record && record.state === 'COMMITTING') {
      record.state = 'STAGED'
    }
  }

  /**
   * Permanently invalidates a token (for example, after human rejection or detected state drift).
   */
  public invalidate(planToken: string): void {
    const record = this.records.get(planToken)
    if (record) {
      record.state = 'CONSUMED'
    }
  }

  public pruneExpired(): number {
    const now = this.now()
    let removed = 0
    for (const [token, record] of this.records.entries()) {
      if (record.state === 'COMMITTING') {
        continue
      }
      if (now > record.expiresAtEpochMs) {
        this.evictRecord(token)
        removed += 1
      }
    }
    return removed
  }

  public get size(): number {
    return this.records.size
  }

  public dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    for (const token of [...this.records.keys()]) {
      this.evictRecord(token)
    }
    this.sessionTokens.clear()
  }

  private computeSignature(parts: {
    sessionId: string
    toolName: string
    lockedArgs: unknown
    merkleRoot: string
    expiresAtEpochMs: number
  }): string {
    const payload = [
      parts.sessionId,
      parts.toolName,
      canonicalJson(parts.lockedArgs),
      parts.merkleRoot,
      String(parts.expiresAtEpochMs),
    ].join('|')
    return createHmac('sha256', this.secret).update(payload).digest('hex')
  }

  private safeEqualHex(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'hex')
    const bufB = Buffer.from(b, 'hex')
    if (bufA.length !== bufB.length || bufA.length === 0) {
      return false
    }
    return timingSafeEqual(bufA, bufB)
  }

  private trackSessionToken(sessionId: string, token: string): void {
    let tokens = this.sessionTokens.get(sessionId)
    if (!tokens) {
      tokens = []
      this.sessionTokens.set(sessionId, tokens)
    }
    tokens.push(token)
    while (tokens.length > this.maxActivePerSession) {
      const evictIdx = tokens.findIndex((candidate) => {
        const rec = this.records.get(candidate)
        return rec === undefined || rec.state !== 'COMMITTING'
      })
      if (evictIdx < 0) {
        // Every active token in this session is currently committing; never disrupt in-flight commits.
        break
      }
      const [oldest] = tokens.splice(evictIdx, 1)
      if (oldest) {
        this.evictRecord(oldest)
      }
    }
  }

  private evictRecord(planToken: string): void {
    const record = this.records.get(planToken)
    if (!record) {
      return
    }
    this.records.delete(planToken)
    const tokens = this.sessionTokens.get(record.sessionId)
    if (tokens) {
      const idx = tokens.indexOf(planToken)
      if (idx >= 0) {
        tokens.splice(idx, 1)
      }
      if (tokens.length === 0) {
        this.sessionTokens.delete(record.sessionId)
      }
    }
    if (record.state === 'CONSUMED') {
      return
    }
    try {
      this.onExpire?.(record)
    } catch {
      // Cleanup callbacks must never break vault eviction.
    }
  }
}
