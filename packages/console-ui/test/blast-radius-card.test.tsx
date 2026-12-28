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

    // Wait for initial /api/reviews fetch to finish before dispatching SSE events.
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
  })
})
