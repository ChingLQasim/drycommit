import { useState } from 'react'
import type {
  BlastSeverity,
  PolicyVerdict,
  RehearsalReceipt,
  ReviewItemStatus,
} from './types'

export interface BlastRadiusCardProps {
  readonly receipt: RehearsalReceipt
  readonly justification?: string
  readonly lockedArgsPreview?: string
  readonly reviewStatus?: ReviewItemStatus
  readonly nowEpochMs?: number
  readonly submitting?: boolean
  readonly onApprove?: (planToken: string) => void | Promise<void>
  readonly onReject?: (planToken: string, feedback: string) => void | Promise<void>
}

const TERMINAL_STATUSES = new Set<ReviewItemStatus>([
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'DRIFTED',
])

function severityBadgeClass(severity: BlastSeverity): string {
  switch (severity) {
    case 'LOW':
      return 'dc-badge dc-badge--low'
    case 'MEDIUM':
      return 'dc-badge dc-badge--medium'
    case 'HIGH':
      return 'dc-badge dc-badge--high'
    case 'CRITICAL':
      return 'dc-badge dc-badge--critical'
  }
}

function verdictBadgeClass(verdict: PolicyVerdict): string {
  switch (verdict) {
    case 'SELF_COMMITTABLE':
      return 'dc-badge dc-badge--low'
    case 'NEEDS_HUMAN_COUNTERSIGN':
      return 'dc-badge dc-badge--high'
    case 'HARD_BLOCKED':
      return 'dc-badge dc-badge--critical'
  }
}

function statusBadgeClass(status: ReviewItemStatus): string {
  switch (status) {
    case 'APPROVED':
      return 'dc-badge dc-badge--low'
    case 'PENDING_COUNTERSIGN':
      return 'dc-badge dc-badge--high'
    case 'STAGED':
      return 'dc-badge dc-badge--accent'
    case 'REJECTED':
    case 'DRIFTED':
      return 'dc-badge dc-badge--critical'
    case 'EXPIRED':
      return 'dc-badge dc-badge--neutral'
  }
}

function formatShortFingerprint(fingerprint: string): string {
  if (fingerprint.length <= 22) {
    return fingerprint
  }
  return `${fingerprint.slice(0, 15)}...${fingerprint.slice(-6)}`
}

function formatTtlRemaining(
  expiresAtEpochMs: number | null,
  nowEpochMs: number,
): string | null {
  if (expiresAtEpochMs === null) {
    return null
  }
  const remainingMs = expiresAtEpochMs - nowEpochMs
  if (remainingMs <= 0) {
    return 'Expired'
  }
  const totalSeconds = Math.ceil(remainingMs / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s left`
  }
  return `${seconds}s left`
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('@@')) {
    return 'dc-diff-line dc-diff-line--hunk'
  }
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return 'dc-diff-line dc-diff-line--add'
  }
  if (line.startsWith('-') && !line.startsWith('---')) {
    return 'dc-diff-line dc-diff-line--del'
  }
  return 'dc-diff-line dc-diff-line--ctx'
}

export function BlastRadiusCard({
  receipt,
  justification,
  lockedArgsPreview,
  reviewStatus,
  nowEpochMs,
  submitting = false,
  onApprove,
  onReject,
}: BlastRadiusCardProps) {
  const [feedback, setFeedback] = useState('')
  const { blastRadius, diffs } = receipt
  const { metrics, warnings } = blastRadius
  const effectiveNow = nowEpochMs ?? Date.now()
  const ttlLabel = formatTtlRemaining(receipt.expiresAtEpochMs, effectiveNow)

  const canDecide =
    receipt.planToken !== null &&
    receipt.policyVerdict === 'NEEDS_HUMAN_COUNTERSIGN' &&
    (onApprove !== undefined || onReject !== undefined) &&
    (reviewStatus === undefined || !TERMINAL_STATUSES.has(reviewStatus))

  const handleApprove = () => {
    if (!receipt.planToken || !onApprove) {
      return
    }
    void onApprove(receipt.planToken)
  }

  const handleReject = () => {
    if (!receipt.planToken || !onReject) {
      return
    }
    void onReject(receipt.planToken, feedback.trim())
  }

  return (
    <article
      className="dc-root dc-card"
      data-testid="blast-radius-card"
      aria-label={`DryCommit rehearsal receipt for ${receipt.toolName}`}
    >
      <header className="dc-card-header">
        <div className="dc-card-title-group">
          <div className="dc-card-title-row">
            <h2 className="dc-tool-name">{receipt.toolName}</h2>
            <span className="dc-badge dc-badge--neutral">{receipt.protocol}</span>
            <span className="dc-badge dc-badge--accent">
              {receipt.executionPhase}
            </span>
          </div>
          <div className="dc-token-row">
            {receipt.planToken ? (
              <span className="dc-token-pill" data-testid="plan-token">
                {receipt.planToken}
              </span>
            ) : (
              <span
                className="dc-token-pill dc-token-pill--missing"
                data-testid="plan-token-missing"
              >
                NO TOKEN ISSUED
              </span>
            )}
            {ttlLabel && <span>{ttlLabel}</span>}
          </div>
        </div>
        <div className="dc-badges">
          <span
            className={severityBadgeClass(blastRadius.severity)}
            data-testid="severity-badge"
          >
            {blastRadius.severity}
          </span>
          <span
            className={verdictBadgeClass(receipt.policyVerdict)}
            data-testid="verdict-badge"
          >
            {receipt.policyVerdict}
          </span>
          {reviewStatus && (
            <span
              className={statusBadgeClass(reviewStatus)}
              data-testid="review-status-badge"
            >
              {reviewStatus}
            </span>
          )}
        </div>
      </header>

      {receipt.errorCode && (
        <div className="dc-alert" role="alert" data-testid="error-code-banner">
          <span className="dc-alert-code">{receipt.errorCode}</span>
          <span>
            This action was halted by DryCommit safety policy and cannot be committed.
          </span>
        </div>
      )}

      <p className="dc-summary">{blastRadius.summary}</p>

      <section aria-label="Blast radius metrics">
        <div className="dc-section-label">Blast Radius Metrics</div>
        <div className="dc-metrics-grid">
          <div className="dc-metric">
            <span className="dc-metric-label">Created</span>
            <span className="dc-metric-value">{metrics.filesCreated}</span>
          </div>
          <div className="dc-metric">
            <span className="dc-metric-label">Modified</span>
            <span className="dc-metric-value">{metrics.filesModified}</span>
          </div>
          <div className="dc-metric">
            <span className="dc-metric-label">Deleted</span>
            <span className="dc-metric-value">{metrics.filesDeleted}</span>
          </div>
          <div
            className={
              metrics.trackedDirtyFilesTouched > 0
                ? 'dc-metric dc-metric--danger'
                : 'dc-metric'
            }
            data-testid="dirty-tracked-metric"
          >
            <span className="dc-metric-label">Dirty Tracked</span>
            <span className="dc-metric-value">
              {metrics.trackedDirtyFilesTouched}
            </span>
          </div>
          <div className="dc-metric">
            <span className="dc-metric-label">Lines Added</span>
            <span className="dc-metric-value dc-metric-value--add">
              +{metrics.linesAdded}
            </span>
          </div>
          <div className="dc-metric">
            <span className="dc-metric-label">Lines Removed</span>
            <span className="dc-metric-value dc-metric-value--del">
              -{metrics.linesRemoved}
            </span>
          </div>
          {metrics.shrinkagePercent !== undefined && (
            <div
              className={
                metrics.shrinkagePercent >= 35
                  ? 'dc-metric dc-metric--danger'
                  : 'dc-metric'
              }
            >
              <span className="dc-metric-label">Line Shrinkage</span>
              <span className="dc-metric-value">
                -{Math.round(metrics.shrinkagePercent)}%
              </span>
            </div>
          )}
        </div>
      </section>

      {metrics.droppedExports && metrics.droppedExports.length > 0 && (
        <section aria-label="Dropped exports">
          <div className="dc-section-label">Dropped Exports</div>
          <div className="dc-chips" data-testid="dropped-exports">
            {metrics.droppedExports.map((symbol) => (
              <span className="dc-chip" key={symbol}>
                {symbol}
              </span>
            ))}
          </div>
        </section>
      )}

      {warnings.length > 0 && (
        <section aria-label="Safety warnings">
          <div className="dc-section-label">Warnings ({warnings.length})</div>
          <ul className="dc-warnings-list">
            {warnings.map((warning, index) => (
              <li
                key={`${index}-${warning.slice(0, 24)}`}
                className={
                  warning.startsWith('CRITICAL:')
                    ? 'dc-warning-item--critical'
                    : undefined
                }
              >
                {warning}
              </li>
            ))}
          </ul>
        </section>
      )}

      {lockedArgsPreview && (
        <details className="dc-disclosure">
          <summary>Locked Arguments (Cryptographically Bound)</summary>
          <pre className="dc-pre">{lockedArgsPreview}</pre>
        </details>
      )}

      {diffs.length > 0 && (
        <section aria-label="Diff previews">
          <div className="dc-section-label">Diff Previews ({diffs.length})</div>
          <div className="dc-diffs">
            {diffs.map((diff, index) => (
              <details
                key={`${diff.target}-${index}`}
                className="dc-diff-block"
                open={index < 3}
              >
                <summary className="dc-diff-summary">
                  <span className="dc-diff-summary-left">
                    <span className="dc-badge dc-badge--neutral">
                      {diff.changeType}
                    </span>
                    <span className="dc-diff-target">{diff.target}</span>
                  </span>
                  <span
                    className="dc-diff-fp"
                    title={diff.preStateFingerprint}
                  >
                    {formatShortFingerprint(diff.preStateFingerprint)}
                  </span>
                </summary>
                <div className="dc-diff-lines">
                  {diff.preview.split('\n').map((line, lineIndex) => (
                    <div
                      key={lineIndex}
                      className={classifyDiffLine(line)}
                    >
                      {line.length === 0 ? ' ' : line}
                    </div>
                  ))}
                </div>
              </details>
            ))}
          </div>
        </section>
      )}

      <div className="dc-guidance">{receipt.agentGuidance}</div>

      {canDecide && (
        <section
          className="dc-decision-panel"
          aria-label="Human countersign decision"
        >
          <div className="dc-section-label">Human Countersign Decision</div>
          {justification && (
            <div className="dc-justification">
              <strong>Agent justification:</strong> {justification}
            </div>
          )}
          <textarea
            className="dc-textarea"
            aria-label="Reviewer feedback"
            placeholder="Optional feedback for approval, or instructions guiding the agent after rejection..."
            value={feedback}
            disabled={submitting}
            onChange={(event) => setFeedback(event.target.value)}
          />
          <div className="dc-actions">
            {onApprove && (
              <button
                type="button"
                className="dc-btn dc-btn--approve"
                disabled={submitting}
                onClick={handleApprove}
              >
                Approve &amp; Commit
              </button>
            )}
            {onReject && (
              <button
                type="button"
                className="dc-btn dc-btn--reject"
                disabled={submitting}
                onClick={handleReject}
              >
                Reject Plan
              </button>
            )}
          </div>
        </section>
      )}
    </article>
  )
}
