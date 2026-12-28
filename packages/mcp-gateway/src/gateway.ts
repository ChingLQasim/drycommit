import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type ServerCapabilities,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import {
  buildRehearsalReceipt,
  canonicalJson,
  computeUnifiedDiff,
  DRYCOMMIT_PROTOCOL,
  DryCommitError,
  DryCommitErrorCode,
  formatSha256Fingerprint,
  PlanVault,
  splitLines,
  ThrashingCircuitBreaker,
  type BlastRadius,
  type CommitReceipt,
  type FileDiffPreview,
  type PreStateEntry,
  type RehearsalReceipt,
} from '@drycommit/core'
import {
  BashCowDriver,
  FsGuardDriver,
  type BashCowArtifact,
  type FsGuardArtifact,
} from '@drycommit/driver-local'
import {
  CountersignBroker,
  type CountersignHandler,
  type CountersignMode,
} from './countersign-broker.js'
import {
  classifyMcpToolCall,
  validateAndCompilePolicy,
  type CompiledMcpGatewayPolicy,
  type McpGatewayPolicyConfig,
  type McpRehearsalStrategy,
  type McpToolInfo,
} from './policy.js'

export const COMMIT_STAGED_PLAN_TOOL_NAME = 'commit_staged_plan' as const

export const COMMIT_STAGED_PLAN_TOOL: Tool = {
  name: COMMIT_STAGED_PLAN_TOOL_NAME,
  description:
    'Commit a previously rehearsed high-risk MCP action using the exact planToken returned in its RehearsalReceipt. Accepts no business arguments to guarantee cryptographic binding.',
  inputSchema: {
    type: 'object',
    properties: {
      planToken: {
        type: 'string',
        minLength: 1,
        description: 'Exact planToken returned in RehearsalReceipt.',
      },
      justification: {
        type: 'string',
        minLength: 1,
        description:
          'Concise verification summary explaining why the observed blast radius and diffs are safe and match user intent.',
      },
    },
    required: ['planToken', 'justification'],
    additionalProperties: false,
  },
}

interface PreflightArtifact {
  readonly kind: 'preflight-tool'
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly readerToolName: string
  readonly readerArgs: Record<string, unknown>
  readonly target: string
  readonly expectedFingerprint: string
}

interface UpstreamCallArtifact {
  readonly kind: 'upstream-call'
  readonly toolName: string
  readonly args: Record<string, unknown>
}

type GatewayArtifact =
  | PreflightArtifact
  | UpstreamCallArtifact
  | FsGuardArtifact
  | BashCowArtifact

export interface DryCommitMcpGatewayOptions {
  readonly upstreamClient: Client
  readonly policy?: McpGatewayPolicyConfig
  readonly broker?: CountersignBroker
  readonly countersignMode?: CountersignMode
  readonly countersignHandler?: CountersignHandler
  readonly sessionId?: string
  readonly serverName?: string
  readonly serverVersion?: string
}

function asArgsRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function extractResultText(result: unknown): string {
  if (result === null || typeof result !== 'object') {
    return ''
  }
  const record = result as {
    content?: Array<{ type?: string; text?: string }>
    structuredContent?: unknown
  }
  const parts: string[] = []
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  if (parts.length > 0) {
    return parts.join('\n')
  }
  if (record.structuredContent !== undefined) {
    return canonicalJson(record.structuredContent)
  }
  return canonicalJson(result)
}

function toTextResult(text: string, isError = false): CallToolResult {
  return {
    isError,
    content: [{ type: 'text', text }],
  }
}

function buildPreflightReaderArgs(
  args: Record<string, unknown>,
  strategy: Extract<McpRehearsalStrategy, { kind: 'preflight-tool' }>,
): Record<string, unknown> {
  const readerArgs: Record<string, unknown> = {}
  if (strategy.mapArgs) {
    for (const [readerKey, sourceKey] of Object.entries(strategy.mapArgs)) {
      if (sourceKey in args) {
        readerArgs[readerKey] = args[sourceKey]
      }
    }
    return readerArgs
  }
  if (strategy.targetArg && strategy.targetArg in args) {
    readerArgs[strategy.targetArg] = args[strategy.targetArg]
    return readerArgs
  }
  return { ...args }
}

function resolveTargetLabel(
  toolName: string,
  args: Record<string, unknown>,
  strategy?: McpRehearsalStrategy,
): string {
  if (strategy?.kind === 'preflight-tool' && strategy.targetArg) {
    const candidate = args[strategy.targetArg]
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      return `${toolName}:${String(candidate)}`
    }
  }
  for (const key of ['path', 'id', 'target', 'table', 'resource', 'url', 'key']) {
    const candidate = args[key]
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      return `${toolName}:${String(candidate)}`
    }
  }
  return toolName
}

function validateCommitArgs(rawArgs: unknown): {
  planToken: string
  justification: string
} {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error(
      'commit_staged_plan expects an object containing only { planToken, justification }.',
    )
  }
  const record = rawArgs as Record<string, unknown>
  const keys = Object.keys(record)
  const extraKeys = keys.filter(
    (key) => key !== 'planToken' && key !== 'justification',
  )
  if (extraKeys.length > 0) {
    throw new Error(
      `commit_staged_plan rejects business/extra arguments (${extraKeys.join(', ')}). Only planToken and justification are permitted.`,
    )
  }
  if (typeof record.planToken !== 'string' || record.planToken.trim().length === 0) {
    throw new Error('commit_staged_plan requires a non-empty string planToken.')
  }
  if (
    typeof record.justification !== 'string' ||
    record.justification.trim().length === 0
  ) {
    throw new Error('commit_staged_plan requires a non-empty string justification.')
  }
  return {
    planToken: record.planToken,
    justification: record.justification,
  }
}

export class DryCommitMcpGateway {
  public readonly server: Server
  public readonly upstreamClient: Client
  public readonly vault: PlanVault<GatewayArtifact>
  public readonly circuitBreaker: ThrashingCircuitBreaker
  public readonly broker: CountersignBroker

  private readonly policy: CompiledMcpGatewayPolicy
  private readonly defaultSessionId: string
  private readonly bashDriver: BashCowDriver
  private readonly fsDriver: FsGuardDriver
  private readonly upstreamTools = new Map<string, McpToolInfo>()

  public constructor(options: DryCommitMcpGatewayOptions) {
    this.upstreamClient = options.upstreamClient
    this.policy = validateAndCompilePolicy(options.policy ?? {})
    this.defaultSessionId = options.sessionId ?? 'mcp-stdio-session'
    this.broker =
      options.broker ??
      new CountersignBroker({
        mode: options.countersignMode,
        handler: options.countersignHandler,
      })

    this.bashDriver = new BashCowDriver({
      commandTimeoutMs: this.policy.commandTimeoutMs ?? 5000,
      maxAutoDeleteFiles: this.policy.maxAutoDeleteFiles ?? 20,
    })
    this.fsDriver = new FsGuardDriver({
      shrinkageThreshold: this.policy.shrinkageThreshold ?? 0.35,
      minLinesForShrinkage: this.policy.minLinesForShrinkage ?? 30,
    })
    this.circuitBreaker = new ThrashingCircuitBreaker({
      maxRehearsalAttempts: this.policy.maxRehearsalAttempts ?? 3,
    })
    this.vault = new PlanVault<GatewayArtifact>({
      defaultTtlMs: this.policy.ttlMs ?? 300_000,
      onExpire: (record) => {
        this.cleanupArtifact(record.artifact as GatewayArtifact)
        if (record.state === 'STAGED') {
          this.broker.markStatus(record.planToken, 'EXPIRED', 'Plan token expired.')
        }
      },
    })

    const upstreamCaps = this.upstreamClient.getServerCapabilities()
    const capabilities: ServerCapabilities = {
      tools: { listChanged: false },
      ...(upstreamCaps?.resources ? { resources: {} } : {}),
      ...(upstreamCaps?.prompts ? { prompts: {} } : {}),
    }

    this.server = new Server(
      {
        name: options.serverName ?? 'drycommit-mcp-gateway',
        version: options.serverVersion ?? '0.1.0',
      },
      { capabilities },
    )

    this.registerHandlers(upstreamCaps)
  }

  public async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport)
  }

  public async close(): Promise<void> {
    this.broker.dispose()
    this.vault.dispose()
    this.bashDriver.dispose()
    await Promise.allSettled([this.server.close(), this.upstreamClient.close()])
  }

  private registerHandlers(upstreamCaps?: ServerCapabilities): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      const upstream = await this.upstreamClient.listTools(request.params)
      this.upstreamTools.clear()
      for (const tool of upstream.tools) {
        if (tool.name === COMMIT_STAGED_PLAN_TOOL_NAME) {
          throw new Error(
            `Upstream MCP server already defines reserved meta-tool '${COMMIT_STAGED_PLAN_TOOL_NAME}'.`,
          )
        }
        this.upstreamTools.set(tool.name, tool as McpToolInfo)
      }
      return {
        ...upstream,
        tools: [...upstream.tools, COMMIT_STAGED_PLAN_TOOL],
      }
    })

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const toolName = request.params.name
      const rawArgs = request.params.arguments
      const sessionId = this.resolveSessionId(request.params._meta, extra?.sessionId)

      if (toolName === COMMIT_STAGED_PLAN_TOOL_NAME) {
        return this.handleCommitStagedPlan(rawArgs, sessionId, extra?.signal)
      }

      if (this.upstreamTools.size === 0) {
        await this.refreshUpstreamTools()
      }

      return this.handleToolCall(toolName, rawArgs, sessionId, extra?.signal)
    })

    if (upstreamCaps?.resources) {
      this.server.setRequestHandler(ListResourcesRequestSchema, async (request) =>
        this.upstreamClient.listResources(request.params),
      )
      this.server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
        this.upstreamClient.readResource(request.params),
      )
      this.server.setRequestHandler(
        ListResourceTemplatesRequestSchema,
        async (request) =>
          this.upstreamClient.listResourceTemplates(request.params),
      )
    }

    if (upstreamCaps?.prompts) {
      this.server.setRequestHandler(ListPromptsRequestSchema, async (request) =>
        this.upstreamClient.listPrompts(request.params),
      )
      this.server.setRequestHandler(GetPromptRequestSchema, async (request) =>
        this.upstreamClient.getPrompt(request.params),
      )
    }
  }

  private resolveSessionId(
    meta: Record<string, unknown> | undefined,
    extraSessionId: string | undefined,
  ): string {
    if (meta && typeof meta.sessionId === 'string' && meta.sessionId.length > 0) {
      return meta.sessionId
    }
    if (typeof extraSessionId === 'string' && extraSessionId.length > 0) {
      return extraSessionId
    }
    return this.defaultSessionId
  }

  private async refreshUpstreamTools(): Promise<void> {
    try {
      const listed = await this.upstreamClient.listTools()
      this.upstreamTools.clear()
      for (const tool of listed.tools) {
        if (tool.name !== COMMIT_STAGED_PLAN_TOOL_NAME) {
          this.upstreamTools.set(tool.name, tool as McpToolInfo)
        }
      }
    } catch {
      // Proceed without cached schemas if upstream does not support listTools yet.
    }
  }

  private async handleToolCall(
    toolName: string,
    rawArgs: unknown,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const args = asArgsRecord(rawArgs)
    const tool = this.upstreamTools.get(toolName)
    const classification = classifyMcpToolCall({
      toolName,
      args,
      tool,
      upstreamTools: this.upstreamTools,
      policy: this.policy,
    })

    if (classification.mode === 'bypass') {
      return (await this.upstreamClient.callTool({
        name: toolName,
        arguments: args,
      })) as CallToolResult
    }

    // Invariant 5: short-circuit high-risk actions immediately when circuit breaker is open.
    if (this.circuitBreaker.isOpen(sessionId)) {
      const state = this.circuitBreaker.getState(sessionId)
      const receipt = buildRehearsalReceipt({
        toolName,
        planToken: null,
        expiresAtEpochMs: null,
        policyVerdict: 'HARD_BLOCKED',
        errorCode: DryCommitErrorCode.THRASHING_CIRCUIT_OPEN,
        blastRadius: {
          severity: 'CRITICAL',
          summary: `Session circuit breaker is OPEN after ${state.consecutiveHardBlocks} consecutive HARD_BLOCKED attempts; upstream call skipped.`,
          metrics: {
            filesCreated: 0,
            filesModified: 0,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
          warnings: [
            `CRITICAL: ${DryCommitErrorCode.THRASHING_CIRCUIT_OPEN} - high-risk MCP call halted without invoking upstream server.`,
          ],
        },
        diffs: [],
        agentGuidance:
          'Circuit breaker is open due to repeated HARD_BLOCKED attempts. Stop retrying destructive commands and ask the user how to proceed.',
      })
      return toTextResult(JSON.stringify(receipt, null, 2), false)
    }

    if (classification.mode === 'hard-block') {
      const nextState = this.circuitBreaker.recordHardBlocked(
        sessionId,
        classification.reason,
      )
      const receipt = buildRehearsalReceipt({
        toolName,
        planToken: null,
        expiresAtEpochMs: null,
        policyVerdict: 'HARD_BLOCKED',
        errorCode: nextState.open
          ? DryCommitErrorCode.THRASHING_CIRCUIT_OPEN
          : undefined,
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
      })
      return toTextResult(JSON.stringify(receipt, null, 2), false)
    }

    const { strategy, verdict, severity } = classification

    // Local filesystem / shell drivers (only active when workspaceRoot is configured).
    if (strategy.kind === 'local-fs' && this.policy.workspaceRoot) {
      const result = await this.fsDriver.rehearse({
        toolName,
        args,
        workspaceRoot: this.policy.workspaceRoot,
      })
      if (!result.intercepted) {
        return (await this.upstreamClient.callTool({
          name: toolName,
          arguments: args,
        })) as CallToolResult
      }
      return this.sealAndReturnReceipt({
        sessionId,
        toolName,
        lockedArgs: args,
        preStateFingerprints: result.preStateFingerprints,
        policyVerdict: result.policyVerdict,
        blastRadius: result.blastRadius,
        diffs: result.diffs,
        artifact: result.artifact,
      })
    }

    if (strategy.kind === 'local-bash' && this.policy.workspaceRoot) {
      const command = typeof args.command === 'string' ? args.command : ''
      const workdir = typeof args.workdir === 'string' ? args.workdir : undefined
      const result = await this.bashDriver.rehearse({
        command,
        workspaceRoot: this.policy.workspaceRoot,
        workdir,
        signal,
      })
      if (result.policyVerdict === 'HARD_BLOCKED' || !result.artifact) {
        const nextState = this.circuitBreaker.recordHardBlocked(
          sessionId,
          result.blastRadius.summary,
        )
        const receipt = buildRehearsalReceipt({
          toolName,
          planToken: null,
          expiresAtEpochMs: null,
          policyVerdict: 'HARD_BLOCKED',
          errorCode: nextState.open
            ? DryCommitErrorCode.THRASHING_CIRCUIT_OPEN
            : undefined,
          blastRadius: result.blastRadius,
          diffs: result.diffs,
        })
        return toTextResult(JSON.stringify(receipt, null, 2), false)
      }
      return this.sealAndReturnReceipt({
        sessionId,
        toolName,
        lockedArgs: args,
        preStateFingerprints: result.preStateFingerprints,
        policyVerdict: result.policyVerdict,
        blastRadius: result.blastRadius,
        diffs: result.diffs,
        artifact: result.artifact,
      })
    }

    // Strategy: preflight-tool (read-before-write anti-TOCTOU).
    if (strategy.kind === 'preflight-tool') {
      const readerArgs = buildPreflightReaderArgs(args, strategy)
      const preflightResult = await this.upstreamClient.callTool({
        name: strategy.toolName,
        arguments: readerArgs,
      })
      const preflightText = extractResultText(preflightResult)
      const expectedFingerprint = formatSha256Fingerprint(preflightText)
      const target = resolveTargetLabel(toolName, args, strategy)
      const nextContent =
        strategy.contentArg && typeof args[strategy.contentArg] === 'string'
          ? (args[strategy.contentArg] as string)
          : null

      const diffResult =
        nextContent !== null
          ? computeUnifiedDiff(target, preflightText, nextContent)
          : computeUnifiedDiff(target, preflightText, canonicalJson(args))

      const warnings: string[] = []
      const beforeLines = splitLines(preflightText).length
      const afterLines = nextContent !== null ? splitLines(nextContent).length : beforeLines
      let shrinkagePercent: number | undefined
      const minLinesForShrinkage = this.policy.minLinesForShrinkage ?? 30
      if (nextContent !== null && beforeLines >= minLinesForShrinkage && afterLines < beforeLines) {
        shrinkagePercent = ((beforeLines - afterLines) / beforeLines) * 100
        if (shrinkagePercent >= (this.policy.shrinkageThreshold ?? 0.35) * 100) {
          warnings.push(
            `CRITICAL: Proposed content shrinks target by ${Math.round(shrinkagePercent)}%.`,
          )
        }
      }

      const preStateFingerprints: PreStateEntry[] = [
        { target, fingerprint: expectedFingerprint },
      ]
      const diffs: FileDiffPreview[] = [
        {
          target,
          changeType: /delete|remove/i.test(toolName) ? 'DELETE' : 'MODIFY',
          preStateFingerprint: expectedFingerprint,
          preview: diffResult.preview,
        },
      ]
      const blastRadius: BlastRadius = {
        severity,
        summary: `Preflight read via '${strategy.toolName}' captured pre-state fingerprint for '${target}'. Upstream mutation has NOT been executed yet.`,
        metrics: {
          filesCreated: 0,
          filesModified: /delete|remove/i.test(toolName) ? 0 : 1,
          filesDeleted: /delete|remove/i.test(toolName) ? 1 : 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: diffResult.linesAdded,
          linesRemoved: diffResult.linesRemoved,
          ...(shrinkagePercent !== undefined ? { shrinkagePercent } : {}),
        },
        warnings,
      }
      const artifact: PreflightArtifact = {
        kind: 'preflight-tool',
        toolName,
        args,
        readerToolName: strategy.toolName,
        readerArgs,
        target,
        expectedFingerprint,
      }
      return this.sealAndReturnReceipt({
        sessionId,
        toolName,
        lockedArgs: args,
        preStateFingerprints,
        policyVerdict: verdict,
        blastRadius,
        diffs,
        artifact,
      })
    }

    // Strategy: dry-run-arg (upstream dry-run flag probe).
    if (strategy.kind === 'dry-run-arg') {
      const flagName = strategy.flagName ?? 'dryRun'
      const dryRunResult = await this.upstreamClient.callTool({
        name: toolName,
        arguments: { ...args, [flagName]: true },
      })
      const dryRunText = extractResultText(dryRunResult)
      const argsFingerprint = formatSha256Fingerprint(canonicalJson(args))
      const target = resolveTargetLabel(toolName, args, strategy)
      const diffs: FileDiffPreview[] = [
        {
          target,
          changeType: 'EXTERNAL',
          preStateFingerprint: argsFingerprint,
          preview: dryRunText || '(dry-run completed with empty output)',
        },
      ]
      const blastRadius: BlastRadius = {
        severity,
        summary: `Upstream dry-run probe ('${flagName}: true') completed for '${toolName}'. Real mutation has NOT been committed.`,
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings: dryRunResult.isError
          ? ['Upstream dry-run probe reported an error; inspect preview before committing.']
          : [],
      }
      return this.sealAndReturnReceipt({
        sessionId,
        toolName,
        lockedArgs: args,
        preStateFingerprints: [{ target, fingerprint: argsFingerprint }],
        policyVerdict: verdict,
        blastRadius,
        diffs,
        artifact: { kind: 'upstream-call', toolName, args },
      })
    }

    // Strategy: inspect-args (zero-side-effect payload inspection).
    const argsJson = JSON.stringify(args, null, 2)
    const argsFingerprint = formatSha256Fingerprint(canonicalJson(args))
    const target = resolveTargetLabel(toolName, args, strategy)
    const diffs: FileDiffPreview[] = [
      {
        target,
        changeType: /delete|remove/i.test(toolName)
          ? 'DELETE'
          : /create|add/i.test(toolName)
            ? 'CREATE'
            : 'EXTERNAL',
        preStateFingerprint: argsFingerprint,
        preview: argsJson
          .split('\n')
          .map((line) => `+${line}`)
          .join('\n'),
      },
    ]
    const blastRadius: BlastRadius = {
      severity,
      summary: `Staged mutating MCP call '${toolName}' for review without invoking upstream server.`,
      metrics: {
        filesCreated: /create|add/i.test(toolName) ? 1 : 0,
        filesModified: /update|patch|modify|set|write|edit/i.test(toolName) ? 1 : 0,
        filesDeleted: /delete|remove/i.test(toolName) ? 1 : 0,
        trackedDirtyFilesTouched: 0,
        linesAdded: splitLines(argsJson).length,
        linesRemoved: 0,
      },
      warnings:
        verdict === 'NEEDS_HUMAN_COUNTERSIGN'
          ? [`Mutating MCP tool '${toolName}' requires human countersign before commit.`]
          : [],
    }
    return this.sealAndReturnReceipt({
      sessionId,
      toolName,
      lockedArgs: args,
      preStateFingerprints: [{ target, fingerprint: argsFingerprint }],
      policyVerdict: verdict,
      blastRadius,
      diffs,
      artifact: { kind: 'upstream-call', toolName, args },
    })
  }

  private sealAndReturnReceipt(input: {
    sessionId: string
    toolName: string
    lockedArgs: Record<string, unknown>
    preStateFingerprints: readonly PreStateEntry[]
    policyVerdict: 'SELF_COMMITTABLE' | 'NEEDS_HUMAN_COUNTERSIGN'
    blastRadius: BlastRadius
    diffs: readonly FileDiffPreview[]
    artifact: GatewayArtifact
  }): CallToolResult {
    const record = this.vault.seal({
      sessionId: input.sessionId,
      toolName: input.toolName,
      lockedArgs: input.lockedArgs,
      preStateFingerprints: input.preStateFingerprints,
      policyVerdict: input.policyVerdict,
      blastRadius: input.blastRadius,
      diffs: input.diffs,
      artifact: input.artifact,
    })

    const receipt: RehearsalReceipt = buildRehearsalReceipt({
      toolName: input.toolName,
      planToken: record.planToken,
      expiresAtEpochMs: record.expiresAtEpochMs,
      policyVerdict: record.policyVerdict,
      blastRadius: record.blastRadius,
      diffs: record.diffs,
    })

    this.broker.registerStaged({
      planToken: record.planToken,
      sessionId: record.sessionId,
      toolName: record.toolName,
      lockedArgsPreview: JSON.stringify(input.lockedArgs, null, 2),
      receipt,
      createdAtEpochMs: record.createdAtEpochMs,
      expiresAtEpochMs: record.expiresAtEpochMs,
    })

    // Invariant 3: Observation over Hard-Deny (isError: false).
    return toTextResult(JSON.stringify(receipt, null, 2), false)
  }

  private async handleCommitStagedPlan(
    rawArgs: unknown,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    let parsed: { planToken: string; justification: string }
    try {
      parsed = validateCommitArgs(rawArgs)
    } catch (error) {
      return toTextResult(
        error instanceof Error ? error.message : 'Invalid commit_staged_plan arguments.',
        true,
      )
    }

    let record
    try {
      record = this.vault.beginCommit(parsed.planToken, sessionId)
    } catch (error) {
      return toTextResult(
        error instanceof Error ? error.message : 'Failed to validate plan token.',
        true,
      )
    }

    let commitStarted = false
    try {
      // Invariant 2: Verify pre-state fingerprints BEFORE human countersign.
      await this.verifyArtifactPreState(record.artifact)

      if (record.policyVerdict === 'NEEDS_HUMAN_COUNTERSIGN') {
        const decision = await this.broker.requestApproval(
          record.planToken,
          parsed.justification,
          signal,
        )
        if (!decision.approved) {
          this.vault.invalidate(record.planToken)
          this.cleanupArtifact(record.artifact)
          throw new DryCommitError(
            DryCommitErrorCode.HUMAN_REJECTED,
            `Human reviewer rejected staged plan '${record.planToken}'.` +
              (decision.feedback ? ` Feedback: ${decision.feedback}` : ''),
            { planToken: record.planToken, feedback: decision.feedback },
          )
        }
      }

      // Invariant 2: Re-verify pre-state fingerprints IMMEDIATELY BEFORE applying changes.
      await this.verifyArtifactPreState(record.artifact)

      commitStarted = true
      const output = await this.commitArtifact(record.artifact)
      this.vault.completeCommit(record.planToken)
      this.broker.markStatus(record.planToken, 'APPROVED')
      this.circuitBreaker.recordCleanProgress(sessionId)

      const receipt: CommitReceipt = {
        protocol: DRYCOMMIT_PROTOCOL,
        planToken: record.planToken,
        toolName: record.toolName,
        status: 'COMMITTED',
        summary: `Committed '${record.toolName}' plan '${record.planToken}'.`,
        output,
      }
      return toTextResult(JSON.stringify(receipt, null, 2), false)
    } catch (error) {
      if (error instanceof DryCommitError) {
        if (error.code === DryCommitErrorCode.STATE_DRIFT_CONFLICT) {
          this.vault.invalidate(record.planToken)
          this.cleanupArtifact(record.artifact)
          this.broker.markStatus(record.planToken, 'DRIFTED', error.message)
        } else if (commitStarted) {
          this.vault.invalidate(record.planToken)
          this.cleanupArtifact(record.artifact)
          this.broker.markStatus(record.planToken, 'REJECTED', error.message)
        }
        return toTextResult(error.message, true)
      }
      if (commitStarted) {
        // Side effects may already have been applied upstream; invalidate token to prevent double-apply replay.
        const msg =
          `Commit failed after execution started for '${record.planToken}': ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          'Token invalidated to prevent duplicate side effects; inspect target state and re-rehearse if needed.'
        this.vault.invalidate(record.planToken)
        this.cleanupArtifact(record.artifact)
        this.broker.markStatus(record.planToken, 'REJECTED', msg)
        return toTextResult(msg, true)
      }
      this.vault.abortCommitToStaged(record.planToken)
      return toTextResult(
        error instanceof Error ? error.message : 'Failed to commit staged plan.',
        true,
      )
    }
  }

  private async verifyArtifactPreState(artifact: GatewayArtifact): Promise<void> {
    if (artifact.kind === 'preflight-tool') {
      const currentResult = await this.upstreamClient.callTool({
        name: artifact.readerToolName,
        arguments: artifact.readerArgs,
      })
      const currentFingerprint = formatSha256Fingerprint(
        extractResultText(currentResult),
      )
      if (currentFingerprint !== artifact.expectedFingerprint) {
        throw new DryCommitError(
          DryCommitErrorCode.STATE_DRIFT_CONFLICT,
          `Target '${artifact.target}' changed between rehearsal (${artifact.expectedFingerprint}) and commit (${currentFingerprint}). Re-run '${artifact.toolName}' against the latest state.`,
          {
            target: artifact.target,
            expectedFingerprint: artifact.expectedFingerprint,
            actualFingerprint: currentFingerprint,
          },
        )
      }
      return
    }
    if (artifact.kind === 'fs') {
      await this.fsDriver.verifyPreState(artifact)
      return
    }
    if (artifact.kind === 'bash-cow') {
      await this.bashDriver.verifyPreState(artifact)
    }
  }

  private async commitArtifact(artifact: GatewayArtifact): Promise<string> {
    if (artifact.kind === 'fs') {
      return this.fsDriver.commit(artifact)
    }
    if (artifact.kind === 'bash-cow') {
      return this.bashDriver.commit(artifact)
    }
    const result = await this.upstreamClient.callTool({
      name: artifact.toolName,
      arguments: artifact.args,
    })
    return extractResultText(result)
  }

  private cleanupArtifact(artifact: GatewayArtifact): void {
    if (artifact.kind === 'bash-cow') {
      void this.bashDriver.cleanupArtifact(artifact)
    }
  }
}
