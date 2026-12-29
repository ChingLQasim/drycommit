import type {
  BlastRadius,
  BlastRadiusMetrics,
  BlastSeverity,
  ChangeType,
  DryCommitErrorCode,
  FileDiffPreview,
  PolicyVerdict,
  RehearsalReceipt,
} from '@drycommit/core'

export type {
  BlastRadius,
  BlastRadiusMetrics,
  BlastSeverity,
  ChangeType,
  DryCommitErrorCode,
  FileDiffPreview,
  PolicyVerdict,
  RehearsalReceipt,
}

export type ReviewItemStatus =
  | 'STAGED'
  | 'PENDING_COUNTERSIGN'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'DRIFTED'

export interface PendingReviewItem {
  readonly planToken: string
  readonly sessionId: string
  readonly toolName: string
  readonly lockedArgsPreview: string
  readonly justification?: string
  readonly receipt: RehearsalReceipt
  readonly status: ReviewItemStatus
  readonly createdAtEpochMs: number
  readonly expiresAtEpochMs: number
  readonly decidedAtEpochMs?: number
  readonly reviewerFeedback?: string
}

export interface ReviewDecisionRequest {
  readonly approved: boolean
  readonly feedback?: string
}

export interface ReviewDecisionResponse {
  readonly planToken: string
  readonly status: ReviewItemStatus
  readonly decidedAtEpochMs: number
  readonly reviewerFeedback?: string
}

export interface ReviewsSnapshotPayload {
  readonly items: readonly PendingReviewItem[]
}

export interface ReviewRemovedPayload {
  readonly planToken: string
}

export interface SseTicketResponse {
  readonly authRequired: boolean
  readonly ticket?: string
  readonly expiresAtEpochMs?: number
}
