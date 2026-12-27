export interface UnifiedDiffResult {
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly preview: string
}

export interface UnifiedDiffOptions {
  readonly contextLines?: number
  readonly maxPreviewLines?: number
  readonly maxLcsCells?: number
}

const DEFAULT_CONTEXT_LINES = 3
const DEFAULT_MAX_PREVIEW_LINES = 80
const DEFAULT_MAX_LCS_CELLS = 250_000

/**
 * Splits text into lines while handling empty strings cleanly.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) {
    return []
  }
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/**
 * Heuristic check for binary payloads by scanning the first 8 KiB for NUL bytes.
 */
export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192)
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) {
      return true
    }
  }
  return false
}

interface DiffOp {
  type: ' ' | '+' | '-'
  line: string
}

function buildLcsOps(before: string[], after: string[]): DiffOp[] {
  const m = before.length
  const n = after.length
  const width = n + 1
  const dp = new Int32Array((m + 1) * width)

  for (let i = m - 1; i >= 0; i -= 1) {
    const bLine = before[i]!
    const rowOffset = i * width
    const nextRowOffset = (i + 1) * width
    for (let j = n - 1; j >= 0; j -= 1) {
      if (bLine === after[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1
      } else {
        const down = dp[nextRowOffset + j]!
        const right = dp[rowOffset + j + 1]!
        dp[rowOffset + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      ops.push({ type: ' ', line: before[i]! })
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({ type: '-', line: before[i]! })
      i += 1
    } else {
      ops.push({ type: '+', line: after[j]! })
      j += 1
    }
  }
  while (i < m) {
    ops.push({ type: '-', line: before[i]! })
    i += 1
  }
  while (j < n) {
    ops.push({ type: '+', line: after[j]! })
    j += 1
  }
  return ops
}

/**
 * Computes line additions, removals, and a compact unified diff preview.
 * Falls back to a summary header on very large files to keep rehearsal latency bounded.
 */
export function computeUnifiedDiff(
  _target: string,
  beforeText: string | null,
  afterText: string | null,
  options: UnifiedDiffOptions = {},
): UnifiedDiffResult {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES
  const maxPreviewLines = options.maxPreviewLines ?? DEFAULT_MAX_PREVIEW_LINES
  const maxLcsCells = options.maxLcsCells ?? DEFAULT_MAX_LCS_CELLS

  const beforeLines = beforeText === null ? [] : splitLines(beforeText)
  const afterLines = afterText === null ? [] : splitLines(afterText)

  if (beforeText === null && afterText !== null) {
    const shown = afterLines.slice(0, maxPreviewLines).map((l) => `+${l}`)
    if (afterLines.length > maxPreviewLines) {
      shown.push(`... (${afterLines.length - maxPreviewLines} more lines)`)
    }
    return {
      linesAdded: afterLines.length,
      linesRemoved: 0,
      preview: `@@ -0,0 +1,${afterLines.length} @@\n${shown.join('\n')}`,
    }
  }

  if (beforeText !== null && afterText === null) {
    return {
      linesAdded: 0,
      linesRemoved: beforeLines.length,
      preview: `@@ -1,${beforeLines.length} +0,0 @@ (${beforeLines.length} lines deleted)`,
    }
  }

  // Trim identical prefix and suffix before running DP to keep typical edits fast.
  let prefix = 0
  const minLen = Math.min(beforeLines.length, afterLines.length)
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix)
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix)

  if (midBefore.length === 0 && midAfter.length === 0) {
    return { linesAdded: 0, linesRemoved: 0, preview: '(no textual changes)' }
  }

  if (midBefore.length * midAfter.length > maxLcsCells) {
    const linesRemoved = midBefore.length
    const linesAdded = midAfter.length
    return {
      linesAdded,
      linesRemoved,
      preview: `@@ -${prefix + 1},${midBefore.length} +${prefix + 1},${midAfter.length} @@ (large diff: +${linesAdded} / -${linesRemoved} lines)`,
    }
  }

  const midOps = buildLcsOps(midBefore, midAfter)
  let linesAdded = 0
  let linesRemoved = 0
  for (const op of midOps) {
    if (op.type === '+') linesAdded += 1
    else if (op.type === '-') linesRemoved += 1
  }

  const leadCtxStart = Math.max(0, prefix - contextLines)
  const leadCtx = beforeLines
    .slice(leadCtxStart, prefix)
    .map((line) => ` ${line}`)
  const trailCtxEnd = Math.min(
    beforeLines.length,
    beforeLines.length - suffix + contextLines,
  )
  const trailCtx = beforeLines
    .slice(beforeLines.length - suffix, trailCtxEnd)
    .map((line) => ` ${line}`)

  const body: string[] = [
    `@@ -${leadCtxStart + 1},${leadCtx.length + midBefore.length + trailCtx.length} +${leadCtxStart + 1},${leadCtx.length + midAfter.length + trailCtx.length} @@`,
    ...leadCtx,
    ...midOps.map((op) => `${op.type}${op.line}`),
    ...trailCtx,
  ]

  if (body.length > maxPreviewLines) {
    const truncated = body.slice(0, maxPreviewLines)
    truncated.push(`... (${body.length - maxPreviewLines} more diff lines)`)
    return { linesAdded, linesRemoved, preview: truncated.join('\n') }
  }

  return { linesAdded, linesRemoved, preview: body.join('\n') }
}
