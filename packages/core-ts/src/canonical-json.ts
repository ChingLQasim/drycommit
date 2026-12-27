import { createHash } from 'node:crypto'
import type { PreStateEntry } from './protocol.js'

/**
 * Produces deterministic canonical JSON with lexicographically sorted object keys.
 * Undefined object properties are omitted to match JSON.stringify semantics.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 'null'
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalJson(item)))
    return `[${items.join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const pairs: string[] = []
    for (const key of keys) {
      const prop = record[key]
      if (prop === undefined) {
        continue
      }
      pairs.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`)
    }
    return `{${pairs.join(',')}}`
  }
  return 'null'
}

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function formatSha256Fingerprint(content: Buffer | string): string {
  return `sha256:${sha256Hex(content)}`
}

/**
 * Computes a deterministic Merkle root over (target, fingerprint) pairs sorted by target.
 */
export function computeFingerprintMerkleRoot(entries: readonly PreStateEntry[]): string {
  if (entries.length === 0) {
    return sha256Hex('EMPTY_PRE_STATE')
  }
  const sorted = [...entries].sort((a, b) =>
    a.target < b.target ? -1 : a.target > b.target ? 1 : 0,
  )
  let level = sorted.map((entry) =>
    sha256Hex(`leaf:${entry.target}\0${entry.fingerprint}`),
  )
  while (level.length > 1) {
    const nextLevel: string[] = []
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!
      const right = level[i + 1] ?? left
      nextLevel.push(sha256Hex(`node:${left}:${right}`))
    }
    level = nextLevel
  }
  return level[0]!
}
