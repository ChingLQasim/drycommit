import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'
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
    reviewServer = new ReviewHttpServer({ broker, host: '127.0.0.1', port: 0 })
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
})
