import type { BlastSeverity, PolicyVerdict } from '@drycommit/core'

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

export interface McpToolInfo {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: {
    readonly type?: string
    readonly properties?: Record<string, unknown>
    readonly required?: readonly string[]
    readonly [key: string]: unknown
  }
  readonly annotations?: McpToolAnnotations
}

export type McpRehearsalStrategy =
  | {
      readonly kind: 'preflight-tool'
      readonly toolName: string
      readonly mapArgs?: Readonly<Record<string, string>>
      readonly targetArg?: string
      readonly contentArg?: string
    }
  | {
      readonly kind: 'dry-run-arg'
      readonly flagName?: string
    }
  | {
      readonly kind: 'local-fs'
    }
  | {
      readonly kind: 'local-bash'
    }
  | {
      readonly kind: 'inspect-args'
    }

export interface HardBlockPattern {
  readonly argPath?: string
  readonly pattern: string
  readonly flags?: string
  readonly reason: string
}

export interface McpToolRule {
  /** Exact name, glob (`*`, `?`), or regex prefixed with `re:`. */
  readonly match: string
  readonly mode: 'bypass' | 'hard-block' | 'rehearse'
  readonly verdict?: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly severity?: BlastSeverity
  readonly strategy?: McpRehearsalStrategy
  readonly reason?: string
  readonly hardBlockPatterns?: readonly HardBlockPattern[]
}

export interface McpGatewayPolicyConfig {
  readonly ttlMs?: number
  readonly maxRehearsalAttempts?: number
  readonly defaultMutatingVerdict?: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly workspaceRoot?: string
  readonly commandTimeoutMs?: number
  readonly maxAutoDeleteFiles?: number
  readonly shrinkageThreshold?: number
  readonly minLinesForShrinkage?: number
  readonly rules?: readonly McpToolRule[]
}

export type ClassifiedMcpCall =
  | { readonly mode: 'bypass' }
  | { readonly mode: 'hard-block'; readonly reason: string }
  | {
      readonly mode: 'rehearse'
      readonly verdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
      readonly severity: BlastSeverity
      readonly strategy: McpRehearsalStrategy
    }

interface BuiltinRedline {
  readonly regex: RegExp
  readonly reason: string
}

const READ_ONLY_PREFIX =
  /^(get|list|read|search|find|query|describe|inspect|fetch|count|check|ping|health|status)(_|-|[A-Z]|$)/

const LOW_RISK_CREATE_PREFIX = /^(create|add|new)(_|-|[A-Z]|$)/

const HIGH_RISK_PREFIX =
  /^(delete|remove|drop|truncate|purge|destroy|update|patch|overwrite|replace|set|write|edit|modify|execute|exec|run|send|publish|deploy|apply|scale|reset)(_|-|[A-Z]|$)/

const BUILTIN_REDLINES: readonly BuiltinRedline[] = [
  {
    regex: /\bdrop\s+(table|database|schema)\b/i,
    reason: 'Destructive SQL DDL statement (DROP TABLE/DATABASE/SCHEMA) is hard-blocked.',
  },
  {
    regex: /\btruncate\s+table\b/i,
    reason: 'Destructive SQL statement (TRUNCATE TABLE) is hard-blocked.',
  },
  {
    regex: /\bdelete\s+from\s+[`"\w.[\]]+\s*;?\s*$/i,
    reason: 'Unfiltered SQL DELETE without a WHERE clause is hard-blocked.',
  },
  {
    regex: /\bdelete\s+from\s+[`"\w.[\]]+[\s\S]*\bwhere\s+(?:1\s*=\s*1|true)\s*;?\s*$/i,
    reason: 'SQL DELETE with tautological WHERE clause is hard-blocked.',
  },
  {
    regex: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/(?:\s|\*|$)|~(?:\s|\/|$)|\.git(?:\s|\/|$))/,
    reason: 'Recursive deletion targeting filesystem root, home directory, or .git metadata is hard-blocked.',
  },
  {
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    reason: 'Payload contains a potential secret API key (sk-...).',
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    reason: 'Payload contains a potential AWS access key ID (AKIA...).',
  },
  {
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    reason: 'Payload contains an embedded private key block.',
  },
]

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface CompiledHardBlockPattern extends HardBlockPattern {
  readonly compiledRegex: RegExp
}

export interface CompiledMcpToolRule extends McpToolRule {
  readonly compiledMatch: RegExp | null
  readonly compiledHardBlockPatterns: readonly CompiledHardBlockPattern[]
}

export interface CompiledMcpGatewayPolicy extends McpGatewayPolicyConfig {
  readonly compiledRules: readonly CompiledMcpToolRule[]
}

const VALID_MODES = new Set(['bypass', 'hard-block', 'rehearse'])
const VALID_VERDICTS = new Set(['SELF_COMMITTABLE', 'NEEDS_HUMAN_COUNTERSIGN'])
const VALID_SEVERITIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])
const VALID_STRATEGY_KINDS = new Set([
  'preflight-tool',
  'dry-run-arg',
  'local-fs',
  'local-bash',
  'inspect-args',
])

function compileToolPattern(pattern: string, ruleIndex: number): RegExp | null {
  if (pattern.startsWith('re:')) {
    const source = pattern.slice(3)
    try {
      return new RegExp(source)
    } catch (error) {
      throw new Error(
        `Invalid regex in policy.rules[${ruleIndex}].match ('${pattern}'): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return null
  }
  let source = '^'
  for (const ch of pattern) {
    if (ch === '*') {
      source += '.*'
    } else if (ch === '?') {
      source += '.'
    } else {
      source += escapeRegexChar(ch)
    }
  }
  source += '$'
  return new RegExp(source)
}

function assertPositiveNumber(
  value: unknown,
  field: string,
  requireInteger = false,
): void {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid policy.${field}: expected a positive number.`)
  }
  if (requireInteger && !Number.isInteger(value)) {
    throw new Error(`Invalid policy.${field}: expected a positive integer.`)
  }
}

export function validateAndCompilePolicy(raw: unknown): CompiledMcpGatewayPolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid gateway policy: expected a JSON object.')
  }
  const obj = raw as Record<string, unknown>

  assertPositiveNumber(obj.ttlMs, 'ttlMs')
  assertPositiveNumber(obj.maxRehearsalAttempts, 'maxRehearsalAttempts', true)
  assertPositiveNumber(obj.commandTimeoutMs, 'commandTimeoutMs')
  assertPositiveNumber(obj.maxAutoDeleteFiles, 'maxAutoDeleteFiles', true)
  assertPositiveNumber(obj.minLinesForShrinkage, 'minLinesForShrinkage', true)

  if (obj.shrinkageThreshold !== undefined) {
    if (
      typeof obj.shrinkageThreshold !== 'number' ||
      !Number.isFinite(obj.shrinkageThreshold) ||
      obj.shrinkageThreshold <= 0 ||
      obj.shrinkageThreshold > 1
    ) {
      throw new Error('Invalid policy.shrinkageThreshold: expected a number in (0, 1].')
    }
  }

  if (
    obj.defaultMutatingVerdict !== undefined &&
    (typeof obj.defaultMutatingVerdict !== 'string' ||
      !VALID_VERDICTS.has(obj.defaultMutatingVerdict))
  ) {
    throw new Error(
      "Invalid policy.defaultMutatingVerdict: expected 'SELF_COMMITTABLE' or 'NEEDS_HUMAN_COUNTERSIGN'.",
    )
  }

  if (obj.workspaceRoot !== undefined && typeof obj.workspaceRoot !== 'string') {
    throw new Error('Invalid policy.workspaceRoot: expected a string.')
  }

  const compiledRules: CompiledMcpToolRule[] = []
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules)) {
      throw new Error('Invalid policy.rules: expected an array.')
    }
    for (let i = 0; i < obj.rules.length; i += 1) {
      const entry = obj.rules[i]
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid policy.rules[${i}]: expected an object.`)
      }
      const rule = entry as Record<string, unknown>
      if (typeof rule.match !== 'string' || rule.match.trim().length === 0) {
        throw new Error(`Invalid policy.rules[${i}].match: expected a non-empty string.`)
      }
      if (typeof rule.mode !== 'string' || !VALID_MODES.has(rule.mode)) {
        throw new Error(
          `Invalid policy.rules[${i}].mode: expected 'bypass', 'hard-block', or 'rehearse'.`,
        )
      }
      if (
        rule.verdict !== undefined &&
        (typeof rule.verdict !== 'string' || !VALID_VERDICTS.has(rule.verdict))
      ) {
        throw new Error(
          `Invalid policy.rules[${i}].verdict: expected 'SELF_COMMITTABLE' or 'NEEDS_HUMAN_COUNTERSIGN'.`,
        )
      }
      if (
        rule.severity !== undefined &&
        (typeof rule.severity !== 'string' || !VALID_SEVERITIES.has(rule.severity))
      ) {
        throw new Error(
          `Invalid policy.rules[${i}].severity: expected 'LOW', 'MEDIUM', 'HIGH', or 'CRITICAL'.`,
        )
      }
      if (rule.strategy !== undefined) {
        if (
          rule.strategy === null ||
          typeof rule.strategy !== 'object' ||
          Array.isArray(rule.strategy)
        ) {
          throw new Error(`Invalid policy.rules[${i}].strategy: expected an object.`)
        }
        const strat = rule.strategy as Record<string, unknown>
        if (typeof strat.kind !== 'string' || !VALID_STRATEGY_KINDS.has(strat.kind)) {
          throw new Error(`Invalid policy.rules[${i}].strategy.kind: unsupported strategy.`)
        }
        if (
          strat.kind === 'preflight-tool' &&
          (typeof strat.toolName !== 'string' || strat.toolName.trim().length === 0)
        ) {
          throw new Error(
            `Invalid policy.rules[${i}].strategy.toolName: expected a non-empty string.`,
          )
        }
      }

      const compiledHardBlockPatterns: CompiledHardBlockPattern[] = []
      if (rule.hardBlockPatterns !== undefined) {
        if (!Array.isArray(rule.hardBlockPatterns)) {
          throw new Error(
            `Invalid policy.rules[${i}].hardBlockPatterns: expected an array.`,
          )
        }
        for (let j = 0; j < rule.hardBlockPatterns.length; j += 1) {
          const hp = rule.hardBlockPatterns[j]
          if (hp === null || typeof hp !== 'object' || Array.isArray(hp)) {
            throw new Error(
              `Invalid policy.rules[${i}].hardBlockPatterns[${j}]: expected an object.`,
            )
          }
          const hpObj = hp as Record<string, unknown>
          if (typeof hpObj.pattern !== 'string' || hpObj.pattern.length === 0) {
            throw new Error(
              `Invalid policy.rules[${i}].hardBlockPatterns[${j}].pattern: expected a non-empty string.`,
            )
          }
          if (typeof hpObj.reason !== 'string' || hpObj.reason.length === 0) {
            throw new Error(
              `Invalid policy.rules[${i}].hardBlockPatterns[${j}].reason: expected a non-empty string.`,
            )
          }
          const flags = hpObj.flags === undefined ? 'i' : String(hpObj.flags)
          let compiledRegex: RegExp
          try {
            compiledRegex = new RegExp(hpObj.pattern, flags)
          } catch (error) {
            throw new Error(
              `Invalid regex in policy.rules[${i}].hardBlockPatterns[${j}]: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
          compiledHardBlockPatterns.push({
            ...(hpObj as unknown as HardBlockPattern),
            compiledRegex,
          })
        }
      }

      compiledRules.push({
        ...(rule as unknown as McpToolRule),
        compiledMatch: compileToolPattern(rule.match, i),
        compiledHardBlockPatterns,
      })
    }
  }

  return {
    ...(obj as McpGatewayPolicyConfig),
    compiledRules,
  }
}

export function matchToolPattern(pattern: string, toolName: string): boolean {
  const compiled = compileToolPattern(pattern, 0)
  return compiled === null ? pattern === toolName : compiled.test(toolName)
}

function collectStringValues(
  value: unknown,
  prefix: string,
  out: Array<{ path: string; text: string }>,
): void {
  if (typeof value === 'string') {
    out.push({ path: prefix || '$', text: value })
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStringValues(value[i], `${prefix}[${i}]`, out)
    }
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${key}` : key
      collectStringValues(entry, nextPath, out)
    }
  }
}

function checkHardBlockPatterns(
  args: Record<string, unknown>,
  customPatterns: readonly HardBlockPattern[] = [],
  compiledPatterns?: readonly CompiledHardBlockPattern[],
): string | null {
  const strings: Array<{ path: string; text: string }> = []
  collectStringValues(args, '', strings)

  if (compiledPatterns) {
    for (const custom of compiledPatterns) {
      for (const entry of strings) {
        if (custom.argPath && entry.path !== custom.argPath) {
          continue
        }
        if (custom.compiledRegex.test(entry.text)) {
          return custom.reason
        }
      }
    }
  } else {
    for (const custom of customPatterns) {
      const regex = new RegExp(custom.pattern, custom.flags ?? 'i')
      for (const entry of strings) {
        if (custom.argPath && entry.path !== custom.argPath) {
          continue
        }
        if (regex.test(entry.text)) {
          return custom.reason
        }
      }
    }
  }

  for (const redline of BUILTIN_REDLINES) {
    for (const entry of strings) {
      if (redline.regex.test(entry.text)) {
        return redline.reason
      }
    }
  }

  return null
}

function findDryRunProperty(tool?: McpToolInfo): string | undefined {
  const props = tool?.inputSchema?.properties
  if (!props || typeof props !== 'object') {
    return undefined
  }
  for (const candidate of ['dryRun', 'dry_run']) {
    const def = props[candidate]
    if (
      def !== null &&
      typeof def === 'object' &&
      (def as Record<string, unknown>).type === 'boolean'
    ) {
      return candidate
    }
  }
  return undefined
}

function autoPairPreflightStrategy(
  toolName: string,
  args: Record<string, unknown>,
  upstreamTools: ReadonlyMap<string, McpToolInfo>,
): McpRehearsalStrategy | undefined {
  // File mutation tools paired with read_file.
  const fileMatch = /^(write|edit|delete|update|remove|patch)_file$/i.exec(toolName)
  if (fileMatch && upstreamTools.has('read_file') && typeof args.path === 'string') {
    const contentArg =
      typeof args.content === 'string'
        ? 'content'
        : typeof args.newContent === 'string'
          ? 'newContent'
          : undefined
    return {
      kind: 'preflight-tool',
      toolName: 'read_file',
      mapArgs: { path: 'path' },
      targetArg: 'path',
      ...(contentArg ? { contentArg } : {}),
    }
  }

  // Generic CRUD pairing: update_<entity> / delete_<entity> / patch_<entity> / remove_<entity> -> get_<entity>.
  const entityMatch = /^(update|delete|patch|remove)_([a-zA-Z0-9_]+)$/.exec(toolName)
  if (entityMatch) {
    const entity = entityMatch[2]!
    const readerName = `get_${entity}`
    if (upstreamTools.has(readerName)) {
      const camelId = `${entity}Id`
      const snakeId = `${entity}_id`
      const idKey =
        args.id !== undefined
          ? 'id'
          : args[camelId] !== undefined
            ? camelId
            : args[snakeId] !== undefined
              ? snakeId
              : undefined
      if (idKey) {
        const readerProps = upstreamTools.get(readerName)?.inputSchema?.properties
        const readerArg =
          readerProps && idKey in readerProps
            ? idKey
            : readerProps && 'id' in readerProps
              ? 'id'
              : idKey
        const contentArg =
          typeof args.content === 'string'
            ? 'content'
            : typeof args.value === 'string'
              ? 'value'
              : typeof args.data === 'string'
                ? 'data'
                : undefined
        return {
          kind: 'preflight-tool',
          toolName: readerName,
          mapArgs: { [readerArg]: idKey },
          targetArg: idKey,
          ...(contentArg ? { contentArg } : {}),
        }
      }
    }
  }

  return undefined
}

export function classifyMcpToolCall(input: {
  toolName: string
  args: Record<string, unknown>
  tool?: McpToolInfo
  upstreamTools: ReadonlyMap<string, McpToolInfo>
  policy: McpGatewayPolicyConfig | CompiledMcpGatewayPolicy
}): ClassifiedMcpCall {
  const { toolName, args, tool, upstreamTools, policy } = input

  // 1. Explicit rules take highest precedence (use pre-compiled regexes when available).
  const compiledPolicy =
    'compiledRules' in policy ? policy : undefined
  const rules: readonly (McpToolRule | CompiledMcpToolRule)[] =
    compiledPolicy ? compiledPolicy.compiledRules : (policy.rules ?? [])

  for (const rule of rules) {
    const matches =
      'compiledMatch' in rule
        ? rule.compiledMatch === null
          ? rule.match === toolName
          : rule.compiledMatch.test(toolName)
        : matchToolPattern(rule.match, toolName)
    if (!matches) {
      continue
    }
    if (rule.mode === 'bypass') {
      return { mode: 'bypass' }
    }
    if (rule.mode === 'hard-block') {
      return {
        mode: 'hard-block',
        reason: rule.reason ?? `Tool '${toolName}' is hard-blocked by gateway policy.`,
      }
    }
    const blockReason = checkHardBlockPatterns(
      args,
      rule.hardBlockPatterns,
      'compiledHardBlockPatterns' in rule ? rule.compiledHardBlockPatterns : undefined,
    )
    if (blockReason) {
      return { mode: 'hard-block', reason: blockReason }
    }
    const strategy =
      rule.strategy ??
      autoPairPreflightStrategy(toolName, args, upstreamTools) ?? {
        kind: 'inspect-args' as const,
      }
    return {
      mode: 'rehearse',
      verdict:
        rule.verdict ?? policy.defaultMutatingVerdict ?? 'NEEDS_HUMAN_COUNTERSIGN',
      severity: rule.severity ?? (rule.verdict === 'SELF_COMMITTABLE' ? 'LOW' : 'HIGH'),
      strategy,
    }
  }

  // 2. Zero-config annotation / naming read-only pass-through.
  const isDestructive = tool?.annotations?.destructiveHint === true
  if (!isDestructive && tool?.annotations?.readOnlyHint === true) {
    return { mode: 'bypass' }
  }
  if (!isDestructive && READ_ONLY_PREFIX.test(toolName)) {
    return { mode: 'bypass' }
  }

  // 3. Built-in safety redlines across arguments.
  const redlineReason = checkHardBlockPatterns(args)
  if (redlineReason) {
    return { mode: 'hard-block', reason: redlineReason }
  }

  // 4. Auto-pair preflight reader if upstream exposes one.
  const preflight = autoPairPreflightStrategy(toolName, args, upstreamTools)
  const dryRunProp = findDryRunProperty(tool)
  const strategy: McpRehearsalStrategy =
    preflight ??
    (dryRunProp
      ? { kind: 'dry-run-arg', flagName: dryRunProp }
      : { kind: 'inspect-args' })

  // 5. Verdict & severity heuristics.
  if (!isDestructive && LOW_RISK_CREATE_PREFIX.test(toolName)) {
    return {
      mode: 'rehearse',
      verdict: 'SELF_COMMITTABLE',
      severity: 'MEDIUM',
      strategy,
    }
  }

  const severity: BlastSeverity =
    isDestructive || /^(delete|remove|drop|truncate|purge|destroy|execute|exec|run)/i.test(toolName)
      ? 'HIGH'
      : HIGH_RISK_PREFIX.test(toolName)
        ? 'HIGH'
        : 'MEDIUM'

  return {
    mode: 'rehearse',
    verdict: policy.defaultMutatingVerdict ?? 'NEEDS_HUMAN_COUNTERSIGN',
    severity,
    strategy,
  }
}
