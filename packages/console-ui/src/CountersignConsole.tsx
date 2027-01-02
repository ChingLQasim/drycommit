import { useCallback, useEffect, useRef, useState } from 'react'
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
  ReviewRemovedPayload,
  ReviewsSnapshotPayload,
  SseTicketResponse,
} from './types'

export interface CountersignConsoleProps {
  readonly apiBaseUrl?: string
  readonly authToken?: string
  readonly initialItems?: readonly PendingReviewItem[]
  readonly enableSse?: boolean
}

type ConsoleTab = 'queue' | 'inspector'
type ConnectionState = 'connecting' | 'live' | 'auth-required' | 'offline'

const CONSOLE_TOKEN_STORAGE_KEY = 'drycommit.console.token'
const BASE_RECONNECT_DELAY_MS = 2000
const MAX_RECONNECT_DELAY_MS = 30_000
const REQUEST_TIMEOUT_MS = 10_000
const SSE_CONNECT_TIMEOUT_MS = 15_000

function buildAuthHeaders(
  token: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) }
  if (token.length > 0) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

function readInitialBrowserToken(): string {
  if (typeof window === 'undefined') {
    return ''
  }
  const hash = window.location.hash
  if (hash.startsWith('#')) {
    const hashToken = new URLSearchParams(hash.slice(1)).get('token')?.trim()
    if (hashToken) {
      try {
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search,
        )
      } catch {
        // Ignore history API restrictions.
      }
      try {
        window.sessionStorage.setItem(CONSOLE_TOKEN_STORAGE_KEY, hashToken)
      } catch {
        // Ignore storage restrictions.
      }
      return hashToken
    }
  }
  try {
    return window.sessionStorage.getItem(CONSOLE_TOKEN_STORAGE_KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}

function saveBrowserToken(token: string): void {
  if (typeof window === 'undefined') {
    return
  }
  try {
    if (token.length > 0) {
      window.sessionStorage.setItem(CONSOLE_TOKEN_STORAGE_KEY, token)
    } else {
      window.sessionStorage.removeItem(CONSOLE_TOKEN_STORAGE_KEY)
    }
  } catch {
    // Ignore storage restrictions.
  }
}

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
  authToken,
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
  const [storedToken, setStoredToken] = useState<string>(() =>
    authToken ? '' : readInitialBrowserToken(),
  )
  const [tokenInput, setTokenInput] = useState('')
  const [authError, setAuthError] = useState<string | null>(null)
  const [reconnectNonce, setReconnectNonce] = useState(0)
  const [nextRetryDelayMs, setNextRetryDelayMs] = useState<number | null>(null)
  const retryAttemptRef = useRef(0)
  const connectionIdentityRef = useRef<string | null>(null)
  const decisionSeqRef = useRef(0)
  const [submittingToken, setSubmittingToken] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const effectiveToken = (authToken ?? storedToken).trim()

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
    const connectionIdentity = `${apiBaseUrl}\0${enableSse ? '1' : '0'}\0${effectiveToken}`
    if (connectionIdentityRef.current !== connectionIdentity) {
      connectionIdentityRef.current = connectionIdentity
      retryAttemptRef.current = 0
    }

    let cancelled = false
    let source: EventSource | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let connectTimeoutTimer: ReturnType<typeof setTimeout> | undefined
    let activeFetchController: AbortController | undefined
    let activeFetchTimeout: ReturnType<typeof setTimeout> | undefined

    const clearConnectTimeout = () => {
      if (connectTimeoutTimer !== undefined) {
        clearTimeout(connectTimeoutTimer)
        connectTimeoutTimer = undefined
      }
    }

    const clearFetchAbort = () => {
      if (activeFetchTimeout !== undefined) {
        clearTimeout(activeFetchTimeout)
        activeFetchTimeout = undefined
      }
      activeFetchController = undefined
    }

    const fetchWithTimeout = async <T,>(
      url: string,
      init: RequestInit | undefined,
      handleResponse: (response: Response) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController()
      activeFetchController = controller
      activeFetchTimeout = setTimeout(() => {
        controller.abort()
      }, REQUEST_TIMEOUT_MS)
      try {
        const response = await fetch(url, {
          ...(init ?? {}),
          signal: controller.signal,
        })
        return await handleResponse(response)
      } finally {
        if (activeFetchController === controller) {
          clearFetchAbort()
        }
      }
    }

    const markLive = () => {
      if (!cancelled) {
        clearConnectTimeout()
        retryAttemptRef.current = 0
        setNextRetryDelayMs(null)
        setConnectionState('live')
      }
    }

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer !== undefined) {
        return
      }
      const attempt = retryAttemptRef.current
      const delayMs = Math.min(
        BASE_RECONNECT_DELAY_MS * 2 ** attempt,
        MAX_RECONNECT_DELAY_MS,
      )
      if (delayMs < MAX_RECONNECT_DELAY_MS) {
        retryAttemptRef.current = attempt + 1
      }
      setNextRetryDelayMs(delayMs)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        if (!cancelled) {
          setNextRetryDelayMs(null)
          setConnectionState('connecting')
          setReconnectNonce((n) => n + 1)
        }
      }, delayMs)
    }

    const connect = async () => {
      if (typeof fetch !== 'function') {
        if (!cancelled) {
          setNextRetryDelayMs(null)
          setConnectionState('offline')
        }
        return
      }

      try {
        const startDecisionSeq = decisionSeqRef.current
        const reviewsResult = await fetchWithTimeout(
          `${apiBaseUrl}/api/reviews`,
          effectiveToken
            ? { headers: buildAuthHeaders(effectiveToken) }
            : undefined,
          async (response) => {
            if (response.status === 401) {
              return { kind: 'auth-required' as const }
            }
            if (!response.ok) {
              throw new Error(`HTTP ${response.status}`)
            }
            const payload = (await response.json()) as ReviewsSnapshotPayload
            return { kind: 'ok' as const, payload }
          },
        )
        if (cancelled) {
          return
        }
        if (reviewsResult.kind === 'auth-required') {
          setNextRetryDelayMs(null)
          setConnectionState('auth-required')
          setAuthError(
            effectiveToken
              ? 'Invalid console token (HTTP 401). Please verify your token and try again.'
              : null,
          )
          return
        }
        if (Array.isArray(reviewsResult.payload.items)) {
          const incoming = reviewsResult.payload.items.filter(
            isValidPendingReviewItem,
          )
          if (decisionSeqRef.current === startDecisionSeq) {
            setItems(incoming)
          } else {
            // Preserve local decisions committed while this snapshot fetch was in flight.
            setItems((current) => {
              const decidedByToken = new Map(
                current
                  .filter(
                    (item) =>
                      item.status === 'APPROVED' || item.status === 'REJECTED',
                  )
                  .map((item) => [item.planToken, item]),
              )
              return incoming.map((item) =>
                (item.status === 'PENDING_COUNTERSIGN' ||
                  item.status === 'STAGED') &&
                decidedByToken.has(item.planToken)
                  ? decidedByToken.get(item.planToken)!
                  : item,
              )
            })
          }
        }
        setAuthError(null)

        if (!enableSse || typeof EventSource === 'undefined') {
          markLive()
          return
        }

        let sseUrl = `${apiBaseUrl}/api/events`
        if (effectiveToken) {
          const ticketResult = await fetchWithTimeout(
            `${apiBaseUrl}/api/events/ticket`,
            {
              method: 'POST',
              headers: buildAuthHeaders(effectiveToken),
            },
            async (ticketRes) => {
              if (ticketRes.status === 401) {
                return { kind: 'auth-required' as const }
              }
              if (ticketRes.ok) {
                const ticketData = (await ticketRes.json()) as SseTicketResponse
                return {
                  kind: 'url' as const,
                  sseUrl: ticketData.ticket
                    ? `${apiBaseUrl}/api/events?ticket=${encodeURIComponent(ticketData.ticket)}`
                    : sseUrl,
                }
              }
              if (ticketRes.status === 404) {
                return {
                  kind: 'url' as const,
                  sseUrl: `${apiBaseUrl}/api/events?token=${encodeURIComponent(effectiveToken)}`,
                }
              }
              throw new Error(`Ticket request failed (HTTP ${ticketRes.status})`)
            },
          )
          if (cancelled) {
            return
          }
          if (ticketResult.kind === 'auth-required') {
            setNextRetryDelayMs(null)
            setConnectionState('auth-required')
            setAuthError('Invalid console token (HTTP 401).')
            return
          }
          sseUrl = ticketResult.sseUrl
        }

        if (cancelled) {
          return
        }

        source = new EventSource(sseUrl)
        source.addEventListener('open', () => {
          markLive()
        })
        source.addEventListener('snapshot', (event) => {
          try {
            const snap = JSON.parse(
              (event as MessageEvent<string>).data,
            ) as ReviewsSnapshotPayload
            if (!cancelled && Array.isArray(snap.items)) {
              setItems(snap.items.filter(isValidPendingReviewItem))
              markLive()
            }
          } catch {
            // Ignore malformed SSE payloads.
          }
        })
        source.addEventListener('review-updated', (event) => {
          try {
            const item = JSON.parse(
              (event as MessageEvent<string>).data,
            ) as unknown
            if (!cancelled && isValidPendingReviewItem(item)) {
              setItems((current) => upsertItem(current, item))
            }
          } catch {
            // Ignore malformed SSE payloads.
          }
        })
        source.addEventListener('review-removed', (event) => {
          try {
            const removed = JSON.parse(
              (event as MessageEvent<string>).data,
            ) as ReviewRemovedPayload
            if (
              !cancelled &&
              typeof removed?.planToken === 'string' &&
              removed.planToken.length > 0
            ) {
              setItems((current) =>
                current.filter((item) => item.planToken !== removed.planToken),
              )
            }
          } catch {
            // Ignore malformed SSE payloads.
          }
        })
        source.addEventListener('error', () => {
          clearConnectTimeout()
          if (cancelled) {
            return
          }
          setConnectionState('offline')
          source?.close()
          source = undefined
          scheduleReconnect()
        })

        connectTimeoutTimer = setTimeout(() => {
          connectTimeoutTimer = undefined
          if (cancelled) {
            return
          }
          setConnectionState('offline')
          source?.close()
          source = undefined
          scheduleReconnect()
        }, SSE_CONNECT_TIMEOUT_MS)
      } catch {
        clearConnectTimeout()
        if (!cancelled) {
          setConnectionState('offline')
          scheduleReconnect()
        }
      }
    }

    void connect()

    return () => {
      cancelled = true
      clearConnectTimeout()
      activeFetchController?.abort()
      clearFetchAbort()
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
      }
      source?.close()
      source = undefined
    }
  }, [apiBaseUrl, enableSse, effectiveToken, reconnectNonce])

  const handleAuthSubmit = (event: { preventDefault: () => void }) => {
    event.preventDefault()
    const trimmed = tokenInput.trim()
    if (!trimmed) {
      setAuthError('Please enter a non-empty console token.')
      return
    }
    saveBrowserToken(trimmed)
    setStoredToken(trimmed)
    setTokenInput('')
    setAuthError(null)
    connectionIdentityRef.current = null
    setNextRetryDelayMs(null)
    setConnectionState('connecting')
    setReconnectNonce((n) => n + 1)
  }

  const handleSignOut = () => {
    saveBrowserToken('')
    setStoredToken('')
    setItems([])
    setActionError(null)
    setAuthError(null)
    connectionIdentityRef.current = null
    setNextRetryDelayMs(null)
    setConnectionState('connecting')
    setReconnectNonce((n) => n + 1)
  }

  const submitDecision = useCallback(
    async (planToken: string, approved: boolean, feedback: string) => {
      setActionError(null)
      setSubmittingToken(planToken)
      try {
        const response = await fetch(
          `${apiBaseUrl}/api/reviews/${encodeURIComponent(planToken)}/decision`,
          {
            method: 'POST',
            headers: buildAuthHeaders(effectiveToken, {
              'Content-Type': 'application/json',
            }),
            body: JSON.stringify({
              approved,
              ...(feedback ? { feedback } : {}),
            }),
          },
        )
        if (response.status === 401) {
          setConnectionState('auth-required')
          setAuthError('Session token rejected (HTTP 401). Please authenticate again.')
          return
        }
        if (!response.ok) {
          const text = await response.text()
          throw new Error(
            `Decision request failed (HTTP ${response.status}): ${text}`,
          )
        }
        const decision = (await response.json()) as ReviewDecisionResponse
        decisionSeqRef.current += 1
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
    [apiBaseUrl, effectiveToken],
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
                : connectionState === 'auth-required'
                  ? 'Authentication required (enter console token)'
                  : connectionState === 'connecting'
                    ? 'Connecting to gateway stream...'
                    : nextRetryDelayMs !== null
                      ? `Offline mode — retrying in ${Math.round(nextRetryDelayMs / 1000)}s (use Receipt Inspector or start gateway console)`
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
          {!authToken && storedToken.length > 0 && (
            <button
              type="button"
              className="dc-btn"
              onClick={handleSignOut}
            >
              Sign Out
            </button>
          )}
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
            {connectionState === 'auth-required' && (
              <section className="dc-auth-panel" data-testid="auth-panel">
                <h2 className="dc-tool-name">Console Authentication Required</h2>
                <div className="dc-brand-sub">
                  Enter the gateway Bearer token (configured via{' '}
                  <code>--console-token</code> or{' '}
                  <code>DRYCOMMIT_CONSOLE_TOKEN</code>). You can also open this
                  page with <code>#token=&lt;token&gt;</code>; the fragment is
                  scrubbed immediately from the address bar.
                </div>
                {authError && (
                  <div className="dc-alert" role="alert">
                    <span className="dc-alert-code">AUTH_FAILED</span>
                    <span>{authError}</span>
                  </div>
                )}
                <form className="dc-auth-form" onSubmit={handleAuthSubmit}>
                  <input
                    type="password"
                    className="dc-input"
                    aria-label="Console auth token"
                    placeholder="Bearer token"
                    value={tokenInput}
                    onChange={(event) => setTokenInput(event.target.value)}
                    autoComplete="off"
                  />
                  <button type="submit" className="dc-btn dc-btn--approve">
                    Authenticate
                  </button>
                </form>
              </section>
            )}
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
