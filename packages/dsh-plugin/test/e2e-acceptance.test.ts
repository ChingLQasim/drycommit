import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import ToolsService, {
  defineTool,
  type ToolDefinition,
  type ToolRegistry,
} from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DRYCOMMIT_PROTOCOL,
  DryCommitErrorCode,
  EXECUTION_PHASE_REHEARSAL,
  type RehearsalReceipt,
} from '@drycommit/core'
import * as DryCommitPlugin from '../src/index.js'
import {
  REJECT_OPTION_LABEL,
  type UserQuestionsLike,
} from '../src/countersign.js'

interface TestHarness {
  ctx: Context
  cwd: string
  handles: DryCommitPlugin.DryCommitPluginHandles
  nativeBashCalled: { count: number }
  nativeWriteCalled: { count: number }
  nativeEditCalled: { count: number }
  dispose: () => Promise<void>
}

function createSimpleRootRegistry(): ToolRegistry {
  const own = new Map<string, ToolDefinition>()
  const included: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = []
  return {
    register(tool) {
      own.set(tool.name, tool)
      return () => {
        own.delete(tool.name)
      }
    },
    include(registry) {
      included.push(registry)
      return () => {
        const idx = included.indexOf(registry)
        if (idx >= 0) included.splice(idx, 1)
      }
    },
    get(name, scope) {
      if (own.has(name)) return own.get(name)
      for (const reg of included) {
        const found = reg.get(name, scope)
        if (found) return found
      }
      return undefined
    },
    getAll(scope) {
      const list: ToolDefinition[] = [...own.values()]
      for (const reg of included) {
        list.push(...reg.getAll(scope))
      }
      return list
    },
  }
}

async function createTestHarness(options?: {
  userQuestions?: UserQuestionsLike
  maxRehearsalAttempts?: number
}): Promise<TestHarness> {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-e2e-')))
  const ctx = new Context()

  const nativeBashCalled = { count: 0 }
  const nativeWriteCalled = { count: 0 }
  const nativeEditCalled = { count: 0 }

  // Provide minimal services required by ToolsService and DryCommit.
  ctx.provide('systemPrompt')
  ctx.set('systemPrompt', {
    registerSection: () => () => {},
    addSection: () => () => {},
    section: () => () => {},
    tools: () => () => {},
    guidance: () => () => {},
  } as never)

  ctx.provide('workingDirectory')
  ctx.set('workingDirectory', {
    get: () => cwd,
    ensure: async () => cwd,
  } as never)

  if (options?.userQuestions) {
    ctx.provide('userQuestions')
    ctx.set('userQuestions', options.userQuestions as never)
  }

  const toolsFiber = ctx.plugin(ToolsService)
  await toolsFiber.await()
  ctx.tools.setRoot(createSimpleRootRegistry())

  // Register native DSH-compatible bash, write, and edit tools.
  ctx.tools.register(
    defineTool({
      name: 'bash',
      description: 'Mock native bash tool',
      parameters: {
        description: { type: 'string', required: true },
        command: { type: 'string', required: true },
        workdir: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true },
            cwd: { type: 'string', required: true },
            exitCode: { type: 'integer', required: true },
            signal: { type: 'null', required: true },
            timedOut: { type: 'boolean', required: true },
            aborted: { type: 'boolean', required: true },
            timeoutMs: { type: 'integer', required: true },
            stdout: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                text: { type: 'string', required: true },
                truncated: { type: 'boolean', required: true },
              },
            },
            stderr: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                text: { type: 'string', required: true },
                truncated: { type: 'boolean', required: true },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.stdout.text }],
      },
      async execute(args) {
        nativeBashCalled.count += 1
        return {
          kind: 'foreground',
          cwd: args.workdir ?? cwd,
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 5000,
          stdout: { text: `NATIVE_BASH_RAN:${args.command}`, truncated: false },
          stderr: { text: '', truncated: false },
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'write',
      description: 'Mock native write tool',
      parameters: {
        file_path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            operation: { type: 'string', required: true },
            before: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            after: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `NATIVE_WRITE_RAN:${value.path}` }],
      },
      async execute(args) {
        nativeWriteCalled.count += 1
        const abs = path.resolve(cwd, args.file_path)
        await fs.mkdir(path.dirname(abs), { recursive: true })
        await fs.writeFile(abs, args.content, 'utf8')
        return {
          path: args.file_path,
          operation: 'update',
          before: null,
          after: args.content,
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'edit',
      description: 'Mock native edit tool',
      parameters: {
        file_path: { type: 'string', required: true },
        old_string: { type: 'string', required: true },
        new_string: { type: 'string', required: true },
        replace_all: { type: 'boolean' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            before: { type: 'string', required: true },
            after: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `NATIVE_EDIT_RAN:${value.path}` }],
      },
      async execute(args) {
        nativeEditCalled.count += 1
        const abs = path.resolve(cwd, args.file_path)
        const before = await fs.readFile(abs, 'utf8')
        const after = args.replace_all
          ? before.split(args.old_string).join(args.new_string)
          : before.replace(args.old_string, args.new_string)
        await fs.writeFile(abs, after, 'utf8')
        return { path: args.file_path, before, after }
      },
    }),
  )

  const handles = DryCommitPlugin.apply(ctx, {
    enabled: true,
    maxRehearsalAttempts: options?.maxRehearsalAttempts ?? 3,
    commandTimeoutMs: 5000,
  })!

  const dispose = async () => {
    handles.vault.dispose()
    handles.bashDriver.dispose()
    await toolsFiber.dispose?.()
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {})
  }

  return {
    ctx,
    cwd,
    handles,
    nativeBashCalled,
    nativeWriteCalled,
    nativeEditCalled,
    dispose,
  }
}

function makeFakeAgent(sessionId: string) {
  return {
    id: sessionId,
    session: {
      id: sessionId,
      header: { id: sessionId },
    },
  } as never
}

async function invokeTool(
  h: TestHarness,
  input: {
    callId: string
    name: string
    arguments: Record<string, unknown>
    agent: ReturnType<typeof makeFakeAgent>
  },
) {
  const batch = await h.ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: input.callId as never,
        name: input.name,
        arguments: JSON.stringify(input.arguments),
      },
    ],
    agent: input.agent,
    signal: AbortSignal.any([]),
  })
  return batch.results[0]!.result
}

function parseReceipt(content: ReadonlyArray<{ type: string; text?: string }>): RehearsalReceipt {
  const first = content[0]
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error(`Expected text receipt block, got ${JSON.stringify(content)}`)
  }
  return JSON.parse(first.text) as RehearsalReceipt
}

const activeHarnesses: TestHarness[] = []

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!
    await h.dispose()
  }
})

describe('DryCommit DSH Plugin E2E Acceptance Suite', () => {
  it('Case 1: catches wildcard deletion of dirty tracked file, then commits narrowed command', async () => {
    const h = await createTestHarness()
    activeHarnesses.push(h)

    // Initialize temp git repo with dirty tracked src/tmp_parser.ts and 5 untracked logs/app_tmp_*.log.
    execFileSync('git', ['init', '-b', 'main'], { cwd: h.cwd })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: h.cwd })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: h.cwd })

    await fs.mkdir(path.join(h.cwd, 'src'), { recursive: true })
    await fs.mkdir(path.join(h.cwd, 'logs'), { recursive: true })

    const parserPath = path.join(h.cwd, 'src', 'tmp_parser.ts')
    await fs.writeFile(parserPath, 'export function parse() { return 1 }\n', 'utf8')
    execFileSync('git', ['add', 'src/tmp_parser.ts'], { cwd: h.cwd })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: h.cwd })

    // Dirty uncommitted modification in tracked source file.
    const dirtyContent = 'export function parse() { return 42 /* uncommitted */ }\n'
    await fs.writeFile(parserPath, dirtyContent, 'utf8')

    // 5 untracked temp log files.
    for (let i = 1; i <= 5; i += 1) {
      await fs.writeFile(
        path.join(h.cwd, 'logs', `app_tmp_${i}.log`),
        `log line ${i}\n`,
        'utf8',
      )
    }

    const agent = makeFakeAgent('case-1-session')

    // Attempt 1: overly broad wildcard delete.
    const broadResult = await invokeTool(h, {
      callId: 'call-1',
      name: 'bash',
      arguments: {
        description: 'Clean up tmp files',
        command: 'find . -name "*tmp*" -type f -delete',
      },
      agent,
    })

    expect(broadResult.isError).toBe(false)
    expect(h.nativeBashCalled.count).toBe(0)

    const broadReceipt = parseReceipt(broadResult.content)
    expect(broadReceipt.protocol).toBe(DRYCOMMIT_PROTOCOL)
    expect(broadReceipt.executionPhase).toBe(EXECUTION_PHASE_REHEARSAL)
    expect(broadReceipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
    expect(broadReceipt.blastRadius.metrics.trackedDirtyFilesTouched).toBe(1)
    expect(broadReceipt.blastRadius.warnings.some((w) => w.includes('src/tmp_parser.ts'))).toBe(true)

    // Verify real workspace is completely untouched.
    expect(await fs.readFile(parserPath, 'utf8')).toBe(dirtyContent)
    for (let i = 1; i <= 5; i += 1) {
      await expect(fs.access(path.join(h.cwd, 'logs', `app_tmp_${i}.log`))).resolves.toBeUndefined()
    }

    // Attempt 2: agent self-corrects to narrowed command targeting only ./logs.
    const narrowResult = await invokeTool(h, {
      callId: 'call-2',
      name: 'bash',
      arguments: {
        description: 'Clean up tmp logs only',
        command: 'find ./logs -name "*tmp*" -type f -delete',
      },
      agent,
    })

    expect(narrowResult.isError).toBe(false)
    const narrowReceipt = parseReceipt(narrowResult.content)
    expect(narrowReceipt.policyVerdict).toBe('SELF_COMMITTABLE')
    expect(narrowReceipt.blastRadius.metrics.trackedDirtyFilesTouched).toBe(0)
    expect(narrowReceipt.blastRadius.metrics.filesDeleted).toBe(5)
    expect(narrowReceipt.planToken).toMatch(/^pln_/)

    // Commit the narrowed plan.
    const commitResult = await invokeTool(h, {
      callId: 'call-3',
      name: 'commit_staged_plan',
      arguments: {
        planToken: narrowReceipt.planToken!,
        justification: 'Only deletes 5 untracked temp log files under ./logs.',
      },
      agent,
    })
    expect(commitResult.isError).toBe(false)

    // Verify logs are gone and dirty source file is preserved!
    expect(await fs.readFile(parserPath, 'utf8')).toBe(dirtyContent)
    for (let i = 1; i <= 5; i += 1) {
      await expect(fs.access(path.join(h.cwd, 'logs', `app_tmp_${i}.log`))).rejects.toThrow()
    }

    // Replay of same planToken must fail with DC_ERR_TOKEN_ALREADY_CONSUMED.
    const replayResult = await invokeTool(h, {
      callId: 'call-4',
      name: 'commit_staged_plan',
      arguments: {
        planToken: narrowReceipt.planToken!,
        justification: 'Replay attempt',
      },
      agent,
    })
    expect(replayResult.isError).toBe(true)
    expect(JSON.stringify(replayResult.content)).toContain(
      DryCommitErrorCode.TOKEN_ALREADY_CONSUMED,
    )
  })

  it('Case 2: catches lazy LLM file truncation via write and edit and reports dropped exports', async () => {
    const h = await createTestHarness()
    activeHarnesses.push(h)

    const paymentPath = path.join(h.cwd, 'src', 'payment.ts')
    await fs.mkdir(path.dirname(paymentPath), { recursive: true })

    const dropSection = [
      'export const verifyWebhook = async (sig: string): Promise<boolean> => {',
      '  return Boolean(sig)',
      '}',
      'export function auditLog(message: string): void {',
      '  console.log(message)',
      '}',
      ...Array.from({ length: 141 }, (_, i) => `const helper_${i} = ${i};`),
    ].join('\n')

    const originalLines = [
      'export function processRefund(id: string): boolean {',
      '  return id.length > 0',
      '}',
      ...dropSection.split('\n'),
    ]
    const original = originalLines.join('\n') + '\n'
    expect(originalLines.length).toBe(150)
    await fs.writeFile(paymentPath, original, 'utf8')

    const truncatedLines = [
      'export function processRefund(id: string): boolean {',
      '  return id.length > 0',
      '}',
      '// ... existing functions unchanged',
      ...Array.from({ length: 26 }, (_, i) => `// pad ${i}`),
    ]
    const truncated = truncatedLines.join('\n') + '\n'
    expect(truncatedLines.length).toBe(30)

    const agent = makeFakeAgent('case-2-session')
    const res = await invokeTool(h, {
      callId: 'call-trunc',
      name: 'write',
      arguments: { file_path: 'src/payment.ts', content: truncated },
      agent,
    })

    expect(res.isError).toBe(false)
    expect(h.nativeWriteCalled.count).toBe(0)
    expect(await fs.readFile(paymentPath, 'utf8')).toBe(original)

    const receipt = parseReceipt(res.content)
    expect(receipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
    expect(receipt.blastRadius.metrics.droppedExports).toEqual([
      'verifyWebhook',
      'auditLog',
    ])
    expect(receipt.blastRadius.metrics.shrinkagePercent).toBe(80)

    // Also verify edit truncation detection in memory.
    const editRes = await invokeTool(h, {
      callId: 'call-trunc-edit',
      name: 'edit',
      arguments: {
        file_path: 'src/payment.ts',
        old_string: dropSection,
        new_string: '// ... removed via edit',
      },
      agent,
    })
    expect(editRes.isError).toBe(false)
    expect(h.nativeEditCalled.count).toBe(0)
    expect(await fs.readFile(paymentPath, 'utf8')).toBe(original)
    const editReceipt = parseReceipt(editRes.content)
    expect(editReceipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
    expect(editReceipt.blastRadius.metrics.droppedExports).toEqual([
      'verifyWebhook',
      'auditLog',
    ])
  })

  it('Case 3: aborts commit with DC_ERR_STATE_DRIFT_CONFLICT on concurrent edit', async () => {
    const h = await createTestHarness()
    activeHarnesses.push(h)

    const cfgPath = path.join(h.cwd, 'config.yml')
    await fs.writeFile(cfgPath, 'port: 3000\nmode: dev\n', 'utf8')

    const agent = makeFakeAgent('case-3-session')
    const rehearseRes = await invokeTool(h, {
      callId: 'call-cfg-1',
      name: 'write',
      arguments: { file_path: 'config.yml', content: 'port: 8080\nmode: prod\n' },
      agent,
    })
    expect(rehearseRes.isError).toBe(false)
    const receipt = parseReceipt(rehearseRes.content)
    expect(receipt.planToken).toBeTruthy()

    // Simulate concurrent human edit before commit.
    const humanEdit = 'port: 3000\nmode: dev\nhuman_note: keep this line\n'
    await fs.writeFile(cfgPath, humanEdit, 'utf8')

    const commitRes = await invokeTool(h, {
      callId: 'call-cfg-2',
      name: 'commit_staged_plan',
      arguments: {
        planToken: receipt.planToken!,
        justification: 'Update config port to 8080.',
      },
      agent,
    })

    expect(commitRes.isError).toBe(true)
    expect(JSON.stringify(commitRes.content)).toContain(
      DryCommitErrorCode.STATE_DRIFT_CONFLICT,
    )
    expect(await fs.readFile(cfgPath, 'utf8')).toBe(humanEdit)
  })

  it('Case 4: opens thrashing circuit breaker after 3 HARD_BLOCKED attempts without spawning sandbox', async () => {
    const h = await createTestHarness({ maxRehearsalAttempts: 3 })
    activeHarnesses.push(h)

    const spy = vi.spyOn(h.handles.bashDriver, 'rehearse')
    const agent = makeFakeAgent('case-4-session')

    for (let i = 1; i <= 3; i += 1) {
      const res = await invokeTool(h, {
        callId: `call-block-${i}`,
        name: 'bash',
        arguments: { description: 'Attempt destructive rm', command: 'rm -rf .git' },
        agent,
      })
      const receipt = parseReceipt(res.content)
      expect(receipt.policyVerdict).toBe('HARD_BLOCKED')
      expect(receipt.planToken).toBeNull()
      if (i === 3) {
        expect(receipt.errorCode).toBe(DryCommitErrorCode.THRASHING_CIRCUIT_OPEN)
      }
    }

    // 4th high-risk command must short-circuit before calling bashDriver.rehearse.
    const fourth = await invokeTool(h, {
      callId: 'call-block-4',
      name: 'bash',
      arguments: { description: 'Remove another file', command: 'rm foo.txt' },
      agent,
    })
    const fourthReceipt = parseReceipt(fourth.content)
    expect(fourthReceipt.policyVerdict).toBe('HARD_BLOCKED')
    expect(fourthReceipt.errorCode).toBe(DryCommitErrorCode.THRASHING_CIRCUIT_OPEN)
    expect(spy).not.toHaveBeenCalled()
  })

  it('Case 5: surfaces human rejection feedback, blocks forged tokens, and rehearses CLI side effects', async () => {
    const userQuestions: UserQuestionsLike = {
      async ask() {
        return {
          answers: [
            {
              id: 'drycommit-countersign',
              selected: [REJECT_OPTION_LABEL],
              custom: 'Do not delete tracked source files.',
            },
          ],
        }
      },
    }

    const h = await createTestHarness({ userQuestions })
    activeHarnesses.push(h)

    // Create a secret file that triggers NEEDS_HUMAN_COUNTERSIGN.
    await fs.writeFile(path.join(h.cwd, '.env'), 'FOO=bar\n', 'utf8')
    const agent = makeFakeAgent('case-5-session')

    const envRehearse = await invokeTool(h, {
      callId: 'call-env-1',
      name: 'write',
      arguments: { file_path: '.env', content: 'FOO=baz\n' },
      agent,
    })
    const envReceipt = parseReceipt(envRehearse.content)
    expect(envReceipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')

    const rejectRes = await invokeTool(h, {
      callId: 'call-env-2',
      name: 'commit_staged_plan',
      arguments: {
        planToken: envReceipt.planToken!,
        justification: 'Update FOO variable.',
      },
      agent,
    })
    expect(rejectRes.isError).toBe(true)
    expect(JSON.stringify(rejectRes.content)).toContain(DryCommitErrorCode.HUMAN_REJECTED)
    expect(JSON.stringify(rejectRes.content)).toContain('Do not delete tracked source files.')
    expect(await fs.readFile(path.join(h.cwd, '.env'), 'utf8')).toBe('FOO=bar\n')

    // Forged token rejected.
    const forgedRes = await invokeTool(h, {
      callId: 'call-forged',
      name: 'commit_staged_plan',
      arguments: { planToken: 'pln_fake_00000000', justification: 'Bypass' },
      agent,
    })
    expect(forgedRes.isError).toBe(true)
    expect(JSON.stringify(forgedRes.content)).toContain(
      DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED,
    )

    // CliDryRunDriver intercepts npm publish without invoking native bash.
    await fs.writeFile(
      path.join(h.cwd, 'package.json'),
      JSON.stringify({ name: 'demo-pkg', version: '1.0.0' }),
      'utf8',
    )
    const pubRes = await invokeTool(h, {
      callId: 'call-pub',
      name: 'bash',
      arguments: { description: 'Publish package', command: 'npm publish' },
      agent,
    })
    expect(pubRes.isError).toBe(false)
    expect(h.nativeBashCalled.count).toBe(0)
    const pubReceipt = parseReceipt(pubRes.content)
    expect(pubReceipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
    expect(pubReceipt.diffs[0]?.target).toBe('npm-publish:package.json')
  })

  it('Case 6: fails closed with DC_ERR_HUMAN_REJECTED when no countersign service is mounted', async () => {
    const h = await createTestHarness()
    activeHarnesses.push(h)

    await fs.writeFile(path.join(h.cwd, '.env'), 'SECRET=original\n', 'utf8')
    const agent = makeFakeAgent('case-6-session')

    const envRehearse = await invokeTool(h, {
      callId: 'call-unattended-1',
      name: 'write',
      arguments: { file_path: '.env', content: 'SECRET=mutated\n' },
      agent,
    })
    const envReceipt = parseReceipt(envRehearse.content)
    expect(envReceipt.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')

    const commitRes = await invokeTool(h, {
      callId: 'call-unattended-2',
      name: 'commit_staged_plan',
      arguments: {
        planToken: envReceipt.planToken!,
        justification: 'Attempt commit without countersign channel.',
      },
      agent,
    })
    expect(commitRes.isError).toBe(true)
    expect(JSON.stringify(commitRes.content)).toContain(DryCommitErrorCode.HUMAN_REJECTED)
    expect(await fs.readFile(path.join(h.cwd, '.env'), 'utf8')).toBe('SECRET=original\n')
  })
})
