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

export function matchToolPattern(pattern: string, toolName: string): boolean {
  if (pattern.startsWith('re:')) {
    const regex = new RegExp(pattern.slice(3))
    return regex.test(toolName)
  }
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return pattern === toolName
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
  return new RegExp(source).test(toolName)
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
): string | null {
  const strings: Array<{ path: string; text: string }> = []
  collectStringValues(args, '', strings)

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
  policy: McpGatewayPolicyConfig
}): ClassifiedMcpCall {
  const { toolName, args, tool, upstreamTools, policy } = input

  // 1. Explicit rules take highest precedence.
  for (const rule of policy.rules ?? []) {
    if (!matchToolPattern(rule.match, toolName)) {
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
    const blockReason = checkHardBlockPatterns(args, rule.hardBlockPatterns)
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
