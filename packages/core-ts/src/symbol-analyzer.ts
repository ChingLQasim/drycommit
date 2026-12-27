import { extname } from 'node:path'

/**
 * Strips line and block comments while preserving string literals roughly enough
 * to prevent commented-out placeholders from masking dropped declarations.
 */
function stripComments(source: string, isPython: boolean): string {
  if (isPython) {
    return source
      .split(/\r?\n/)
      .map((line) => {
        const hashIdx = findUnquotedChar(line, '#')
        return hashIdx >= 0 ? line.slice(0, hashIdx) : line
      })
      .join('\n')
  }

  let result = ''
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]!
    const next = source[i + 1]
    // Preserve quoted strings and template literals.
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      result += ch
      i += 1
      while (i < len) {
        const cur = source[i]!
        result += cur
        if (cur === '\\' && i + 1 < len) {
          result += source[i + 1]!
          i += 2
          continue
        }
        i += 1
        if (cur === quote) break
      }
      continue
    }
    // Strip // line comments.
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        i += 1
      }
      continue
    }
    // Strip /* ... */ block comments while keeping newlines for line-anchored regexes.
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') result += '\n'
        i += 1
      }
      i += 2
      continue
    }
    result += ch
    i += 1
  }
  return result
}

function findUnquotedChar(line: string, target: string): number {
  let quote: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\') {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === target) {
      return i
    }
  }
  return -1
}

const TS_JS_PATTERNS: readonly RegExp[] = [
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:=|<)/gm,
  /^\s*export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
]

const PYTHON_PATTERNS: readonly RegExp[] = [
  /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm,
  /^class\s+([A-Za-z_]\w*)\s*[:(]/gm,
]

const JVM_PATTERNS: readonly RegExp[] = [
  /^\s*(?:public|protected)\s+(?:static\s+|final\s+|abstract\s+|sealed\s+|data\s+|open\s+)*(?:class|interface|enum|record|fun)\s+([A-Za-z_]\w*)/gm,
]

const GO_PATTERNS: readonly RegExp[] = [
  /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*\(/gm,
  /^type\s+([A-Z]\w*)\s+/gm,
]

/**
 * Extracts exported / top-level symbol declarations from source code.
 */
export function extractTopLevelSymbols(
  source: string,
  filePath?: string,
): string[] {
  const ext = filePath ? extname(filePath).toLowerCase() : ''
  const isPython = ext === '.py'
  const clean = stripComments(source, isPython)
  const symbolPositions = new Map<string, number>()

  let patterns: readonly RegExp[]
  if (isPython) {
    patterns = PYTHON_PATTERNS
  } else if (ext === '.java' || ext === '.kt' || ext === '.kts') {
    patterns = JVM_PATTERNS
  } else if (ext === '.go') {
    patterns = GO_PATTERNS
  } else if (
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.mts' ||
    ext === '.cts' ||
    ext === '.js' ||
    ext === '.jsx' ||
    ext === '.mjs' ||
    ext === '.cjs' ||
    ext === ''
  ) {
    patterns = TS_JS_PATTERNS
  } else {
    patterns = [...TS_JS_PATTERNS, ...JVM_PATTERNS, ...PYTHON_PATTERNS]
  }

  for (const pattern of patterns) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(clean)) !== null) {
      const name = match[1]
      if (name) {
        const existing = symbolPositions.get(name)
        if (existing === undefined || match.index < existing) {
          symbolPositions.set(name, match.index)
        }
      }
    }
  }

  // Track unnamed default exports in JS/TS as well.
  if (
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.mts' ||
    ext === '.cts' ||
    ext === '.js' ||
    ext === '.jsx' ||
    ext === '.mjs' ||
    ext === '.cjs' ||
    ext === ''
  ) {
    const defaultMatch = /^\s*export\s+default\b(?!\s+(?:async\s+)?(?:function|class)\s+[A-Za-z_$])/m.exec(clean)
    if (defaultMatch && !symbolPositions.has('default')) {
      symbolPositions.set('default', defaultMatch.index)
    }
  }

  return [...symbolPositions.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([name]) => name)
}

/**
 * Returns symbols declared in `beforeSource` that are missing from `afterSource`,
 * preserving their original discovery order.
 */
export function detectDroppedSymbols(
  beforeSource: string,
  afterSource: string,
  filePath?: string,
): string[] {
  const before = extractTopLevelSymbols(beforeSource, filePath)
  const afterSet = new Set(extractTopLevelSymbols(afterSource, filePath))
  return before.filter((symbol) => !afterSet.has(symbol))
}
