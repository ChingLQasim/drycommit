import type { PendingReviewItem, ReviewDecisionResponse, ReviewItemStatus } from '@drycommit/console-ui'
import type { RehearsalReceipt } from '@drycommit/core'

export type CountersignMode = 'console' | 'reject-unattended' | 'auto-approve'

export interface CountersignDecision {
  readonly approved: boolean
  readonly feedback?: string
}

export type CountersignHandler = (
  item: PendingReviewItem,
  signal?: AbortSignal,
) => Promise<CountersignDecision>

export type ReviewEvent =
  | { readonly type: 'snapshot'; readonly items: readonly PendingReviewItem[] }
  | { readonly type: 'review-updated'; readonly item: PendingReviewItem }

export interface CountersignBrokerOptions {
  readonly mode?: CountersignMode
  readonly handler?: CountersignHandler
  readonly maxHistoryItems?: number
  readonly now?: () => number
}

const DEFAULT_MAX_HISTORY_ITEMS = 200
const FINALIZED_STATUSES = new Set<ReviewItemStatus>([
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'DRIFTED',
])

interface Waiter {
  resolve: (decision: CountersignDecision) => void
  cleanup?: () => void
}

export class CountersignBroker {
  private readonly mode: CountersignMode
  private readonly handler?: CountersignHandler
  private readonly maxHistoryItems: number
  private readonly now: () => number
  private readonly items = new Map<string, PendingReviewItem>()
  private readonly waiters = new Map<string, Waiter>()
  private readonly listeners = new Set<(event: ReviewEvent) => void>()

  public constructor(options: CountersignBrokerOptions = {}) {
    this.mode = options.mode ?? (options.handler ? 'console' : 'reject-unattended')
    this.handler = options.handler
    this.maxHistoryItems = options.maxHistoryItems ?? DEFAULT_MAX_HISTORY_ITEMS
    this.now = options.now ?? (() => Date.now())
  }

  public registerStaged(input: {
    planToken: string
    sessionId: string
    toolName: string
    lockedArgsPreview: string
    receipt: RehearsalReceipt
    createdAtEpochMs: number
    expiresAtEpochMs: number
  }): PendingReviewItem {
    const item: PendingReviewItem = {
      planToken: input.planToken,
      sessionId: input.sessionId,
      toolName: input.toolName,
      lockedArgsPreview: input.lockedArgsPreview,
      receipt: input.receipt,
      status: 'STAGED',
      createdAtEpochMs: input.createdAtEpochMs,
      expiresAtEpochMs: input.expiresAtEpochMs,
    }
    this.items.set(item.planToken, item)
    this.pruneHistory()
    this.emit({ type: 'review-updated', item })
    return item
  }

  public async requestApproval(
    planToken: string,
    justification: string,
    signal?: AbortSignal,
  ): Promise<CountersignDecision> {
    const existing = this.items.get(planToken)
    if (!existing) {
      return {
        approved: false,
        feedback: `Review item '${planToken}' was not found.`,
      }
    }

    const pending: PendingReviewItem = {
      ...existing,
      justification,
      status: 'PENDING_COUNTERSIGN',
    }
    this.items.set(planToken, pending)
    this.emit({ type: 'review-updated', item: pending })

    if (this.handler) {
      const decision = await this.handler(pending, signal)
      this.recordOutcome(planToken, decision.approved ? 'APPROVED' : 'REJECTED', decision.feedback)
      return decision
    }

    if (this.mode === 'auto-approve') {
      const decision: CountersignDecision = {
        approved: true,
        feedback: 'Auto-approved by gateway configuration.',
      }
      this.recordOutcome(planToken, 'APPROVED', decision.feedback)
      return decision
    }

    if (this.mode === 'reject-unattended') {
      const decision: CountersignDecision = {
        approved: false,
        feedback:
          'No human countersign channel is configured on this MCP gateway (use --console-port or provide a countersignHandler).',
      }
      this.recordOutcome(planToken, 'REJECTED', decision.feedback)
      return decision
    }

    if (signal?.aborted) {
      const decision: CountersignDecision = {
        approved: false,
        feedback: 'Countersign request aborted before reviewer responded.',
      }
      this.recordOutcome(planToken, 'REJECTED', decision.feedback)
      return decision
    }

    return new Promise<CountersignDecision>((resolve) => {
      const onAbort = () => {
        this.waiters.delete(planToken)
        const decision: CountersignDecision = {
          approved: false,
          feedback: 'Countersign request aborted before reviewer responded.',
        }
        this.recordOutcome(planToken, 'REJECTED', decision.feedback)
        resolve(decision)
      }

      const waiter: Waiter = {
        resolve: (decision) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(decision)
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.set(planToken, waiter)
    })
  }

  public submitDecision(
    planToken: string,
    input: { approved: boolean; feedback?: string },
  ): ReviewDecisionResponse {
    const existing = this.items.get(planToken)
    if (!existing) {
      throw new Error(`Review item '${planToken}' not found.`)
    }
    if (existing.status !== 'PENDING_COUNTERSIGN' && existing.status !== 'STAGED') {
      throw new Error(
        `Review item '${planToken}' is already finalized with status '${existing.status}'.`,
      )
    }

    const status: ReviewItemStatus = input.approved ? 'APPROVED' : 'REJECTED'
    const decidedAtEpochMs = this.now()
    const feedback = input.feedback?.trim() || undefined
    const updated: PendingReviewItem = {
      ...existing,
      status,
      decidedAtEpochMs,
      ...(feedback ? { reviewerFeedback: feedback } : {}),
    }
    this.items.set(planToken, updated)
    this.pruneHistory()
    this.emit({ type: 'review-updated', item: updated })

    const waiter = this.waiters.get(planToken)
    if (waiter) {
      this.waiters.delete(planToken)
      waiter.resolve({ approved: input.approved, feedback })
    }

    return {
      planToken,
      status,
      decidedAtEpochMs,
      ...(feedback ? { reviewerFeedback: feedback } : {}),
    }
  }

  public markStatus(
    planToken: string,
    status: ReviewItemStatus,
    feedback?: string,
  ): void {
    const existing = this.items.get(planToken)
    if (!existing) {
      return
    }
    const waiter = this.waiters.get(planToken)
    if (waiter) {
      this.waiters.delete(planToken)
      waiter.resolve({
        approved: false,
        feedback: feedback ?? `Plan transitioned to status '${status}'.`,
      })
    }
    const updated: PendingReviewItem = {
      ...existing,
      status,
      decidedAtEpochMs: this.now(),
      ...(feedback ? { reviewerFeedback: feedback } : {}),
    }
    this.items.set(planToken, updated)
    this.pruneHistory()
    this.emit({ type: 'review-updated', item: updated })
  }

  public getReview(planToken: string): PendingReviewItem | undefined {
    return this.items.get(planToken)
  }

  public listReviews(): PendingReviewItem[] {
    return [...this.items.values()].sort(
      (a, b) => b.createdAtEpochMs - a.createdAtEpochMs,
    )
  }

  public subscribe(listener: (event: ReviewEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public dispose(): void {
    for (const [token, waiter] of this.waiters.entries()) {
      waiter.cleanup?.()
      waiter.resolve({
        approved: false,
        feedback: 'Gateway shut down while awaiting countersign.',
      })
      this.waiters.delete(token)
    }
    this.items.clear()
    this.listeners.clear()
  }

  private pruneHistory(): void {
    if (this.items.size <= this.maxHistoryItems) {
      return
    }
    for (const [token, item] of this.items.entries()) {
      if (this.items.size <= this.maxHistoryItems) {
        break
      }
      if (FINALIZED_STATUSES.has(item.status)) {
        this.items.delete(token)
      }
    }
  }

  private recordOutcome(
    planToken: string,
    status: 'APPROVED' | 'REJECTED',
    feedback?: string,
  ): void {
    const existing = this.items.get(planToken)
    if (!existing) {
      return
    }
    const updated: PendingReviewItem = {
      ...existing,
      status,
      decidedAtEpochMs: this.now(),
      ...(feedback ? { reviewerFeedback: feedback } : {}),
    }
    this.items.set(planToken, updated)
    this.pruneHistory()
    this.emit({ type: 'review-updated', item: updated })
  }

  private emit(event: ReviewEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Listener errors must never disrupt countersign processing.
      }
    }
  }
}
