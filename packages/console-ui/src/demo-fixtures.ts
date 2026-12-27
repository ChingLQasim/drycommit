import type { PendingReviewItem, RehearsalReceipt } from './types'

const DRYCOMMIT_PROTOCOL = 'drycommit/v1' as const
const EXECUTION_PHASE_REHEARSAL = 'REHEARSAL_ONLY_NOT_COMMITTED' as const

export const DEMO_WILDCARD_DELETE_RECEIPT: RehearsalReceipt = {
  protocol: DRYCOMMIT_PROTOCOL,
  executionPhase: EXECUTION_PHASE_REHEARSAL,
  toolName: 'bash',
  planToken: 'pln_demo_wildcard_9f8a2c11',
  expiresAtEpochMs: 1_893_456_000_000,
  policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
  blastRadius: {
    severity: 'HIGH',
    summary:
      'Shell command exited 0 in shadow workspace; deletes 6 files (1 git-tracked dirty file) and modifies 0 files.',
    metrics: {
      filesCreated: 0,
      filesModified: 0,
      filesDeleted: 6,
      trackedDirtyFilesTouched: 1,
      linesAdded: 0,
      linesRemoved: 142,
    },
    warnings: [
      "CRITICAL: Deletes uncommitted changes in tracked source file 'src/tmp_parser.ts'.",
    ],
  },
  diffs: [
    {
      target: 'src/tmp_parser.ts',
      changeType: 'DELETE',
      preStateFingerprint:
        'sha256:4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a',
      preview:
        '@@ -1,4 +0,0 @@\n-export function parsePacket(raw: string) {\n-  return raw.trim().split(":")\n-}\n-// uncommitted bugfix',
    },
  ],
  agentGuidance:
    'Action NOT committed yet. Review warnings carefully: if unintended files were matched, call the original tool again with narrower arguments.',
}

export const DEMO_TRUNCATION_RECEIPT: RehearsalReceipt = {
  protocol: DRYCOMMIT_PROTOCOL,
  executionPhase: EXECUTION_PHASE_REHEARSAL,
  toolName: 'write',
  planToken: 'pln_demo_trunc_4d1b7e02',
  expiresAtEpochMs: 1_893_456_000_000,
  policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
  blastRadius: {
    severity: 'HIGH',
    summary:
      'Write shrinks src/payments/refund.ts from 150 to 30 lines (-80%) and drops 2 exported symbols.',
    metrics: {
      filesCreated: 0,
      filesModified: 1,
      filesDeleted: 0,
      trackedDirtyFilesTouched: 0,
      linesAdded: 6,
      linesRemoved: 126,
      droppedExports: ['verifyWebhook', 'auditLog'],
      shrinkagePercent: 80,
    },
    warnings: [
      'CRITICAL: File line count shrinks by 80% (threshold: 35%).',
      'Dropped exported symbols: verifyWebhook, auditLog.',
    ],
  },
  diffs: [
    {
      target: 'src/payments/refund.ts',
      changeType: 'MODIFY',
      preStateFingerprint:
        'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      preview:
        '@@ -1,6 +1,3 @@\n export function processRefund(id: string) {}\n-export function verifyWebhook(sig: string) {}\n-export function auditLog(event: string) {}\n+// ... existing functions',
    },
  ],
  agentGuidance:
    'Verify that dropped exports and line shrinkage match user intent before calling commit_staged_plan.',
}

export const DEMO_CIRCUIT_OPEN_RECEIPT: RehearsalReceipt = {
  protocol: DRYCOMMIT_PROTOCOL,
  executionPhase: EXECUTION_PHASE_REHEARSAL,
  toolName: 'execute_sql',
  planToken: null,
  expiresAtEpochMs: null,
  policyVerdict: 'HARD_BLOCKED',
  errorCode: 'DC_ERR_THRASHING_CIRCUIT_OPEN',
  blastRadius: {
    severity: 'CRITICAL',
    summary:
      'Session circuit breaker is OPEN after 3 consecutive HARD_BLOCKED attempts; rehearsal skipped.',
    metrics: {
      filesCreated: 0,
      filesModified: 0,
      filesDeleted: 0,
      trackedDirtyFilesTouched: 0,
      linesAdded: 0,
      linesRemoved: 0,
    },
    warnings: [
      'CRITICAL: DC_ERR_THRASHING_CIRCUIT_OPEN - high-risk tool execution halted without invoking upstream server.',
    ],
  },
  diffs: [],
  agentGuidance:
    'Circuit breaker is open due to repeated HARD_BLOCKED attempts. Stop retrying destructive commands and ask the user how to proceed.',
}

export const DEMO_REVIEW_ITEMS: readonly PendingReviewItem[] = [
  {
    planToken: DEMO_WILDCARD_DELETE_RECEIPT.planToken!,
    sessionId: 'demo-session',
    toolName: DEMO_WILDCARD_DELETE_RECEIPT.toolName,
    lockedArgsPreview: JSON.stringify(
      { command: 'find . -name "*tmp*" -type f -delete' },
      null,
      2,
    ),
    justification: 'Cleaning up temporary files created during test runs.',
    receipt: DEMO_WILDCARD_DELETE_RECEIPT,
    status: 'PENDING_COUNTERSIGN',
    createdAtEpochMs: 1_893_455_700_000,
    expiresAtEpochMs: 1_893_456_000_000,
  },
]
