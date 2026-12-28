import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  buildRehearsalReceipt,
  DRYCOMMIT_PROTOCOL,
  DryCommitError,
  DryCommitErrorCode,
  PlanVault,
  ThrashingCircuitBreaker,
  type CommitReceipt,
  type RehearsalReceipt,
  type SealedPlanRecord,
} from '@drycommit/core'
import {
  BashCowDriver,
  classifyToolCall,
  CliDryRunDriver,
  FsGuardDriver,
  type BashCowArtifact,
  type CliDryRunArtifact,
  type FsGuardArtifact,
} from '@drycommit/driver-local'
import {
  formatApprovalReason,
  requestCountersignViaUserQuestions,
  type ApprovalServiceLike,
  type UserQuestionsLike,
} from './countersign.js'
import { synthesizeToolOutputValue } from './output-synthesizer.js'

export const name = 'drycommit'
export const inject = ['tools', 'workingDirectory']

export interface Config {
  enabled?: boolean
  ttlMs?: number
  maxRehearsalAttempts?: number
  shrinkageThreshold?: number
  minLinesForShrinkage?: number
  commandTimeoutMs?: number
  maxAutoDeleteFiles?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  ttlMs: z.number().default(300_000),
  maxRehearsalAttempts: z.number().default(3),
  shrinkageThreshold: z.number().default(0.35),
  minLinesForShrinkage: z.number().default(30),
  commandTimeoutMs: z.number().default(5000),
  maxAutoDeleteFiles: z.number().default(20),
})

type StagedArtifact = BashCowArtifact | FsGuardArtifact | CliDryRunArtifact

interface ContentTextBlock {
  type: 'text'
  text: string
}

/**
 * Runtime surface exposed to unit/integration tests and programmatic callers.
 */
export interface DryCommitPluginHandles {
  readonly vault: PlanVault<StagedArtifact>
  readonly circuitBreaker: ThrashingCircuitBreaker
  readonly bashDriver: BashCowDriver
  readonly fsDriver: FsGuardDriver
  readonly cliDriver: CliDryRunDriver
}

const DEFAULT_SESSION_ID = 'default-session'

function resolveSessionId(exec: { agent?: { id?: string; session?: { id?: string; header?: { id?: string } } } }): string {
  return (
    exec.agent?.id ??
    exec.agent?.session?.id ??
    exec.agent?.session?.header?.id ??
    DEFAULT_SESSION_ID
  )
}

function getOptionalService<T>(ctx: Context, key: string): T | undefined {
  const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof getter !== 'function') {
    return undefined
  }
  return getter.call(ctx, key) as T | undefined
}

export function apply(ctx: Context, config: Config = {}): DryCommitPluginHandles | void {
  const enabled = config.enabled ?? true
  const ttlMs = config.ttlMs ?? 300_000
  const maxRehearsalAttempts = config.maxRehearsalAttempts ?? 3
  const shrinkageThreshold = config.shrinkageThreshold ?? 0.35
  const minLinesForShrinkage = config.minLinesForShrinkage ?? 30
  const commandTimeoutMs = config.commandTimeoutMs ?? 5000
  const maxAutoDeleteFiles = config.maxAutoDeleteFiles ?? 20

  const bashDriver = new BashCowDriver({
    commandTimeoutMs,
    maxAutoDeleteFiles,
  })
  const fsDriver = new FsGuardDriver({
    shrinkageThreshold,
    minLinesForShrinkage,
  })
  const cliDriver = new CliDryRunDriver()
  const circuitBreaker = new ThrashingCircuitBreaker({ maxRehearsalAttempts })

  const cleanupArtifact = (artifact: StagedArtifact): void => {
    if (artifact.kind === 'bash-cow') {
      void bashDriver.cleanupArtifact(artifact)
    }
  }

  const vault = new PlanVault<StagedArtifact>({
    defaultTtlMs: ttlMs,
    onExpire: (record) => {
      cleanupArtifact(record.artifact as StagedArtifact)
    },
  })

  // Maps execution tokens from short-circuited `tools/execute` calls to exact receipt content
  // so `tools/post-execute` can replace normalized rendered output cleanly.
  const stagedReceipts = new Map<symbol, ContentTextBlock[]>()
  // Tracks executions whose approval was already obtained via `tools/pre-execute`.
  const preApprovedCalls = new Set<symbol>()

  const verifyArtifactPreState = async (artifact: StagedArtifact): Promise<void> => {
    if (artifact.kind === 'bash-cow') {
      await bashDriver.verifyPreState(artifact)
      return
    }
    if (artifact.kind === 'fs') {
      await fsDriver.verifyPreState(artifact)
      return
    }
    await cliDriver.verifyPreState(artifact)
  }

  const commitArtifact = async (artifact: StagedArtifact): Promise<string> => {
    if (artifact.kind === 'bash-cow') {
      return bashDriver.commit(artifact)
    }
    if (artifact.kind === 'fs') {
      return fsDriver.commit(artifact)
    }
    return cliDriver.commit(artifact)
  }

  const resolveWorkspaceCwd = async (exec: {
    agent?: unknown
    signal?: AbortSignal
  }): Promise<string> => {
    const wd = (ctx as unknown as {
      workingDirectory: {
        ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string>
        get?: (session: unknown) => string
      }
    }).workingDirectory
    const agent = exec.agent as { session?: unknown } | undefined
    if (agent) {
      if (typeof wd?.ensure === 'function') {
        try {
          return await wd.ensure(agent, exec.signal)
        } catch {
          // Fall back to synchronous read below.
        }
      }
      if (agent.session && typeof wd?.get === 'function') {
        return wd.get(agent.session)
      }
    }
    return process.cwd()
  }

  // Register the single global commit meta-tool (Invariant 1: Zero Schema Bloat).
  ctx.tools.register(
    defineTool({
      name: 'commit_staged_plan',
      description:
        'Commit a previously rehearsed high-risk action using the exact planToken returned in its RehearsalReceipt. Accepts no business arguments to guarantee cryptographic binding.',
      parameters: {
        planToken: {
          type: 'string',
          required: true,
          description: 'Exact planToken returned in RehearsalReceipt.',
        },
        justification: {
          type: 'string',
          required: true,
          description:
            'Concise verification summary explaining why the observed blast radius and diffs are safe and match user intent.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            protocol: { type: 'string', required: true },
            planToken: { type: 'string', required: true },
            toolName: { type: 'string', required: true },
            status: { type: 'string', required: true },
            summary: { type: 'string', required: true },
            output: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec): Promise<CommitReceipt> {
        const sessionId = resolveSessionId(exec)
        const wasPreApproved = preApprovedCalls.has(exec.token)
        preApprovedCalls.delete(exec.token)

        const record = vault.beginCommit(args.planToken, sessionId)
        let commitStarted = false
        try {
          // Always check TOCTOU pre-state drift BEFORE prompting human countersign.
          await verifyArtifactPreState(record.artifact)

          if (
            record.policyVerdict === 'NEEDS_HUMAN_COUNTERSIGN' &&
            !wasPreApproved
          ) {
            const userQuestions = getOptionalService<UserQuestionsLike>(
              ctx,
              'userQuestions',
            )
            if (userQuestions) {
              const outcome = await requestCountersignViaUserQuestions({
                userQuestions,
                record: record as SealedPlanRecord<unknown>,
                justification: args.justification,
                agent: exec.agent,
                callId: String(exec.callId),
                signal: exec.signal,
              })
              if (!outcome.approved) {
                vault.invalidate(record.planToken)
                cleanupArtifact(record.artifact)
                throw new DryCommitError(
                  DryCommitErrorCode.HUMAN_REJECTED,
                  `Human reviewer rejected staged plan '${record.planToken}'.` +
                    (outcome.feedback ? ` Feedback: ${outcome.feedback}` : ''),
                  {
                    planToken: record.planToken,
                    feedback: outcome.feedback,
                  },
                )
              }
            } else {
              const approval = getOptionalService<ApprovalServiceLike>(
                ctx,
                'approval',
              )
              if (approval) {
                const display = formatApprovalReason(
                  record as SealedPlanRecord<unknown>,
                  args.justification,
                )
                const outcome = await approval.request({
                  agent: exec.agent,
                  toolName: 'commit_staged_plan',
                  callId: String(exec.callId),
                  reason: display.reason,
                  displayReason: { en: display.en },
                  signal: exec.signal,
                })
                if (outcome !== 'allowed-once') {
                  vault.invalidate(record.planToken)
                  cleanupArtifact(record.artifact)
                  throw new DryCommitError(
                    DryCommitErrorCode.HUMAN_REJECTED,
                    `Human approval did not grant commit for '${record.planToken}' (outcome: ${outcome}).`,
                    { planToken: record.planToken, outcome },
                  )
                }
              } else {
                // Fail closed when no human countersign channel is mounted.
                vault.invalidate(record.planToken)
                cleanupArtifact(record.artifact)
                throw new DryCommitError(
                  DryCommitErrorCode.HUMAN_REJECTED,
                  `No human countersign service ('userQuestions' or 'approval') is mounted in this host; refusing to auto-commit NEEDS_HUMAN_COUNTERSIGN plan '${record.planToken}'.`,
                  { planToken: record.planToken },
                )
              }
            }
          }

          // Re-verify fingerprints immediately before committing (human review may take minutes).
          commitStarted = true
          const output = await commitArtifact(record.artifact)
          vault.completeCommit(record.planToken)
          circuitBreaker.recordCleanProgress(sessionId)

          return {
            protocol: DRYCOMMIT_PROTOCOL,
            planToken: record.planToken,
            toolName: record.toolName,
            status: 'COMMITTED',
            summary: `Committed '${record.toolName}' plan '${record.planToken}'.`,
            output,
          }
        } catch (error) {
          if (error instanceof DryCommitError) {
            if (error.code === DryCommitErrorCode.STATE_DRIFT_CONFLICT || commitStarted) {
              vault.invalidate(record.planToken)
              cleanupArtifact(record.artifact)
            }
          } else if (commitStarted) {
            // Side effects may already have been applied; invalidate token to prevent replay.
            vault.invalidate(record.planToken)
            cleanupArtifact(record.artifact)
          } else {
            vault.abortCommitToStaged(record.planToken)
          }
          throw error
        }
      },
    }),
  )

  if (!enabled) {
    ctx.effect(() => () => {
      vault.dispose()
      bashDriver.dispose()
      stagedReceipts.clear()
      preApprovedCalls.clear()
    })
    return { vault, circuitBreaker, bashDriver, fsDriver, cliDriver }
  }

  // Fallback native `ApprovalPanel` countersign when `userQuestions` is absent.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'commit_staged_plan') {
      return next()
    }

    // If userQuestions is mounted, let execute() run pre-state check + rich Markdown review.
    if (getOptionalService<UserQuestionsLike>(ctx, 'userQuestions')) {
      return next()
    }

    const argsRec =
      exec.arguments !== null &&
      typeof exec.arguments === 'object' &&
      !Array.isArray(exec.arguments)
        ? (exec.arguments as Record<string, unknown>)
        : {}
    const planToken = typeof argsRec.planToken === 'string' ? argsRec.planToken : ''
    const justification =
      typeof argsRec.justification === 'string' ? argsRec.justification : ''
    const sessionId = resolveSessionId(exec)

    let record: SealedPlanRecord<StagedArtifact>
    try {
      record = vault.peek(planToken, sessionId)
    } catch {
      // Let commit_staged_plan execute() surface the canonical DryCommitError code.
      return next()
    }

    if (record.policyVerdict !== 'NEEDS_HUMAN_COUNTERSIGN') {
      return next()
    }

    // Never prompt a human for a plan whose target already drifted on disk.
    try {
      await verifyArtifactPreState(record.artifact)
    } catch {
      return next()
    }

    const approval = getOptionalService<ApprovalServiceLike>(ctx, 'approval')
    if (!approval) {
      return next()
    }

    const display = formatApprovalReason(
      record as SealedPlanRecord<unknown>,
      justification,
    )
    preApprovedCalls.add(exec.token)
    return {
      kind: 'ask',
      reason: display.reason,
      displayReason: { en: display.en },
    }
  })

  // Phase 1 interception: rehearse high-risk calls and return non-error RehearsalReceipt JSON.
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'commit_staged_plan') {
      return next()
    }

    const classification = classifyToolCall(exec.name, exec.arguments)
    if (classification.route === 'SAFE_BYPASS') {
      return next()
    }

    const sessionId = resolveSessionId(exec)
    const cwd = await resolveWorkspaceCwd(exec)
    const argsRec =
      exec.arguments !== null &&
      typeof exec.arguments === 'object' &&
      !Array.isArray(exec.arguments)
        ? (exec.arguments as Record<string, unknown>)
        : {}

    const returnReceipt = (receipt: RehearsalReceipt) => {
      const receiptJson = JSON.stringify(receipt, null, 2)
      const blocks: ContentTextBlock[] = [{ type: 'text', text: receiptJson }]
      stagedReceipts.set(exec.token, blocks)

      const value = synthesizeToolOutputValue({
        toolName: exec.name,
        args: exec.arguments,
        cwd,
        receiptJson,
        timeoutMs: commandTimeoutMs,
        outputSchema: exec.definition?.output?.schema,
      })

      return {
        isError: false as const,
        value: value as never,
        content: blocks,
      }
    }

    // Invariant 5: short-circuit high-risk actions immediately when circuit breaker is open.
    if (circuitBreaker.isOpen(sessionId)) {
      const state = circuitBreaker.getState(sessionId)
      return returnReceipt(
        buildRehearsalReceipt({
          toolName: exec.name,
          planToken: null,
          expiresAtEpochMs: null,
          policyVerdict: 'HARD_BLOCKED',
          errorCode: DryCommitErrorCode.THRASHING_CIRCUIT_OPEN,
          blastRadius: {
            severity: 'CRITICAL',
            summary: `Session circuit breaker is OPEN after ${state.consecutiveHardBlocks} consecutive HARD_BLOCKED attempts; rehearsal skipped.`,
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: [
              `CRITICAL: ${DryCommitErrorCode.THRASHING_CIRCUIT_OPEN} — high-risk tool execution halted without launching a sandbox.`,
            ],
          },
          diffs: [],
          agentGuidance:
            'Circuit breaker is open due to repeated HARD_BLOCKED attempts. Stop retrying destructive commands and ask the user how to proceed.',
        }),
      )
    }

    if (classification.route === 'HARD_BLOCKED') {
      let errorCode: DryCommitErrorCode | undefined
      if (classification.countsAsHardBlockStrike !== false) {
        const nextState = circuitBreaker.recordHardBlocked(
          sessionId,
          classification.reason,
        )
        if (nextState.open) {
          errorCode = DryCommitErrorCode.THRASHING_CIRCUIT_OPEN
        }
      }
      return returnReceipt(
        buildRehearsalReceipt({
          toolName: exec.name,
          planToken: null,
          expiresAtEpochMs: null,
          policyVerdict: 'HARD_BLOCKED',
          errorCode,
          blastRadius: {
            severity: 'CRITICAL',
            summary: classification.reason,
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: [`CRITICAL: ${classification.reason}`],
          },
          diffs: [],
        }),
      )
    }

    if (classification.route === 'FS_GUARD') {
      const result = await fsDriver.rehearse({
        toolName: exec.name,
        args: argsRec,
        workspaceRoot: cwd,
      })
      if (!result.intercepted) {
        return next()
      }
      const record = vault.seal({
        sessionId,
        toolName: exec.name,
        lockedArgs: exec.arguments,
        preStateFingerprints: result.preStateFingerprints,
        policyVerdict: result.policyVerdict,
        blastRadius: result.blastRadius,
        diffs: result.diffs,
        artifact: result.artifact,
      })
      return returnReceipt(
        buildRehearsalReceipt({
          toolName: exec.name,
          planToken: record.planToken,
          expiresAtEpochMs: record.expiresAtEpochMs,
          policyVerdict: record.policyVerdict,
          blastRadius: record.blastRadius,
          diffs: record.diffs,
        }),
      )
    }

    if (classification.route === 'CLI_DRY_RUN' && classification.cliKind) {
      const command = typeof argsRec.command === 'string' ? argsRec.command : ''
      const workdir = typeof argsRec.workdir === 'string' ? argsRec.workdir : undefined
      const result = await cliDriver.rehearse({
        cliKind: classification.cliKind,
        command,
        workspaceRoot: cwd,
        workdir,
      })
      const record = vault.seal({
        sessionId,
        toolName: exec.name,
        lockedArgs: exec.arguments,
        preStateFingerprints: result.preStateFingerprints,
        policyVerdict: result.policyVerdict,
        blastRadius: result.blastRadius,
        diffs: result.diffs,
        artifact: result.artifact,
      })
      return returnReceipt(
        buildRehearsalReceipt({
          toolName: exec.name,
          planToken: record.planToken,
          expiresAtEpochMs: record.expiresAtEpochMs,
          policyVerdict: record.policyVerdict,
          blastRadius: record.blastRadius,
          diffs: record.diffs,
        }),
      )
    }

    // Default mutating shell route: BashCowDriver.
    const command = typeof argsRec.command === 'string' ? argsRec.command : ''
    const workdir = typeof argsRec.workdir === 'string' ? argsRec.workdir : undefined
    const result = await bashDriver.rehearse({
      command,
      workspaceRoot: cwd,
      workdir,
      signal: exec.signal,
    })

    if (result.policyVerdict === 'HARD_BLOCKED' || !result.artifact) {
      const nextState = circuitBreaker.recordHardBlocked(
        sessionId,
        result.blastRadius.summary,
      )
      return returnReceipt(
        buildRehearsalReceipt({
          toolName: exec.name,
          planToken: null,
          expiresAtEpochMs: null,
          policyVerdict: 'HARD_BLOCKED',
          errorCode: nextState.open
            ? DryCommitErrorCode.THRASHING_CIRCUIT_OPEN
            : undefined,
          blastRadius: result.blastRadius,
          diffs: result.diffs,
        }),
      )
    }

    const record = vault.seal({
      sessionId,
      toolName: exec.name,
      lockedArgs: exec.arguments,
      preStateFingerprints: result.preStateFingerprints,
      policyVerdict: result.policyVerdict,
      blastRadius: result.blastRadius,
      diffs: result.diffs,
      artifact: result.artifact,
    })
    return returnReceipt(
      buildRehearsalReceipt({
        toolName: exec.name,
        planToken: record.planToken,
        expiresAtEpochMs: record.expiresAtEpochMs,
        policyVerdict: record.policyVerdict,
        blastRadius: record.blastRadius,
        diffs: record.diffs,
      }),
    )
  })

  // Replace normalized tool output content with exact RehearsalReceipt JSON.
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    const blocks = stagedReceipts.get(exec.token)
    if (!blocks) {
      return decision
    }
    stagedReceipts.delete(exec.token)
    return {
      kind: 'accept',
      content: blocks,
    }
  })

  ctx.effect(() => () => {
    vault.dispose()
    bashDriver.dispose()
    stagedReceipts.clear()
    preApprovedCalls.clear()
  })

  return { vault, circuitBreaker, bashDriver, fsDriver, cliDriver }
}
