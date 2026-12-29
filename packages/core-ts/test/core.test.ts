import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  canonicalJson,
  computeFingerprintMerkleRoot,
  computeUnifiedDiff,
  detectDroppedSymbols,
  DryCommitError,
  DryCommitErrorCode,
  PlanVault,
  ThrashingCircuitBreaker,
} from '../src/index.js'

describe('canonicalJson & Merkle root', () => {
  it('produces identical output regardless of object key order', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: true, c: null }] })).toBe(
      canonicalJson({ a: [2, { c: null, d: true }], b: 1 }),
    )
  })

  it('matches Kotlin golden canonicalJson, Merkle root, HMAC, and boundary double vector', () => {
    const sessionId = 'sess-parity-1'
    const toolName = 'jdbc_execute'
    const lockedArgs = {
      z: [1, true, null, { b: 'hi', a: 2.5 }],
      a: 'text\n"quoted"',
    }
    const entries = [
      { target: 'orders:2', fingerprint: 'sha256:bbbb' },
      { target: 'orders:1', fingerprint: 'sha256:aaaa' },
      { target: 'orders:3', fingerprint: 'sha256:cccc' },
    ]
    const expiresAt = 1798344300000
    const secret = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')

    const expectedCanon = '{"a":"text\\n\\"quoted\\"","z":[1,true,null,{"a":2.5,"b":"hi"}]}'
    const expectedMerkle = '71b3002b97838cd1a16ba183ac4c222705f4f24dcaa0ef42894f2e272834381b'
    const expectedSig = '544c2301c48238c13b8a547fc812df5d9de9561888921a7dbd04d28a4e29000a'

    expect(canonicalJson(lockedArgs)).toBe(expectedCanon)
    expect(computeFingerprintMerkleRoot(entries)).toBe(expectedMerkle)

    const payload = [sessionId, toolName, expectedCanon, expectedMerkle, String(expiresAt)].join('|')
    const actualSig = createHmac('sha256', secret).update(payload).digest('hex')
    expect(actualSig).toBe(expectedSig)

    // Boundary numbers matching Kotlin CanonicalJson.formatJsNumber.
    expect(canonicalJson({
      bigSci: 1e21,
      bigPlain: 1e20,
      maxSubnormal: 2.2250738585072009e-308,
      maxValue: Number.MAX_VALUE,
      minNormal: 2.2250738585072014e-308,
      minSubnormal: Number.MIN_VALUE,
      negMinSubnormal: -Number.MIN_VALUE,
      smallPlain: 1e-4,
      smallSix: 1e-6,
      smallSci: 1e-7,
      negZero: -0.0,
      pow63: 9223372036854775808.0,
    })).toBe(
      '{"bigPlain":100000000000000000000,"bigSci":1e+21,"maxSubnormal":2.225073858507201e-308,"maxValue":1.7976931348623157e+308,"minNormal":2.2250738585072014e-308,"minSubnormal":5e-324,"negMinSubnormal":-5e-324,"negZero":0,"pow63":9223372036854776000,"smallPlain":0.0001,"smallSci":1e-7,"smallSix":0.000001}',
    )
  })

  it('produces order-independent Merkle roots across pre-state entries', () => {
    const rootA = computeFingerprintMerkleRoot([
      { target: 'b.ts', fingerprint: 'sha256:222' },
      { target: 'a.ts', fingerprint: 'sha256:111' },
    ])
    const rootB = computeFingerprintMerkleRoot([
      { target: 'a.ts', fingerprint: 'sha256:111' },
      { target: 'b.ts', fingerprint: 'sha256:222' },
    ])
    expect(rootA).toBe(rootB)
  })
})

describe('PlanVault', () => {
  const baseInput = {
    sessionId: 'sess-1',
    toolName: 'bash',
    lockedArgs: { command: 'rm logs/a.log' },
    preStateFingerprints: [{ target: 'logs/a.log', fingerprint: 'sha256:abc' }],
    policyVerdict: 'SELF_COMMITTABLE' as const,
    blastRadius: {
      severity: 'LOW' as const,
      summary: 'Deletes 1 temp log.',
      metrics: {
        filesCreated: 0,
        filesModified: 0,
        filesDeleted: 1,
        trackedDirtyFilesTouched: 0,
        linesAdded: 0,
        linesRemoved: 1,
      },
      warnings: [],
    },
    diffs: [],
    artifact: { tag: 'test' },
  }

  it('rejects cross-session and forged tokens', () => {
    const vault = new PlanVault({ cleanupIntervalMs: 0 })
    const rec = vault.seal(baseInput)

    expect(() => vault.peek('pln_forged_token', 'sess-1')).toThrowError(DryCommitError)
    try {
      vault.peek(rec.planToken, 'sess-2')
      expect.fail('Expected cross-session peek to throw')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED)
    }
    vault.dispose()
  })

  it('enforces TTL expiration and triggers onExpire cleanup', () => {
    let currentTime = 1_000_000
    const onExpire = vi.fn()
    const vault = new PlanVault({
      cleanupIntervalMs: 0,
      defaultTtlMs: 5000,
      now: () => currentTime,
      onExpire,
    })

    const rec = vault.seal(baseInput)
    currentTime += 5001

    try {
      vault.peek(rec.planToken, 'sess-1')
      expect.fail('Expected expired token to throw')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED)
    }
    expect(onExpire).toHaveBeenCalledTimes(1)
    vault.dispose()
  })

  it('prevents replay and concurrent double-spend', () => {
    const vault = new PlanVault({ cleanupIntervalMs: 0 })
    const rec = vault.seal(baseInput)

    vault.beginCommit(rec.planToken, 'sess-1')
    try {
      vault.beginCommit(rec.planToken, 'sess-1')
      expect.fail('Expected concurrent commit to throw')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.TOKEN_ALREADY_CONSUMED)
    }

    vault.completeCommit(rec.planToken)
    try {
      vault.peek(rec.planToken, 'sess-1')
      expect.fail('Expected consumed token to throw')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.TOKEN_ALREADY_CONSUMED)
    }
    vault.dispose()
  })

  it('detects tampered lockedArgs via HMAC verification', () => {
    const vault = new PlanVault({ cleanupIntervalMs: 0 })
    const rec = vault.seal(baseInput)
    ;(rec.lockedArgs as { command: string }).command = 'rm -rf /'

    try {
      vault.peek(rec.planToken, 'sess-1')
      expect.fail('Expected tampered record to fail HMAC verification')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.TOKEN_NOT_FOUND_OR_EXPIRED)
    }
    vault.dispose()
  })

  it('protects COMMITTING records from quota eviction and pruneExpired and skips onExpire for CONSUMED', () => {
    let now = 1_000_000
    const expiredTokens: string[] = []
    const vault = new PlanVault({
      cleanupIntervalMs: 0,
      defaultTtlMs: 1000,
      maxActivePerSession: 2,
      now: () => now,
      onExpire: (record) => expiredTokens.push(record.planToken),
    })

    const committing = vault.seal(baseInput)
    vault.beginCommit(committing.planToken, 'sess-1')

    const second = vault.seal(baseInput)
    // Exceeding quota must evict `second`, NOT `committing`.
    const third = vault.seal(baseInput)
    expect(expiredTokens).toEqual([second.planToken])

    // pruneExpired must skip COMMITTING record and evict only expired STAGED `third`.
    now += 2000
    expect(vault.pruneExpired()).toBe(1)
    expect(expiredTokens).toEqual([second.planToken, third.planToken])

    // Marking committing as CONSUMED and pruning must NOT invoke onExpire.
    vault.completeCommit(committing.planToken)
    expect(vault.pruneExpired()).toBe(1)
    expect(expiredTokens).toEqual([second.planToken, third.planToken])
    vault.dispose()
  })
})

describe('ThrashingCircuitBreaker', () => {
  it('opens on maxRehearsalAttempts consecutive HARD_BLOCKED strikes', () => {
    const cb = new ThrashingCircuitBreaker({ maxRehearsalAttempts: 3 })
    expect(cb.recordHardBlocked('s1', 'rm -rf .git').open).toBe(false)
    expect(cb.recordHardBlocked('s1', 'rm -rf .git').open).toBe(false)
    expect(cb.recordHardBlocked('s1', 'rm -rf .git').open).toBe(true)

    try {
      cb.assertClosed('s1')
      expect.fail('Expected circuit open error')
    } catch (err) {
      expect((err as DryCommitError).code).toBe(DryCommitErrorCode.THRASHING_CIRCUIT_OPEN)
    }

    cb.resetSession('s1')
    expect(cb.isOpen('s1')).toBe(false)
  })
})

describe('computeUnifiedDiff & detectDroppedSymbols', () => {
  it('computes accurate line deltas and ignores commented-out placeholders', () => {
    const before = [
      'export function processRefund(id: string) {',
      '  return id',
      '}',
      'export const verifyWebhook = async () => {',
      '  return true',
      '}',
      'export function auditLog(msg: string) {',
      '  console.log(msg)',
      '}',
    ].join('\n')

    const after = [
      'export function processRefund(id: string) {',
      '  return id',
      '}',
      '// export const verifyWebhook = async () => { ... }',
      '/* export function auditLog() {} */',
    ].join('\n')

    expect(detectDroppedSymbols(before, after, 'src/payment.ts')).toEqual([
      'verifyWebhook',
      'auditLog',
    ])

    const diff = computeUnifiedDiff('src/payment.ts', before, after)
    expect(diff.linesRemoved).toBeGreaterThan(0)
    expect(diff.preview).toContain('@@')
  })
})
