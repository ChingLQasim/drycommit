import type { PolicyVerdict } from '@drycommit/core'

export type ClassificationRoute =
  | 'SAFE_BYPASS'
  | 'BASH_COW'
  | 'FS_GUARD'
  | 'CLI_DRY_RUN'
  | 'HARD_BLOCKED'

export interface ClassificationResult {
  readonly route: ClassificationRoute
  readonly reason: string
  /** True when the block is a destructive security redline that counts toward the circuit breaker. */
  readonly countsAsHardBlockStrike?: boolean
  readonly cliKind?: 'git-push' | 'npm-publish' | 'pnpm-publish' | 'kubectl' | 'docker' | 'terraform'
  readonly policyHint?: PolicyVerdict
}

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\..+)?$/i,
  /(^|\/)[^/]*secret[^/]*$/i,
  /(^|\/)[^/]*credential[^/]*$/i,
  /(^|\/)cordis[^/]*\.ya?ml$/i,
  /(^|\/)config(\.[^/]+)?\.(ya?ml|json|toml)$/i,
  /(^|\/)\.github\/workflows\/.+\.ya?ml$/i,
  /(^|\/)pom\.xml$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)id_rsa(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
]

export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
}

const SECRET_CONTENT_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: 'OpenAI/Anthropic-style API key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub Personal Access Token', regex: /\bghp_[A-Za-z0-9]{30,}\b/ },
  {
    name: 'Private Key Block',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PRIVATE )?KEY-----/,
  },
]

export function findEmbeddedSecrets(content: string): string[] {
  const hits: string[] = []
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    if (pattern.regex.test(content)) {
      hits.push(pattern.name)
    }
  }
  return hits
}

/**
 * Splits a shell command line into top-level segments separated by &&, ||, ;, |, &, or newlines,
 * respecting single and double quotes and backslash escapes.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    const next = command[i + 1]

    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }

    if (quote === '"') {
      current += ch
      if (ch === '\\' && next !== undefined) {
        current += next
        i += 1
      } else if (ch === '"') {
        quote = null
      }
      continue
    }

    if (ch === '\\' && next !== undefined) {
      current += ch + next
      i += 1
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }

    if (ch === '\n' || ch === ';') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }

    if (ch === '|' || ch === '&') {
      // Preserve redirects like 2>&1 and >&2.
      const prev = command[i - 1]
      if (ch === '&' && (prev === '>' || next === '>')) {
        current += ch
        continue
      }
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }

    current += ch
  }

  if (current.trim()) segments.push(current.trim())
  return segments
}

/**
 * Tokenizes a single shell segment respecting quotes and escapes.
 */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let hasToken = false

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    const next = segment[i + 1]

    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        current += next
        i += 1
      } else if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === '\\' && next !== undefined) {
      hasToken = true
      current += next
      i += 1
      continue
    }

    if (ch === "'" || ch === '"') {
      hasToken = true
      quote = ch
      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }

    hasToken = true
    current += ch
  }

  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

function unwrapCommandTokens(rawTokens: string[]): string[] {
  let idx = 0
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!
    // Skip leading env assignments (KEY=VAL).
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1
      continue
    }
    if (tok === 'sudo' || tok === 'env' || tok === 'command' || tok === 'nohup' || tok === 'exec') {
      idx += 1
      // Skip sudo/command short flags like -E, -u user.
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith('-')) {
        const flag = rawTokens[idx]!
        idx += 1
        if (tok === 'sudo' && (flag === '-u' || flag === '-g' || flag === '-C')) {
          idx += 1
        }
      }
      continue
    }
    break
  }
  return rawTokens.slice(idx)
}

function hasShellOutputRedirection(segment: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    const next = segment[i + 1]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) i += 1
      else if (ch === '"') quote = null
      continue
    }
    if (ch === '\\' && next !== undefined) {
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '>') {
      // Ignore redirections purely to /dev/null or fd duplication (2>&1, >&2).
      const rest = segment.slice(i + 1).replace(/^>+/, '').trimStart()
      if (rest.startsWith('&') || /^\/dev\/null(\s|$)/.test(rest)) {
        continue
      }
      return true
    }
  }
  return false
}

function isDangerousRmTarget(target: string): string | null {
  const normalized = target.replace(/\/+$/, '') || '/'
  if (normalized === '/' || normalized === '/*') {
    return `rm targets filesystem root '${target}'`
  }
  if (normalized === '~' || normalized === '$HOME' || normalized === '${HOME}') {
    return `rm targets home directory '${target}'`
  }
  if (normalized === '..' || normalized === '../..') {
    return `rm targets parent directory '${target}'`
  }
  if (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.endsWith('/.git') ||
    normalized.includes('/.git/')
  ) {
    return `rm targets git repository metadata '${target}'`
  }
  return null
}

const MUTATING_COMMANDS = new Set([
  'rm',
  'unlink',
  'rmdir',
  'mv',
  'cp',
  'install',
  'touch',
  'mkdir',
  'truncate',
  'dd',
  'chmod',
  'chown',
  'chgrp',
  'ln',
  'patch',
  'unzip',
  'tee',
  'rsync',
])

const INLINE_EXEC_INTERPRETERS = new Map<string, string[]>([
  ['sh', ['-c']],
  ['bash', ['-c', '-lc']],
  ['zsh', ['-c', '-lc']],
  ['node', ['-e', '--eval', '-p', '--print']],
  ['python', ['-c']],
  ['python3', ['-c']],
  ['ruby', ['-e']],
  ['perl', ['-e', '-E']],
])

function detectRedline(command: string, segments: string[]): ClassificationResult | null {
  // Fork bomb heuristic.
  if (/:\(\)\s*\{\s*:\|:&\s*\};:/.test(command)) {
    return {
      route: 'HARD_BLOCKED',
      reason: 'Detected fork bomb pattern.',
      countsAsHardBlockStrike: true,
    }
  }

  for (const segment of segments) {
    const tokens = unwrapCommandTokens(tokenizeSegment(segment))
    const bin = tokens[0]
    if (!bin) continue

    if (bin === 'rm') {
      const args = tokens.slice(1).filter((t) => !t.startsWith('-') || t === '--')
      const pastDash = tokens.indexOf('--')
      const targets =
        pastDash >= 0 ? tokens.slice(pastDash + 1) : args
      for (const target of targets) {
        const hit = isDangerousRmTarget(target)
        if (hit) {
          return {
            route: 'HARD_BLOCKED',
            reason: `Absolute safety redline violated: ${hit}.`,
            countsAsHardBlockStrike: true,
          }
        }
      }
    }

    if (bin === 'find') {
      const hasDelete = tokens.includes('-delete')
      const touchesGit = tokens.some(
        (t) => t === '.git' || t.startsWith('.git/') || t.includes('*.git*'),
      )
      if (hasDelete && touchesGit) {
        return {
          route: 'HARD_BLOCKED',
          reason: 'Absolute safety redline violated: find -delete targets .git metadata.',
          countsAsHardBlockStrike: true,
        }
      }
    }

    if (bin.startsWith('mkfs')) {
      return {
        route: 'HARD_BLOCKED',
        reason: `Absolute safety redline violated: filesystem format command '${bin}'.`,
        countsAsHardBlockStrike: true,
      }
    }

    if (bin === 'dd' && tokens.some((t) => /^of=\/dev\//.test(t))) {
      return {
        route: 'HARD_BLOCKED',
        reason: 'Absolute safety redline violated: dd writes directly to a raw device.',
        countsAsHardBlockStrike: true,
      }
    }

    if (bin === 'chmod' && tokens.includes('-R') && tokens.includes('777') && tokens.includes('/')) {
      return {
        route: 'HARD_BLOCKED',
        reason: 'Absolute safety redline violated: recursive chmod 777 on filesystem root.',
        countsAsHardBlockStrike: true,
      }
    }
  }

  return null
}

function detectCliSideEffect(
  tokens: string[],
): { cliKind: NonNullable<ClassificationResult['cliKind']>; reason: string } | null {
  const bin = tokens[0]
  const sub = tokens[1]
  if (!bin) return null

  if (bin === 'git' && sub === 'push') {
    const isDryRun = tokens.includes('--dry-run') || tokens.includes('-n')
    if (!isDryRun) {
      return { cliKind: 'git-push', reason: 'git push mutates a remote repository.' }
    }
  }

  if (bin === 'npm' && sub === 'publish') {
    if (!tokens.includes('--dry-run')) {
      return { cliKind: 'npm-publish', reason: 'npm publish releases a package to the registry.' }
    }
  }

  if (bin === 'pnpm' && sub === 'publish') {
    if (!tokens.includes('--dry-run')) {
      return { cliKind: 'pnpm-publish', reason: 'pnpm publish releases a package to the registry.' }
    }
  }

  if (
    bin === 'kubectl' &&
    sub !== undefined &&
    ['apply', 'delete', 'patch', 'scale', 'replace'].includes(sub)
  ) {
    const hasDryRun = tokens.some((t) => t.startsWith('--dry-run'))
    if (!hasDryRun) {
      return {
        cliKind: 'kubectl',
        reason: `kubectl ${sub} mutates cluster resources.`,
      }
    }
  }

  if (bin === 'docker') {
    if (
      sub === 'rm' ||
      sub === 'rmi' ||
      (sub === 'system' && tokens[2] === 'prune') ||
      (sub === 'volume' && tokens[2] === 'prune') ||
      (sub === 'container' && tokens[2] === 'prune')
    ) {
      return { cliKind: 'docker', reason: 'docker command deletes images, containers, or volumes.' }
    }
  }

  if (bin === 'terraform' && (sub === 'apply' || sub === 'destroy')) {
    return {
      cliKind: 'terraform',
      reason: `terraform ${sub} mutates cloud infrastructure.`,
    }
  }

  return null
}

function isSegmentLocalMutating(segment: string, tokens: string[]): boolean {
  if (hasShellOutputRedirection(segment)) {
    return true
  }

  const bin = tokens[0]
  if (!bin) return false

  if (MUTATING_COMMANDS.has(bin)) {
    return true
  }

  if (bin === 'sed' && tokens.some((t) => t === '-i' || t.startsWith('-i') || t === '--in-place' || t.startsWith('--in-place='))) {
    return true
  }

  if (bin === 'perl' && tokens.some((t) => t === '-i' || /^-p?i/.test(t))) {
    return true
  }

  if (bin === 'awk' && tokens.some((t) => t === 'inplace' || t.includes('inplace'))) {
    return true
  }

  if (bin === 'find' && (tokens.includes('-delete') || tokens.includes('-exec') || tokens.includes('-execdir'))) {
    return true
  }

  if (bin === 'xargs') {
    const afterFlags = tokens.slice(1).find((t) => !t.startsWith('-'))
    if (!afterFlags || MUTATING_COMMANDS.has(afterFlags) || afterFlags === 'sh' || afterFlags === 'bash') {
      return true
    }
  }

  if (bin === 'git') {
    const sub = tokens[1]
    if (
      sub === 'reset' ||
      sub === 'clean' ||
      sub === 'restore' ||
      sub === 'apply' ||
      sub === 'rm' ||
      sub === 'mv' ||
      (sub === 'checkout' && (tokens.includes('--') || tokens.includes('.')))
    ) {
      return true
    }
  }

  if (bin === 'tar' && tokens.some((t) => t === '-x' || t === '--extract' || /^-[a-zA-Z]*x/.test(t))) {
    return true
  }

  const inlineFlags = INLINE_EXEC_INTERPRETERS.get(bin)
  if (inlineFlags && tokens.slice(1).some((t) => inlineFlags.includes(t))) {
    return true
  }

  return false
}

/**
 * Classifies a tool invocation into a DryCommit routing decision.
 */
export function classifyToolCall(
  toolName: string,
  args: unknown,
): ClassificationResult {
  if (toolName === 'commit_staged_plan') {
    return { route: 'SAFE_BYPASS', reason: 'Commit meta-tool bypasses rehearsal.' }
  }

  if (toolName === 'write' || toolName === 'fs_write') {
    return { route: 'FS_GUARD', reason: 'File write inspected by FsGuardDriver.' }
  }

  if (toolName === 'edit') {
    return { route: 'FS_GUARD', reason: 'File edit inspected by FsGuardDriver.' }
  }

  if (toolName === 'str_replace_editor') {
    const rec = isPlainObject(args) ? args : undefined
    if (rec?.command === 'view') {
      return { route: 'SAFE_BYPASS', reason: 'Read-only str_replace_editor view.' }
    }
    return { route: 'FS_GUARD', reason: 'str_replace_editor mutation inspected by FsGuardDriver.' }
  }

  if (toolName === 'bash' || toolName === 'shell_execute' || toolName === 'pwsh') {
    const rec = isPlainObject(args) ? args : undefined
    const command = typeof rec?.command === 'string' ? rec.command : ''
    if (!command.trim()) {
      return { route: 'SAFE_BYPASS', reason: 'Empty shell command.' }
    }

    const segments = splitShellSegments(command)
    const redline = detectRedline(command, segments)
    if (redline) {
      return redline
    }

    let cliHit: { cliKind: NonNullable<ClassificationResult['cliKind']>; reason: string } | null = null
    let localMutating = false

    for (const segment of segments) {
      const tokens = unwrapCommandTokens(tokenizeSegment(segment))
      if (tokens.length === 0) continue

      const candidateCli = detectCliSideEffect(tokens)
      if (candidateCli) {
        cliHit = candidateCli
        continue
      }

      if (isSegmentLocalMutating(segment, tokens)) {
        localMutating = true
      }
    }

    if (cliHit && localMutating) {
      return {
        route: 'HARD_BLOCKED',
        reason: `Mixed local mutation and external side-effect command ('${cliHit.cliKind}') detected in one shell call. Split local file mutations and remote CLI commands into separate calls so each can be rehearsed safely.`,
        countsAsHardBlockStrike: false,
      }
    }

    if (cliHit) {
      return {
        route: 'CLI_DRY_RUN',
        cliKind: cliHit.cliKind,
        reason: cliHit.reason,
      }
    }

    if (localMutating) {
      return {
        route: 'BASH_COW',
        reason: 'Shell command may mutate local workspace files.',
      }
    }

    return {
      route: 'SAFE_BYPASS',
      reason: 'Command classified as read-only.',
    }
  }

  return {
    route: 'SAFE_BYPASS',
    reason: `Tool '${toolName}' is not intercepted by DryCommit.`,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
