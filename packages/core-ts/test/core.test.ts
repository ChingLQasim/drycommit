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
