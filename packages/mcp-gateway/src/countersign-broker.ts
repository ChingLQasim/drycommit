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
  | { readonly type: 'review-removed'; readonly planToken: string }

export interface CountersignBrokerOptions {
  readonly mode?: CountersignMode
  readonly handler?: CountersignHandler
  readonly maxHistoryItems?: number
  readonly maxPendingItems?: number
  readonly now?: () => number
}

const DEFAULT_MAX_HISTORY_ITEMS = 200
const DEFAULT_MAX_PENDING_ITEMS = 100
const MAX_TIMEOUT_MS = 2_147_483_647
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
  private readonly maxPendingItems: number
  private readonly now: () => number
  private readonly items = new Map<string, PendingReviewItem>()
  private readonly waiters = new Map<string, Waiter>()
  private readonly listeners = new Set<(event: ReviewEvent) => void>()

  public constructor(options: CountersignBrokerOptions = {}) {
    this.mode = options.mode ?? (options.handler ? 'console' : 'reject-unattended')
    this.handler = options.handler
    const maxHistoryItems = options.maxHistoryItems ?? DEFAULT_MAX_HISTORY_ITEMS
    if (!Number.isInteger(maxHistoryItems) || maxHistoryItems < 0) {
      throw new Error('CountersignBroker maxHistoryItems must be an integer >= 0.')
    }
    const maxPendingItems = options.maxPendingItems ?? DEFAULT_MAX_PENDING_ITEMS
    if (!Number.isInteger(maxPendingItems) || maxPendingItems < 1) {
      throw new Error('CountersignBroker maxPendingItems must be an integer >= 1.')
    }
    this.maxHistoryItems = maxHistoryItems
    this.maxPendingItems = maxPendingItems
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
    this.expireOverdueItems()
    this.enforcePendingLimit()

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
    this.emit({ type: 'review-updated', item })
    this.pruneHistory(item.planToken)
    return item
  }

  public async requestApproval(
    planToken: string,
    justification: string,
    signal?: AbortSignal,
  ): Promise<CountersignDecision> {
    this.expireOverdueItems()
    const existing = this.items.get(planToken)
    if (!existing) {
      return {
        approved: false,
        feedback: `Review item '${planToken}' was not found.`,
      }
    }
    if (existing.status === 'EXPIRED' || existing.expiresAtEpochMs <= this.now()) {
      const feedback =
        existing.reviewerFeedback ?? 'Plan review expired before reviewer responded.'
      if (existing.status !== 'EXPIRED') {
        this.markStatus(planToken, 'EXPIRED', feedback)
      }
      return { approved: false, feedback }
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
      let expiryTimer: NodeJS.Timeout | undefined
      const clearWaiterResources = () => {
        signal?.removeEventListener('abort', onAbort)
        if (expiryTimer !== undefined) {
          clearTimeout(expiryTimer)
          expiryTimer = undefined
        }
      }

      const onAbort = () => {
        this.waiters.delete(planToken)
        clearWaiterResources()
        const decision: CountersignDecision = {
          approved: false,
          feedback: 'Countersign request aborted before reviewer responded.',
        }
        this.recordOutcome(planToken, 'REJECTED', decision.feedback)
        resolve(decision)
      }

      const waiter: Waiter = {
        resolve: (decision) => {
          clearWaiterResources()
          resolve(decision)
        },
        cleanup: clearWaiterResources,
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const scheduleExpiryCheck = () => {
        const remainingMs = existing.expiresAtEpochMs - this.now()
        if (remainingMs <= 0) {
          this.markStatus(
            planToken,
            'EXPIRED',
            'Plan review expired before reviewer responded.',
          )
          return
        }
        const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS)
        expiryTimer = setTimeout(() => {
          expiryTimer = undefined
          if (this.waiters.get(planToken) !== waiter) {
            return
          }
          scheduleExpiryCheck()
        }, delayMs)
        expiryTimer.unref()
      }

      this.waiters.set(planToken, waiter)
      scheduleExpiryCheck()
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
    this.emit({ type: 'review-updated', item: updated })
    this.pruneHistory(planToken)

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
    this.emit({ type: 'review-updated', item: updated })
    this.pruneHistory(planToken)
  }

  public getReview(planToken: string): PendingReviewItem | undefined {
    this.expireOverdueItems()
    return this.items.get(planToken)
  }

  public listReviews(): PendingReviewItem[] {
    this.expireOverdueItems()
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

  private expireOverdueItems(): void {
    const now = this.now()
    let expiredAny = false
    for (const [token, item] of this.items.entries()) {
      if (FINALIZED_STATUSES.has(item.status) || item.expiresAtEpochMs > now) {
        continue
      }
      expiredAny = true
      const feedback = 'Plan review expired before reviewer responded.'
      const waiter = this.waiters.get(token)
      if (waiter) {
        this.waiters.delete(token)
        waiter.resolve({ approved: false, feedback })
      }
      const updated: PendingReviewItem = {
        ...item,
        status: 'EXPIRED',
        decidedAtEpochMs: now,
        reviewerFeedback: feedback,
      }
      this.items.set(token, updated)
      this.emit({ type: 'review-updated', item: updated })
    }
    if (expiredAny) {
      this.pruneHistory()
    }
  }

  private enforcePendingLimit(): void {
    let activeCount = 0
    for (const item of this.items.values()) {
      if (!FINALIZED_STATUSES.has(item.status)) {
        activeCount += 1
      }
    }
    while (activeCount >= this.maxPendingItems) {
      let victimToken: string | undefined
      let victimItem: PendingReviewItem | undefined
      for (const [token, item] of this.items.entries()) {
        if (FINALIZED_STATUSES.has(item.status)) {
          continue
        }
        if (item.status === 'STAGED') {
          victimToken = token
          victimItem = item
          break
        }
        if (victimToken === undefined) {
          victimToken = token
          victimItem = item
        }
      }
      if (victimToken === undefined || victimItem === undefined) {
        break
      }
      const feedback = 'Evicted because pending review queue exceeded maxPendingItems.'
      const waiter = this.waiters.get(victimToken)
      if (waiter) {
        this.waiters.delete(victimToken)
        waiter.resolve({ approved: false, feedback })
      }
      const evicted: PendingReviewItem = {
        ...victimItem,
        status: 'EXPIRED',
        decidedAtEpochMs: this.now(),
        reviewerFeedback: feedback,
      }
      this.items.set(victimToken, evicted)
      this.emit({ type: 'review-updated', item: evicted })
      activeCount -= 1
    }
  }

  private pruneHistory(excludeToken?: string): void {
    if (this.items.size <= this.maxHistoryItems) {
      return
    }
    for (const [token, item] of this.items.entries()) {
      if (this.items.size <= this.maxHistoryItems) {
        break
      }
      if (token === excludeToken) {
        continue
      }
      if (FINALIZED_STATUSES.has(item.status)) {
        this.items.delete(token)
        this.emit({ type: 'review-removed', planToken: token })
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
    this.emit({ type: 'review-updated', item: updated })
    this.pruneHistory(planToken)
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
