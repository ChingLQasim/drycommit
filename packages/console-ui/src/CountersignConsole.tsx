import { useCallback, useEffect, useState } from 'react'
import { BlastRadiusCard } from './BlastRadiusCard'
import {
  DEMO_CIRCUIT_OPEN_RECEIPT,
  DEMO_TRUNCATION_RECEIPT,
  DEMO_WILDCARD_DELETE_RECEIPT,
} from './demo-fixtures'
import type {
  PendingReviewItem,
  RehearsalReceipt,
  ReviewDecisionResponse,
  ReviewsSnapshotPayload,
} from './types'

export interface CountersignConsoleProps {
  readonly apiBaseUrl?: string
  readonly initialItems?: readonly PendingReviewItem[]
  readonly enableSse?: boolean
}

type ConsoleTab = 'queue' | 'inspector'
type ConnectionState = 'connecting' | 'live' | 'offline'

function upsertItem(
  items: readonly PendingReviewItem[],
  incoming: PendingReviewItem,
): PendingReviewItem[] {
  const index = items.findIndex((item) => item.planToken === incoming.planToken)
  if (index === -1) {
    return [incoming, ...items]
  }
  const next = [...items]
  next[index] = incoming
  return next
}

function isRehearsalReceipt(value: unknown): value is RehearsalReceipt {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  const br = candidate.blastRadius as Record<string, unknown> | null | undefined
  return (
    candidate.protocol === 'drycommit/v1' &&
    typeof candidate.toolName === 'string' &&
    typeof candidate.policyVerdict === 'string' &&
    typeof br === 'object' &&
    br !== null &&
    typeof br.severity === 'string' &&
    typeof br.summary === 'string' &&
    typeof br.metrics === 'object' &&
    br.metrics !== null &&
    Array.isArray(br.warnings) &&
    Array.isArray(candidate.diffs)
  )
}

function isValidPendingReviewItem(value: unknown): value is PendingReviewItem {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.planToken === 'string' &&
    candidate.planToken.length > 0 &&
    typeof candidate.toolName === 'string' &&
    typeof candidate.status === 'string' &&
    isRehearsalReceipt(candidate.receipt)
  )
}

export function CountersignConsole({
  apiBaseUrl = '',
  initialItems = [],
  enableSse = true,
}: CountersignConsoleProps) {
  const [items, setItems] = useState<PendingReviewItem[]>([...initialItems])
  const [selectedToken, setSelectedToken] = useState<string | null>(
    initialItems[0]?.planToken ?? null,
  )
  const [activeTab, setActiveTab] = useState<ConsoleTab>('queue')
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    initialItems.length > 0 && !enableSse ? 'offline' : 'connecting',
  )
  const [submittingToken, setSubmittingToken] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Offline Receipt Inspector state.
  const [rawReceiptJson, setRawReceiptJson] = useState(() =>
    JSON.stringify(DEMO_WILDCARD_DELETE_RECEIPT, null, 2),
  )
  const [inspectedReceipt, setInspectedReceipt] =
    useState<RehearsalReceipt | null>(DEMO_WILDCARD_DELETE_RECEIPT)
  const [inspectorError, setInspectorError] = useState<string | null>(null)

  useEffect(() => {
    setSelectedToken((current) => {
      if (current && items.some((item) => item.planToken === current)) {
        return current
      }
      return items[0]?.planToken ?? null
    })
  }, [items])

  useEffect(() => {
    let cancelled = false
    const endpoint = `${apiBaseUrl}/api/reviews`
    if (typeof fetch === 'function') {
      fetch(endpoint)
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          const payload = (await response.json()) as ReviewsSnapshotPayload
          if (!cancelled && Array.isArray(payload.items)) {
            setItems(payload.items.filter(isValidPendingReviewItem))
            setConnectionState('live')
          }
        })
        .catch(() => {
          if (!cancelled) {
            setConnectionState('offline')
          }
        })
    } else {
      setConnectionState('offline')
    }

    if (!enableSse || typeof EventSource === 'undefined') {
      return () => {
        cancelled = true
      }
    }

    const source = new EventSource(`${apiBaseUrl}/api/events`)
    source.addEventListener('open', () => {
      if (!cancelled) {
        setConnectionState('live')
      }
    })
    source.addEventListener('snapshot', (event) => {
      try {
        const payload = JSON.parse(
          (event as MessageEvent<string>).data,
        ) as ReviewsSnapshotPayload
        if (!cancelled && Array.isArray(payload.items)) {
          setItems(payload.items.filter(isValidPendingReviewItem))
          setConnectionState('live')
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    })
    source.addEventListener('review-updated', (event) => {
      try {
        const item = JSON.parse((event as MessageEvent<string>).data) as unknown
        if (!cancelled && isValidPendingReviewItem(item)) {
          setItems((current) => upsertItem(current, item))
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    })
    source.addEventListener('error', () => {
      if (!cancelled) {
        setConnectionState('offline')
      }
    })

    return () => {
      cancelled = true
      source.close()
    }
  }, [apiBaseUrl, enableSse])

  const submitDecision = useCallback(
    async (planToken: string, approved: boolean, feedback: string) => {
      setActionError(null)
      setSubmittingToken(planToken)
      try {
        const response = await fetch(
          `${apiBaseUrl}/api/reviews/${encodeURIComponent(planToken)}/decision`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              approved,
              ...(feedback ? { feedback } : {}),
            }),
          },
        )
        if (!response.ok) {
          const text = await response.text()
          throw new Error(
            `Decision request failed (HTTP ${response.status}): ${text}`,
          )
        }
        const decision = (await response.json()) as ReviewDecisionResponse
        setItems((current) =>
          current.map((item) =>
            item.planToken === planToken
              ? {
                  ...item,
                  status: decision.status,
                  decidedAtEpochMs: decision.decidedAtEpochMs,
                  reviewerFeedback: decision.reviewerFeedback,
                }
              : item,
          ),
        )
      } catch (error) {
        setActionError(
          error instanceof Error ? error.message : 'Failed to submit decision.',
        )
      } finally {
        setSubmittingToken(null)
      }
    },
    [apiBaseUrl],
  )

  const handleInspectJson = (source: string) => {
    setRawReceiptJson(source)
    try {
      const parsed = JSON.parse(source) as unknown
      if (!isRehearsalReceipt(parsed)) {
        setInspectorError(
          'Expected a valid drycommit/v1 RehearsalReceipt JSON object.',
        )
        return
      }
      setInspectorError(null)
      setInspectedReceipt(parsed)
    } catch (error) {
      setInspectorError(
        error instanceof Error ? error.message : 'Invalid JSON payload.',
      )
    }
  }

  const loadDemo = (receipt: RehearsalReceipt) => {
    const serialized = JSON.stringify(receipt, null, 2)
    setRawReceiptJson(serialized)
    setInspectedReceipt(receipt)
    setInspectorError(null)
  }

  const selectedItem =
    items.find((item) => item.planToken === selectedToken) ?? null
  const pendingCount = items.filter(
    (item) => item.status === 'PENDING_COUNTERSIGN',
  ).length

  return (
    <div className="dc-console">
      <header className="dc-console-header">
        <div className="dc-brand">
          <span className="dc-brand-mark" aria-hidden="true">
            DC
          </span>
          <div>
            <h1 className="dc-brand-title">DryCommit Countersign Console</h1>
            <div className="dc-brand-sub">
              <span
                className={
                  connectionState === 'live'
                    ? 'dc-conn-dot dc-conn-dot--live'
                    : 'dc-conn-dot dc-conn-dot--offline'
                }
              />
              {connectionState === 'live'
                ? `Live gateway stream (${pendingCount} awaiting approval)`
                : 'Offline mode (use Receipt Inspector or start gateway console)'}
            </div>
          </div>
        </div>
        <div className="dc-console-controls" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'queue'}
            className={
              activeTab === 'queue' ? 'dc-btn dc-btn--tab-active' : 'dc-btn'
            }
            onClick={() => setActiveTab('queue')}
          >
            Approval Queue ({items.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'inspector'}
            className={
              activeTab === 'inspector' ? 'dc-btn dc-btn--tab-active' : 'dc-btn'
            }
            onClick={() => setActiveTab('inspector')}
          >
            Receipt Inspector
          </button>
        </div>
      </header>

      {activeTab === 'queue' ? (
        <div className="dc-console-body">
          <aside className="dc-sidebar" aria-label="Review queue">
            <div className="dc-section-label">Staged &amp; Recent Plans</div>
            {items.length === 0 ? (
              <div className="dc-empty">
                No staged plans yet. High-risk MCP actions will appear here for
                review.
              </div>
            ) : (
              items.map((item) => (
                <button
                  key={item.planToken}
                  type="button"
                  className={
                    item.planToken === selectedToken
                      ? 'dc-queue-item dc-queue-item--selected'
                      : 'dc-queue-item'
                  }
                  onClick={() => setSelectedToken(item.planToken)}
                >
                  <div className="dc-queue-item-top">
                    <span className="dc-queue-item-tool">{item.toolName}</span>
                    <span className="dc-badge dc-badge--neutral">
                      {item.status}
                    </span>
                  </div>
                  <div className="dc-queue-item-meta">
                    <span>{item.receipt.blastRadius.severity}</span>
                    <span>{item.planToken.slice(0, 18)}</span>
                  </div>
                </button>
              ))
            )}
          </aside>

          <main className="dc-main">
            {actionError && (
              <div className="dc-alert" role="alert">
                <span className="dc-alert-code">DECISION_ERROR</span>
                <span>{actionError}</span>
              </div>
            )}
            {selectedItem ? (
              <BlastRadiusCard
                receipt={selectedItem.receipt}
                justification={selectedItem.justification}
                lockedArgsPreview={selectedItem.lockedArgsPreview}
                reviewStatus={selectedItem.status}
                submitting={submittingToken === selectedItem.planToken}
                onApprove={(planToken) => submitDecision(planToken, true, '')}
                onReject={(planToken, feedback) =>
                  submitDecision(planToken, false, feedback)
                }
              />
            ) : (
              <div className="dc-empty">
                Select a staged plan from the queue, or switch to the Receipt
                Inspector to analyze any drycommit/v1 JSON receipt offline.
              </div>
            )}
          </main>
        </div>
      ) : (
        <main className="dc-main">
          <section className="dc-inspector-panel">
            <div className="dc-card-header">
              <div>
                <h2 className="dc-tool-name">Offline Receipt Inspector</h2>
                <div className="dc-brand-sub">
                  Paste any drycommit/v1 RehearsalReceipt JSON payload or load a
                  built-in scenario.
                </div>
              </div>
              <div className="dc-actions">
                <button
                  type="button"
                  className="dc-btn"
                  onClick={() => loadDemo(DEMO_WILDCARD_DELETE_RECEIPT)}
                >
                  Wildcard Delete
                </button>
                <button
                  type="button"
                  className="dc-btn"
                  onClick={() => loadDemo(DEMO_TRUNCATION_RECEIPT)}
                >
                  Dropped Exports
                </button>
                <button
                  type="button"
                  className="dc-btn"
                  onClick={() => loadDemo(DEMO_CIRCUIT_OPEN_RECEIPT)}
                >
                  Circuit Open
                </button>
              </div>
            </div>
            <textarea
              className="dc-textarea dc-inspector-textarea"
              aria-label="RehearsalReceipt JSON"
              value={rawReceiptJson}
              onChange={(event) => handleInspectJson(event.target.value)}
            />
            {inspectorError && (
              <div className="dc-alert" role="alert">
                <span className="dc-alert-code">INVALID_RECEIPT_JSON</span>
                <span>{inspectorError}</span>
              </div>
            )}
          </section>

          {inspectedReceipt && <BlastRadiusCard receipt={inspectedReceipt} />}
        </main>
      )}
    </div>
  )
}
