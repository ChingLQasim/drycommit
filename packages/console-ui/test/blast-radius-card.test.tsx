// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BlastRadiusCard,
  CountersignConsole,
  DEMO_CIRCUIT_OPEN_RECEIPT,
  DEMO_REVIEW_ITEMS,
  DEMO_TRUNCATION_RECEIPT,
  DEMO_WILDCARD_DELETE_RECEIPT,
} from '../src/index'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('@drycommit/console-ui', () => {
  it('renders metrics, dirty tracked highlight, dropped exports, warnings, and diff lines', () => {
    render(
      <BlastRadiusCard
        receipt={{
          ...DEMO_TRUNCATION_RECEIPT,
          blastRadius: {
            ...DEMO_TRUNCATION_RECEIPT.blastRadius,
            metrics: {
              ...DEMO_TRUNCATION_RECEIPT.blastRadius.metrics,
              trackedDirtyFilesTouched: 2,
            },
          },
        }}
      />,
    )

    expect(screen.getByTestId('severity-badge').textContent).toBe('HIGH')
    expect(screen.getByTestId('verdict-badge').textContent).toBe(
      'NEEDS_HUMAN_COUNTERSIGN',
    )
    expect(screen.getByTestId('dirty-tracked-metric').textContent).toContain('2')
    expect(screen.getByTestId('dropped-exports').textContent).toContain(
      'verifyWebhook',
    )
    expect(screen.getByTestId('dropped-exports').textContent).toContain(
      'auditLog',
    )
    expect(
      screen.getByText('CRITICAL: File line count shrinks by 80% (threshold: 35%).'),
    ).toBeTruthy()
    expect(screen.getByText(/-export function verifyWebhook/)).toBeTruthy()
  })

  it('invokes onApprove and onReject with reviewer feedback', () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()

    render(
      <BlastRadiusCard
        receipt={DEMO_WILDCARD_DELETE_RECEIPT}
        justification="Delete temporary log files"
        onApprove={onApprove}
        onReject={onReject}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Approve & Commit/i }))
    expect(onApprove).toHaveBeenCalledWith(DEMO_WILDCARD_DELETE_RECEIPT.planToken)

    const textarea = screen.getByLabelText('Reviewer feedback')
    fireEvent.change(textarea, {
      target: { value: 'Restrict find to ./logs only.' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reject Plan/i }))
    expect(onReject).toHaveBeenCalledWith(
      DEMO_WILDCARD_DELETE_RECEIPT.planToken,
      'Restrict find to ./logs only.',
    )
  })

  it('renders HARD_BLOCKED circuit-open receipt without token or approve button', () => {
    const onApprove = vi.fn()
    render(
      <BlastRadiusCard
        receipt={DEMO_CIRCUIT_OPEN_RECEIPT}
        onApprove={onApprove}
      />,
    )

    expect(screen.getByTestId('plan-token-missing').textContent).toBe(
      'NO TOKEN ISSUED',
    )
    expect(screen.getByTestId('error-code-banner').textContent).toContain(
      'DC_ERR_THRASHING_CIRCUIT_OPEN',
    )
    expect(
      screen.queryByRole('button', { name: /Approve & Commit/i }),
    ).toBeNull()
  })

  it('supports offline Receipt Inspector JSON parsing and decision submission in CountersignConsole', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && url.includes('/decision')) {
        return new Response(
          JSON.stringify({
            planToken: DEMO_WILDCARD_DELETE_RECEIPT.planToken,
            status: 'REJECTED',
            decidedAtEpochMs: Date.now(),
            reviewerFeedback: 'Narrow scope to logs/',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: DEMO_REVIEW_ITEMS }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <CountersignConsole
        apiBaseUrl="http://127.0.0.1:4318"
        initialItems={DEMO_REVIEW_ITEMS}
        enableSse={false}
      />,
    )

    fireEvent.change(screen.getByLabelText('Reviewer feedback'), {
      target: { value: 'Narrow scope to logs/' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reject Plan/i }))

    await waitFor(() => {
      expect(screen.getByTestId('review-status-badge').textContent).toBe(
        'REJECTED',
      )
    })

    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:4318/api/reviews/${DEMO_WILDCARD_DELETE_RECEIPT.planToken}/decision`,
      expect.objectContaining({ method: 'POST' }),
    )

    fireEvent.click(screen.getByRole('tab', { name: /Receipt Inspector/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Dropped Exports' }))
    expect(screen.getByTestId('dropped-exports').textContent).toContain(
      'auditLog',
    )

    fireEvent.change(screen.getByLabelText('RehearsalReceipt JSON'), {
      target: { value: '{ invalid json' },
    })
    expect(screen.getByRole('alert').textContent).toContain('INVALID_RECEIPT_JSON')
  })

  it('ignores malformed SSE review-updated payloads without crashing and accepts valid updates [M3]', async () => {
    const listeners = new Map<string, Array<(ev: { data?: string }) => void>>()
    class MockEventSource {
      public constructor(_url: string) {}
      public addEventListener(type: string, cb: (ev: { data?: string }) => void) {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      }
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })),
    )

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)

    // Wait for initial /api/reviews fetch and EventSource registration, then open stream.
    await waitFor(() => {
      expect(listeners.has('open')).toBe(true)
    })
    act(() => {
      for (const cb of listeners.get('open') ?? []) {
        cb({})
      }
    })
    await waitFor(() => {
      expect(screen.getByText(/Live gateway stream/i)).toBeTruthy()
    })

    const dispatch = (type: string, payload: unknown) => {
      act(() => {
        for (const cb of listeners.get(type) ?? []) {
          cb({ data: JSON.stringify(payload) })
        }
      })
    }

    // Malformed event missing receipt.blastRadius must be safely ignored.
    dispatch('review-updated', { planToken: 'pln_broken', toolName: 'bash', status: 'STAGED' })
    expect(screen.getByText(/No staged plans yet/i)).toBeTruthy()

    // Valid event must render cleanly and auto-select.
    dispatch('review-updated', DEMO_REVIEW_ITEMS[0])
    await waitFor(() => {
      expect(screen.getByTestId('plan-token').textContent).toBe(
        DEMO_WILDCARD_DELETE_RECEIPT.planToken,
      )
    })

    // review-removed event must remove ghost entries from the list.
    dispatch('review-removed', { planToken: DEMO_WILDCARD_DELETE_RECEIPT.planToken })
    await waitFor(() => {
      expect(screen.getByText(/No staged plans yet/i)).toBeTruthy()
    })
  })

  it('handles HTTP 401 auth prompt, exchanges Bearer token for SSE ticket, and sends auth on decisions [H1]', async () => {
    window.sessionStorage.clear()
    const createdSseUrls: string[] = []
    class MockEventSource {
      public constructor(url: string) {
        createdSseUrls.push(url)
      }
      public addEventListener(_type: string, _cb: (ev: { data?: string }) => void) {}
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const auth = headers.get('Authorization')
      if (auth !== 'Bearer top-secret') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
      }
      if (url.endsWith('/api/events/ticket') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            authRequired: true,
            ticket: 'sse_one_time_123',
            expiresAtEpochMs: Date.now() + 30_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/decision') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            planToken: DEMO_WILDCARD_DELETE_RECEIPT.planToken,
            status: 'APPROVED',
            decidedAtEpochMs: Date.now(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [DEMO_REVIEW_ITEMS[0]] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)

    // Unauthenticated 401 must show auth panel and must NOT open EventSource.
    await waitFor(() => {
      expect(screen.getByTestId('auth-panel')).toBeTruthy()
    })
    expect(createdSseUrls).toEqual([])

    fireEvent.change(screen.getByLabelText('Console auth token'), {
      target: { value: 'top-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Authenticate' }))

    await waitFor(() => {
      expect(screen.getByTestId('plan-token').textContent).toBe(
        DEMO_WILDCARD_DELETE_RECEIPT.planToken,
      )
    })
    expect(createdSseUrls).toEqual([
      'http://127.0.0.1:4318/api/events?ticket=sse_one_time_123',
    ])

    fireEvent.click(screen.getByRole('button', { name: /Approve & Commit/i }))
    await waitFor(() => {
      expect(screen.getByTestId('review-status-badge').textContent).toBe('APPROVED')
    })

    const decisionCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/decision'),
    )
    expect(decisionCall).toBeTruthy()
    expect(new Headers(decisionCall?.[1]?.headers).get('Authorization')).toBe(
      'Bearer top-secret',
    )
    window.sessionStorage.clear()
  })

  it('extracts #token fragment into sessionStorage and scrubs URL hash [H1]', async () => {
    window.sessionStorage.clear()
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    window.location.hash = '#token=hash-secret-42'

    class MockEventSource {
      public constructor(_url: string) {}
      public addEventListener(type: string, cb: (ev: { data?: string }) => void) {
        if (type === 'open') {
          queueMicrotask(() => cb({}))
        }
      }
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/events/ticket')) {
        return new Response(
          JSON.stringify({ authRequired: true, ticket: 'sse_hash_1' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)

    await waitFor(() => {
      expect(screen.getByText(/Live gateway stream/i)).toBeTruthy()
    })
    expect(replaceSpy).toHaveBeenCalled()
    expect(window.location.hash).toBe('')
    expect(window.sessionStorage.getItem('drycommit.console.token')).toBe(
      'hash-secret-42',
    )
    const reviewsCall = fetchMock.mock.calls[0]
    expect(new Headers(reviewsCall?.[1]?.headers).get('Authorization')).toBe(
      'Bearer hash-secret-42',
    )
    replaceSpy.mockRestore()
    window.sessionStorage.clear()
  })

  it('stays in connecting state until SSE open or snapshot fires [L1]', async () => {
    const listeners = new Map<string, Array<(ev: { data?: string }) => void>>()
    let eventSourceCreated = false
    class MockEventSource {
      public constructor(_url: string) {
        eventSourceCreated = true
      }
      public addEventListener(type: string, cb: (ev: { data?: string }) => void) {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      }
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })),
    )

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)

    await waitFor(() => {
      expect(eventSourceCreated).toBe(true)
    })

    expect(screen.queryByText(/Live gateway stream/i)).toBeNull()
    expect(screen.getByText(/Connecting to gateway stream/i)).toBeTruthy()

    act(() => {
      for (const cb of listeners.get('open') ?? []) {
        cb({})
      }
    })

    await waitFor(() => {
      expect(screen.getByText(/Live gateway stream/i)).toBeTruthy()
    })
  })

  it('reconnects with exponential backoff after /api/reviews fetch failures and skips auto-retry on 401 [M1]', async () => {
    vi.useFakeTimers()
    const listeners = new Map<string, Array<(ev: { data?: string }) => void>>()
    let eventSourceCreated = false
    class MockEventSource {
      public constructor(_url: string) {
        eventSourceCreated = true
      }
      public addEventListener(type: string, cb: (ev: { data?: string }) => void) {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      }
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)

    let reviewAttempts = 0
    const fetchMock = vi.fn(async () => {
      reviewAttempts += 1
      if (reviewAttempts <= 2) {
        throw new TypeError('Failed to fetch')
      }
      return new Response(JSON.stringify({ items: [DEMO_REVIEW_ITEMS[0]] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(reviewAttempts).toBe(1)
    expect(screen.getByText(/Offline mode/i)).toBeTruthy()

    // First retry fires after 2000ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(reviewAttempts).toBe(2)

    // Second retry uses 4000ms backoff, so after 2000ms it must not have fired yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(reviewAttempts).toBe(2)

    // Remaining 2000ms triggers the 3rd fetch and establishes EventSource.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(reviewAttempts).toBe(3)
    expect(eventSourceCreated).toBe(true)

    act(() => {
      for (const cb of listeners.get('open') ?? []) {
        cb({})
      }
    })
    expect(screen.getByText(/Live gateway stream/i)).toBeTruthy()
    expect(screen.getByTestId('plan-token').textContent).toBe(
      DEMO_WILDCARD_DELETE_RECEIPT.planToken,
    )

    // HTTP 401 must NOT auto-retry.
    cleanup()
    const authFetchMock = vi.fn(
      async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    )
    vi.stubGlobal('fetch', authFetchMock)

    render(<CountersignConsole apiBaseUrl="http://127.0.0.1:4318" enableSse />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('auth-panel')).toBeTruthy()
    expect(authFetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(authFetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries transient /api/events/ticket 500 without falling back to ?token= while keeping REST decisions actionable [L4]', async () => {
    vi.useFakeTimers()
    const createdSseUrls: string[] = []
    const listeners = new Map<string, Array<(ev: { data?: string }) => void>>()
    class MockEventSource {
      public constructor(url: string) {
        createdSseUrls.push(url)
      }
      public addEventListener(type: string, cb: (ev: { data?: string }) => void) {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      }
      public close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource)

    let ticketAttempts = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/events/ticket') && init?.method === 'POST') {
        ticketAttempts += 1
        if (ticketAttempts === 1) {
          return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
            status: 500,
          })
        }
        return new Response(
          JSON.stringify({
            authRequired: true,
            ticket: 'sse_recovered_1',
            expiresAtEpochMs: Date.now() + 30_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/decision') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            planToken: DEMO_WILDCARD_DELETE_RECEIPT.planToken,
            status: 'APPROVED',
            decidedAtEpochMs: Date.now(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [DEMO_REVIEW_ITEMS[0]] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <CountersignConsole
        apiBaseUrl="http://127.0.0.1:4318"
        authToken="secret-tok"
        enableSse
      />,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Plan loaded from REST stays visible, and NO ?token= query downgrade happens.
    expect(screen.getByTestId('plan-token').textContent).toBe(
      DEMO_WILDCARD_DELETE_RECEIPT.planToken,
    )
    expect(createdSseUrls).toEqual([])

    // Reviewer can still approve over REST while SSE ticket retries.
    fireEvent.click(screen.getByRole('button', { name: /Approve & Commit/i }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('review-status-badge').textContent).toBe('APPROVED')

    // After 2000ms retry, ticket succeeds and EventSource connects with one-time ticket.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(createdSseUrls).toEqual([
      'http://127.0.0.1:4318/api/events?ticket=sse_recovered_1',
    ])

    act(() => {
      for (const cb of listeners.get('open') ?? []) {
        cb({})
      }
    })
    expect(screen.getByText(/Live gateway stream/i)).toBeTruthy()
  })
})
