import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DryCommitErrorCode,
  type CommitReceipt,
  type RehearsalReceipt,
} from '@drycommit/core'
import {
  COMMIT_STAGED_PLAN_TOOL_NAME,
  CountersignBroker,
  DryCommitMcpGateway,
  ReviewHttpServer,
  validateAndCompilePolicy,
} from '../src/index.js'

interface TestHarness {
  downstreamClient: Client
  gateway: DryCommitMcpGateway
  reviewServer?: ReviewHttpServer
  records: Map<string, string>
  stats: {
    getRecordCalls: number
    updateRecordCalls: number
    executeSqlCalls: number
  }
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function createHarness(options?: {
  withHttpConsole?: boolean
  authToken?: string
  maxRehearsalAttempts?: number
}): Promise<TestHarness> {
  const records = new Map<string, string>([
    ['doc-1', 'line 1\nline 2\nline 3'],
    ['doc-2', 'alpha\nbeta\ngamma'],
  ])
  const stats = {
    getRecordCalls: 0,
    updateRecordCalls: 0,
    executeSqlCalls: 0,
  }

  const upstreamServer = new Server(
    { name: 'mock-upstream', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )

  upstreamServer.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'get_record',
        description: 'Fetch a record by ID.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'update_record',
        description: 'Overwrite a record by ID.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['id', 'content'],
        },
        annotations: { destructiveHint: true },
      },
      {
        name: 'execute_sql',
        description: 'Run SQL statement.',
        inputSchema: {
          type: 'object',
          properties: { sql: { type: 'string' } },
          required: ['sql'],
        },
        annotations: { destructiveHint: true },
      },
    ],
  }))

  upstreamServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params
    if (name === 'get_record') {
      stats.getRecordCalls += 1
      const id = String(args.id ?? '')
      return {
        isError: false,
        content: [{ type: 'text', text: records.get(id) ?? '' }],
      }
    }
    if (name === 'update_record') {
      stats.updateRecordCalls += 1
      const id = String(args.id ?? '')
      const content = String(args.content ?? '')
      records.set(id, content)
      return {
        isError: false,
        content: [{ type: 'text', text: `updated:${id}` }],
      }
    }
    if (name === 'execute_sql') {
      stats.executeSqlCalls += 1
      return {
        isError: false,
        content: [{ type: 'text', text: `executed:${String(args.sql ?? '')}` }],
      }
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool ${name}` }],
    }
  })

  const [upClientTransport, upServerTransport] = InMemoryTransport.createLinkedPair()
  await upstreamServer.connect(upServerTransport)

  const upstreamClient = new Client(
    { name: 'gateway-upstream-client', version: '0.1.0' },
    { capabilities: {} },
  )
  await upstreamClient.connect(upClientTransport)

  const broker = new CountersignBroker({
    mode: options?.withHttpConsole ? 'console' : 'reject-unattended',
  })

  let reviewServer: ReviewHttpServer | undefined
  if (options?.withHttpConsole) {
    reviewServer = new ReviewHttpServer({
      broker,
      host: '127.0.0.1',
      port: 0,
      authToken: options.authToken,
    })
    await reviewServer.start()
  }

  const gateway = new DryCommitMcpGateway({
    upstreamClient,
    broker,
    policy: {
      maxRehearsalAttempts: options?.maxRehearsalAttempts ?? 3,
    },
  })

  const [downClientTransport, downServerTransport] = InMemoryTransport.createLinkedPair()
  await gateway.connect(downServerTransport)

  const downstreamClient = new Client(
    { name: 'test-agent-client', version: '0.1.0' },
    { capabilities: {} },
  )
  await downstreamClient.connect(downClientTransport)

  const close = async () => {
    await Promise.allSettled([
      downstreamClient.close(),
      gateway.close(),
      upstreamServer.close(),
      reviewServer ? reviewServer.close() : Promise.resolve(),
    ])
  }
  cleanups.push(close)

  return {
    downstreamClient,
    gateway,
    reviewServer,
    records,
    stats,
    close,
  }
}

function getText(result: unknown): string {
  const rec = result as { content?: Array<{ type: string; text?: string }> }
  return rec.content?.find((b) => b.type === 'text')?.text ?? ''
}

describe('@drycommit/mcp-gateway integration', () => {
  it('enforces Invariant 1 (N upstream tools untouched + 1 commit_staged_plan) and read-only bypass', async () => {
    const h = await createHarness()

    const listed = await h.downstreamClient.listTools()
    expect(listed.tools.map((t) => t.name)).toEqual([
      'get_record',
      'update_record',
      'execute_sql',
      COMMIT_STAGED_PLAN_TOOL_NAME,
    ])

    const commitTool = listed.tools.find(
      (t) => t.name === COMMIT_STAGED_PLAN_TOOL_NAME,
    )!
    expect(commitTool.inputSchema.additionalProperties).toBe(false)
    expect(Object.keys(commitTool.inputSchema.properties ?? {})).toEqual([
      'planToken',
      'justification',
    ])

    const readResult = await h.downstreamClient.callTool({
      name: 'get_record',
      arguments: { id: 'doc-1' },
    })
    expect(readResult.isError).toBe(false)
    expect(getText(readResult)).toBe('line 1\nline 2\nline 3')
    expect(h.stats.getRecordCalls).toBe(1)
  })

  it('performs preflight read-before-write rehearsal and blocks TOCTOU drift conflicts', async () => {
    const h = await createHarness()

    const rehearseResult = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-1', content: 'line 1\nline 2 updated\nline 3' },
    })
    expect(rehearseResult.isError).toBe(false)
    const receipt = JSON.parse(getText(rehearseResult)) as RehearsalReceipt
    expect(receipt.protocol).toBe('drycommit/v1')
    expect(receipt.executionPhase).toBe('REHEARSAL_ONLY_NOT_COMMITTED')
    expect(receipt.planToken).toBeTruthy()
    expect(receipt.diffs[0]?.preStateFingerprint).toMatch(/^sha256:/)
    expect(h.stats.getRecordCalls).toBe(1)
    expect(h.stats.updateRecordCalls).toBe(0)
    expect(h.records.get('doc-1')).toBe('line 1\nline 2\nline 3')

    // Simulate concurrent external edit between rehearsal and commit.
    h.records.set('doc-1', 'externally modified!')

    const commitResult = await h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: {
        planToken: receipt.planToken,
        justification: 'Applying update after inspecting diff.',
      },
    })
    expect(commitResult.isError).toBe(true)
    expect(getText(commitResult)).toContain(
      DryCommitErrorCode.STATE_DRIFT_CONFLICT,
    )
    expect(h.stats.updateRecordCalls).toBe(0)
    expect(h.records.get('doc-1')).toBe('externally modified!')
  })

  it('serves built console-ui over HTTP and completes approve, reject, replay, and extra-arg checks', async () => {
    const h = await createHarness({ withHttpConsole: true })
    const consoleUrl = h.reviewServer!.url

    const htmlResponse = await fetch(`${consoleUrl}/`)
    expect(htmlResponse.status).toBe(200)
    const html = await htmlResponse.text()
    expect(html).toContain('DryCommit Countersign Console')

    // 1. Extra business argument rejection on commit_staged_plan.
    const extraArgRes = await h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: {
        planToken: 'pln_fake',
        justification: 'Sneaking business arg',
        content: 'malicious override',
      },
    })
    expect(extraArgRes.isError).toBe(true)
    expect(getText(extraArgRes)).toContain('rejects business/extra arguments')

    // 2. Approval flow via HTTP console.
    const rehearseApprove = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-1', content: 'approved content' },
    })
    const approveReceipt = JSON.parse(getText(rehearseApprove)) as RehearsalReceipt
    const approveToken = approveReceipt.planToken!

    const commitPromise = h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: {
        planToken: approveToken,
        justification: 'Intent matches user request.',
      },
    })

    // Poll until status transitions to PENDING_COUNTERSIGN.
    let pendingFound = false
    for (let i = 0; i < 40; i += 1) {
      const reviewsResp = await fetch(`${consoleUrl}/api/reviews`)
      const reviewsJson = (await reviewsResp.json()) as {
        items: Array<{ planToken: string; status: string }>
      }
      if (
        reviewsJson.items.some(
          (item) =>
            item.planToken === approveToken &&
            item.status === 'PENDING_COUNTERSIGN',
        )
      ) {
        pendingFound = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pendingFound).toBe(true)

    const approveHttpResp = await fetch(
      `${consoleUrl}/api/reviews/${encodeURIComponent(approveToken)}/decision`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveHttpResp.status).toBe(200)

    const committedRes = await commitPromise
    expect(committedRes.isError).toBe(false)
    const committedReceipt = JSON.parse(getText(committedRes)) as CommitReceipt
    expect(committedReceipt.status).toBe('COMMITTED')
    expect(h.records.get('doc-1')).toBe('approved content')
    expect(h.stats.updateRecordCalls).toBe(1)

    // Single-use replay protection.
    const replayRes = await h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: {
        planToken: approveToken,
        justification: 'Replay attempt',
      },
    })
    expect(replayRes.isError).toBe(true)
    expect(getText(replayRes)).toContain(
      DryCommitErrorCode.TOKEN_ALREADY_CONSUMED,
    )

    // 3. Rejection flow via HTTP console with reviewer feedback.
    const rehearseReject = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-2', content: 'unwanted overwrite' },
    })
    const rejectToken = (JSON.parse(getText(rehearseReject)) as RehearsalReceipt)
      .planToken!

    const rejectPromise = h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: {
        planToken: rejectToken,
        justification: 'Attempting overwrite.',
      },
    })

    for (let i = 0; i < 40; i += 1) {
      const reviewsResp = await fetch(`${consoleUrl}/api/reviews`)
      const reviewsJson = (await reviewsResp.json()) as {
        items: Array<{ planToken: string; status: string }>
      }
      if (
        reviewsJson.items.some(
          (item) =>
            item.planToken === rejectToken &&
            item.status === 'PENDING_COUNTERSIGN',
        )
      ) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const rejectHttpResp = await fetch(
      `${consoleUrl}/api/reviews/${encodeURIComponent(rejectToken)}/decision`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: false,
          feedback: 'Preserve beta line in doc-2.',
        }),
      },
    )
    expect(rejectHttpResp.status).toBe(200)

    const rejectedRes = await rejectPromise
    expect(rejectedRes.isError).toBe(true)
    expect(getText(rejectedRes)).toContain(DryCommitErrorCode.HUMAN_REJECTED)
    expect(getText(rejectedRes)).toContain('Preserve beta line in doc-2.')
    expect(h.records.get('doc-2')).toBe('alpha\nbeta\ngamma')
    expect(h.stats.updateRecordCalls).toBe(1)
  })

  it('opens the thrashing circuit breaker after 3 consecutive HARD_BLOCKED attempts', async () => {
    const h = await createHarness({ maxRehearsalAttempts: 3 })

    for (let i = 1; i <= 3; i += 1) {
      const res = await h.downstreamClient.callTool({
        name: 'execute_sql',
        arguments: { sql: 'DELETE FROM users' },
      })
      expect(res.isError).toBe(false)
      const receipt = JSON.parse(getText(res)) as RehearsalReceipt
      expect(receipt.policyVerdict).toBe('HARD_BLOCKED')
      expect(receipt.planToken).toBeNull()
      if (i === 3) {
        expect(receipt.errorCode).toBe(
          DryCommitErrorCode.THRASHING_CIRCUIT_OPEN,
        )
      }
    }

    const preflightBefore = h.stats.getRecordCalls
    const fourth = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-1', content: 'should be short-circuited' },
    })
    expect(fourth.isError).toBe(false)
    const fourthReceipt = JSON.parse(getText(fourth)) as RehearsalReceipt
    expect(fourthReceipt.policyVerdict).toBe('HARD_BLOCKED')
    expect(fourthReceipt.errorCode).toBe(
      DryCommitErrorCode.THRASHING_CIRCUIT_OPEN,
    )
    // Short-circuited without invoking upstream preflight or mutation.
    expect(h.stats.getRecordCalls).toBe(preflightBefore)
    expect(h.stats.executeSqlCalls).toBe(0)
    expect(h.stats.updateRecordCalls).toBe(0)
  })

  it('bounds CountersignBroker history while preserving pending items and clears on dispose', () => {
    const broker = new CountersignBroker({ mode: 'console', maxHistoryItems: 2 })
    const makeItem = (token: string) => ({
      planToken: token,
      sessionId: 's1',
      toolName: 'update_record',
      lockedArgsPreview: '{}',
      receipt: {
        protocol: 'drycommit/v1' as const,
        executionPhase: 'REHEARSAL_ONLY_NOT_COMMITTED' as const,
        toolName: 'update_record',
        planToken: token,
        expiresAtEpochMs: Date.now() + 60_000,
        policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN' as const,
        blastRadius: {
          severity: 'MEDIUM' as const,
          summary: 'test',
          metrics: {
            filesCreated: 0,
            filesModified: 1,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 1,
            linesRemoved: 0,
          },
          warnings: [],
        },
        diffs: [],
        agentGuidance: 'review',
      },
      createdAtEpochMs: Date.now(),
      expiresAtEpochMs: Date.now() + 60_000,
    })

    broker.registerStaged(makeItem('t1'))
    broker.markStatus('t1', 'APPROVED')
    broker.registerStaged(makeItem('t2'))
    broker.markStatus('t2', 'REJECTED')
    broker.registerStaged(makeItem('t3'))
    // t1 finalized entry must be pruned once items exceed maxHistoryItems=2.
    expect(broker.listReviews().map((i) => i.planToken).sort()).toEqual(['t2', 't3'])

    broker.dispose()
    expect(broker.listReviews()).toEqual([])
  })

  it('invalidates upstream-call token when commit throws to prevent duplicate side effects', async () => {
    let calls = 0
    const upstream = new Server(
      { name: 'flaky-upstream', version: '0.1.0' },
      { capabilities: { tools: {} } },
    )
    upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'create_ticket',
          description: 'Create ticket',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        },
      ],
    }))
    upstream.setRequestHandler(CallToolRequestSchema, async () => {
      calls += 1
      return {
        isError: false,
        content: [{ type: 'text', text: 'created' }],
      }
    })

    const [upC, upS] = InMemoryTransport.createLinkedPair()
    await upstream.connect(upS)
    const upClient = new Client({ name: 'up', version: '0.1.0' }, { capabilities: {} })
    await upClient.connect(upC)

    // Inject failure on commit while allowing listTools.
    const originalCallTool = upClient.callTool.bind(upClient)
    upClient.callTool = (async (params: Parameters<typeof originalCallTool>[0]) => {
      calls += 1
      throw new Error(`simulated transport drop after ${params.name}`)
    }) as typeof upClient.callTool

    const gw = new DryCommitMcpGateway({ upstreamClient: upClient })
    const [dC, dS] = InMemoryTransport.createLinkedPair()
    await gw.connect(dS)
    const down = new Client({ name: 'down', version: '0.1.0' }, { capabilities: {} })
    await down.connect(dC)
    cleanups.push(async () => {
      await Promise.allSettled([down.close(), gw.close(), upstream.close()])
    })

    const staged = await down.callTool({
      name: 'create_ticket',
      arguments: { title: 'Billing bug' },
    })
    const receipt = JSON.parse(getText(staged)) as RehearsalReceipt
    expect(receipt.policyVerdict).toBe('SELF_COMMITTABLE')

    const failedCommit = await down.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: { planToken: receipt.planToken, justification: 'Create ticket once.' },
    })
    expect(failedCommit.isError).toBe(true)
    expect(getText(failedCommit)).toContain('prevent duplicate side effects')
    expect(calls).toBe(1)

    const retry = await down.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: { planToken: receipt.planToken, justification: 'Retry commit.' },
    })
    expect(retry.isError).toBe(true)
    expect(getText(retry)).toContain(DryCommitErrorCode.TOKEN_ALREADY_CONSUMED)
    expect(calls).toBe(1)
  })

  it('enforces authToken on non-loopback ReviewHttpServer and survives broken SSE streams', async () => {
    const broker = new CountersignBroker({ mode: 'console' })
    const unauth = new ReviewHttpServer({ broker, host: '0.0.0.0', port: 0 })
    await expect(unauth.start()).rejects.toThrow(/non-loopback/)

    const authed = new ReviewHttpServer({
      broker,
      host: '127.0.0.1',
      port: 0,
      authToken: 'super-secret-token',
    })
    const url = await authed.start()
    cleanups.push(() => authed.close())

    const unauthResp = await fetch(`${url}/api/reviews`)
    expect(unauthResp.status).toBe(401)

    const authResp = await fetch(`${url}/api/reviews`, {
      headers: { Authorization: 'Bearer super-secret-token' },
    })
    expect(authResp.status).toBe(200)

    // Verify health remains accessible without auth.
    const health = await fetch(`${url}/api/health`)
    expect(health.status).toBe(200)

    // Open an SSE stream and abort it immediately, then trigger a broadcast without crashing.
    const ac = new AbortController()
    const sse = await fetch(`${url}/api/events?token=super-secret-token`, {
      signal: ac.signal,
    })
    expect(sse.status).toBe(200)
    expect(sse.headers.get('x-accel-buffering')).toBe('no')
    ac.abort()
    broker.registerStaged({
      planToken: 'pln_sse_test',
      sessionId: 's1',
      toolName: 'update_record',
      lockedArgsPreview: '{}',
      receipt: {
        protocol: 'drycommit/v1',
        executionPhase: 'REHEARSAL_ONLY_NOT_COMMITTED',
        toolName: 'update_record',
        planToken: 'pln_sse_test',
        expiresAtEpochMs: Date.now() + 60_000,
        policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
        blastRadius: {
          severity: 'MEDIUM',
          summary: 'ok',
          metrics: {
            filesCreated: 0,
            filesModified: 1,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 1,
            linesRemoved: 0,
          },
          warnings: [],
        },
        diffs: [],
        agentGuidance: 'review',
      },
      createdAtEpochMs: Date.now(),
      expiresAtEpochMs: Date.now() + 60_000,
    })
  })

  it('respects policy.minLinesForShrinkage in preflight path and rejects invalid regexes at startup', async () => {
    expect(() =>
      validateAndCompilePolicy({
        rules: [{ match: 're:[unclosed', mode: 'rehearse' }],
      }),
    ).toThrow(/Invalid regex/)

    expect(() =>
      validateAndCompilePolicy({ minLinesForShrinkage: 0 }),
    ).toThrow(/minLinesForShrinkage/)

    const h = await createHarness()
    // Build a 15-line document: with minLinesForShrinkage=30, shrinking to 1 line must NOT trigger CRITICAL warning.
    const fifteenLines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n')
    h.records.set('doc-15', fifteenLines)

    const resDefault = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-15', content: 'single line' },
    })
    const receiptDefault = JSON.parse(getText(resDefault)) as RehearsalReceipt
    expect(receiptDefault.blastRadius.warnings.some((w) => w.includes('shrinks target'))).toBe(false)

    // With custom minLinesForShrinkage=5, the exact same edit MUST trigger the shrinkage warning.
    const [upC2, upS2] = InMemoryTransport.createLinkedPair()
    const up2 = new Server(
      { name: 'mock-upstream-2', version: '0.1.0' },
      { capabilities: { tools: {} } },
    )
    up2.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'get_record',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'update_record',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, content: { type: 'string' } },
          },
          annotations: { destructiveHint: true },
        },
      ],
    }))
    up2.setRequestHandler(CallToolRequestSchema, async () => ({
      isError: false,
      content: [{ type: 'text', text: fifteenLines }],
    }))
    await up2.connect(upS2)
    const upClient2 = new Client({ name: 'up2', version: '0.1.0' }, { capabilities: {} })
    await upClient2.connect(upC2)
    const gw2 = new DryCommitMcpGateway({
      upstreamClient: upClient2,
      policy: { minLinesForShrinkage: 5, shrinkageThreshold: 0.35 },
    })
    const [dC2, dS2] = InMemoryTransport.createLinkedPair()
    await gw2.connect(dS2)
    const down2 = new Client({ name: 'down2', version: '0.1.0' }, { capabilities: {} })
    await down2.connect(dC2)
    cleanups.push(async () => {
      await Promise.allSettled([down2.close(), gw2.close(), up2.close()])
    })

    const resCustom = await down2.callTool({
      name: 'update_record',
      arguments: { id: 'doc-15', content: 'single line' },
    })
    const receiptCustom = JSON.parse(getText(resCustom)) as RehearsalReceipt
    expect(receiptCustom.blastRadius.warnings.some((w) => w.includes('shrinks target'))).toBe(true)
  })

  it('issues single-use SSE tickets, emits review-removed on prune, and enforces maxPendingItems + expiry', async () => {
    let now = 1_000_000
    const events: Array<{ type: string; planToken?: string }> = []
    const broker = new CountersignBroker({
      mode: 'console',
      maxHistoryItems: 2,
      maxPendingItems: 2,
      now: () => now,
    })
    broker.subscribe((ev) => {
      events.push({
        type: ev.type,
        planToken: ev.type === 'review-removed' ? ev.planToken : ev.type === 'review-updated' ? ev.item.planToken : undefined,
      })
    })

    const makeItem = (token: string, ttlMs = 5_000) => ({
      planToken: token,
      sessionId: 's1',
      toolName: 'update_record',
      lockedArgsPreview: '{}',
      receipt: {
        protocol: 'drycommit/v1' as const,
        executionPhase: 'REHEARSAL_ONLY_NOT_COMMITTED' as const,
        toolName: 'update_record',
        planToken: token,
        expiresAtEpochMs: now + ttlMs,
        policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN' as const,
        blastRadius: {
          severity: 'MEDIUM' as const,
          summary: 'test',
          metrics: {
            filesCreated: 0,
            filesModified: 1,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 1,
            linesRemoved: 0,
          },
          warnings: [],
        },
        diffs: [],
        agentGuidance: 'review',
      },
      createdAtEpochMs: now,
      expiresAtEpochMs: now + ttlMs,
    })

    broker.registerStaged(makeItem('p1'))
    const p1Promise = broker.requestApproval('p1', 'wait for review')
    broker.registerStaged(makeItem('p2'))
    // Adding p3 must evict p2 (oldest STAGED) to EXPIRED, then prune history.
    broker.registerStaged(makeItem('p3'))
    expect(broker.getReview('p2')).toBeUndefined()
    expect(events.some((e) => e.type === 'review-removed' && e.planToken === 'p2')).toBe(true)

    // Expiring p1 must resolve its pending waiter cleanly.
    now += 6_000
    expect(broker.getReview('p1')?.status).toBe('EXPIRED')
    const p1Decision = await p1Promise
    expect(p1Decision.approved).toBe(false)
    expect(p1Decision.feedback).toContain('expired')

    // End-to-end ReviewHttpServer ticket exchange + single-use enforcement + review-removed SSE event.
    const serverBroker = new CountersignBroker({ mode: 'console', maxHistoryItems: 1 })
    const server = new ReviewHttpServer({
      broker: serverBroker,
      host: '127.0.0.1',
      port: 0,
      authToken: 'ticket-secret',
    })
    const url = await server.start()
    cleanups.push(() => server.close())

    const unauthTicket = await fetch(`${url}/api/events/ticket`, { method: 'POST' })
    expect(unauthTicket.status).toBe(401)

    const ticketRes = await fetch(`${url}/api/events/ticket`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ticket-secret' },
    })
    expect(ticketRes.status).toBe(200)
    const { ticket } = (await ticketRes.json()) as { ticket: string }
    expect(ticket).toMatch(/^sse_/)

    const htmlRes = await fetch(`${url}/`)
    if (htmlRes.status === 200) {
      expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer')
    }

    const ac = new AbortController()
    const sseRes = await fetch(`${url}/api/events?ticket=${encodeURIComponent(ticket)}`, {
      signal: ac.signal,
    })
    expect(sseRes.status).toBe(200)

    // Replaying the same single-use ticket must be rejected.
    const replayRes = await fetch(`${url}/api/events?ticket=${encodeURIComponent(ticket)}`)
    expect(replayRes.status).toBe(401)

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let streamText = ''
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          streamText += decoder.decode(value, { stream: true })
          if (streamText.includes('event: review-removed')) {
            ac.abort()
            break
          }
        }
      } catch {
        // Expected on abort.
      }
    })()

    // Trigger review-removed event via history pruning.
    serverBroker.registerStaged(makeItem('h1', 60_000))
    serverBroker.markStatus('h1', 'APPROVED')
    serverBroker.registerStaged(makeItem('h2', 60_000))
    await pump

    expect(streamText).toContain('event: snapshot')
    expect(streamText).toContain('event: review-updated')
    expect(streamText).toContain('event: review-removed')
    expect(streamText).toContain('"planToken":"h1"')
    broker.dispose()
    serverBroker.dispose()
  })

  it('completes end-to-end authenticated gateway approval via /api/events/ticket and Bearer decision', async () => {
    const h = await createHarness({ withHttpConsole: true, authToken: 'e2e-token' })
    const url = h.reviewServer!.url

    const staged = await h.downstreamClient.callTool({
      name: 'update_record',
      arguments: { id: 'doc-1', content: 'updated body' },
    })
    const receipt = JSON.parse(getText(staged)) as RehearsalReceipt

    const commitPromise = h.downstreamClient.callTool({
      name: COMMIT_STAGED_PLAN_TOOL_NAME,
      arguments: { planToken: receipt.planToken, justification: 'Remote authenticated approval.' },
    })

    // Unauthenticated calls fail with 401.
    expect((await fetch(`${url}/api/reviews`)).status).toBe(401)
    expect((await fetch(`${url}/api/events/ticket`, { method: 'POST' })).status).toBe(401)

    // Ticket exchange succeeds with Bearer auth.
    const ticketRes = await fetch(`${url}/api/events/ticket`, {
      method: 'POST',
      headers: { Authorization: 'Bearer e2e-token' },
    })
    expect(ticketRes.status).toBe(200)
    const { ticket } = (await ticketRes.json()) as { ticket: string }
    const ac = new AbortController()
    const sseRes = await fetch(`${url}/api/events?ticket=${encodeURIComponent(ticket)}`, {
      signal: ac.signal,
    })
    expect(sseRes.status).toBe(200)
    ac.abort()

    // Poll until status transitions to PENDING_COUNTERSIGN with Bearer auth.
    let pendingFound = false
    for (let i = 0; i < 40; i += 1) {
      const reviewsRes = await fetch(`${url}/api/reviews`, {
        headers: { Authorization: 'Bearer e2e-token' },
      })
      expect(reviewsRes.status).toBe(200)
      const { items } = (await reviewsRes.json()) as {
        items: Array<{ planToken: string; status: string }>
      }
      if (
        items.some(
          (i) => i.planToken === receipt.planToken && i.status === 'PENDING_COUNTERSIGN',
        )
      ) {
        pendingFound = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pendingFound).toBe(true)

    const approveRes = await fetch(
      `${url}/api/reviews/${encodeURIComponent(receipt.planToken!)}/decision`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer e2e-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveRes.status).toBe(200)

    const committed = await commitPromise
    expect(committed.isError).toBe(false)
    expect(h.records.get('doc-1')).toBe('updated body')
  })

  it('re-schedules expiry timer for TTL > 2^31-1 ms and cancels chained timers on decision or dispose', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const broker = new CountersignBroker({ mode: 'console', now: () => Date.now() })
      const maxTimeoutMs = 2_147_483_647

      const makeItem = (planToken: string) => {
        const now = Date.now()
        return {
          planToken,
          sessionId: 's1',
          toolName: 'update_record',
          lockedArgsPreview: '{}',
          receipt: {
            protocol: 'drycommit/v1' as const,
            executionPhase: 'REHEARSAL_ONLY_NOT_COMMITTED' as const,
            toolName: 'update_record',
            planToken,
            expiresAtEpochMs: now + maxTimeoutMs + 5_000,
            policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN' as const,
            blastRadius: {
              severity: 'MEDIUM' as const,
              summary: 'long-lived review',
              metrics: {
                filesCreated: 0,
                filesModified: 1,
                filesDeleted: 0,
                trackedDirtyFilesTouched: 0,
                linesAdded: 1,
                linesRemoved: 0,
              },
              warnings: [],
            },
            diffs: [],
            agentGuidance: 'review',
          },
          createdAtEpochMs: now,
          expiresAtEpochMs: now + maxTimeoutMs + 5_000,
        }
      }

      broker.registerStaged(makeItem('long_ttl'))
      const decisionPromise = broker.requestApproval('long_ttl', 'long review')
      let settled = false
      void decisionPromise.then(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(maxTimeoutMs)
      expect(settled).toBe(false)
      expect(broker.getReview('long_ttl')?.status).toBe('PENDING_COUNTERSIGN')

      await vi.advanceTimersByTimeAsync(5_000)
      expect(settled).toBe(true)
      expect(broker.getReview('long_ttl')?.status).toBe('EXPIRED')
      expect((await decisionPromise).approved).toBe(false)
      expect(vi.getTimerCount()).toBe(0)

      // Mid-TTL submitDecision cancels the chained expiry timer cleanly.
      broker.registerStaged(makeItem('long_ttl_approved'))
      const approvedPromise = broker.requestApproval('long_ttl_approved', 'approve early')
      expect(vi.getTimerCount()).toBe(1)
      broker.submitDecision('long_ttl_approved', { approved: true })
      expect((await approvedPromise).approved).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(maxTimeoutMs + 10_000)
      expect(broker.getReview('long_ttl_approved')?.status).toBe('APPROVED')

      // Mid-TTL dispose cancels remaining chained expiry timers cleanly.
      broker.registerStaged(makeItem('long_ttl_disposed'))
      const disposedPromise = broker.requestApproval('long_ttl_disposed', 'shutdown early')
      expect(vi.getTimerCount()).toBe(1)
      broker.dispose()
      expect((await disposedPromise).approved).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
