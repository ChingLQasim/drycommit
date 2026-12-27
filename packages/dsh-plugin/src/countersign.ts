import type { SealedPlanRecord } from '@drycommit/core'

export const APPROVE_OPTION_LABEL = 'Approve & Commit'
export const REJECT_OPTION_LABEL = 'Reject'

export interface UserQuestionsLike {
  ask(request: {
    questions: Array<{
      id: string
      question: string
      detail?: string
      header?: string
      options?: Array<{ label: string; description?: string }>
      multiSelect?: boolean
      intent?: {
        kind: 'plan-review'
        approve: string
        callId?: string
      }
    }>
    agent?: unknown
    signal?: AbortSignal
  }): Promise<{
    answers: Array<{
      id: string
      selected: string[]
      custom?: string
    }>
  }>
}

export interface ApprovalServiceLike {
  request(input: {
    agent?: unknown
    toolName: string
    callId: string
    reason?: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    signal: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

export interface CountersignOutcome {
  readonly approved: boolean
  readonly feedback?: string
}

/**
 * Formats a concise human-readable Markdown blast-radius summary for countersign UIs.
 */
export function formatBlastRadiusMarkdown(
  record: SealedPlanRecord<unknown>,
  justification: string,
): string {
  const { blastRadius, diffs, toolName, planToken } = record
  const m = blastRadius.metrics
  const lines: string[] = [
    `### DryCommit Countersign Request`,
    '',
    `- **Tool**: \`${toolName}\``,
    `- **Plan Token**: \`${planToken}\``,
    `- **Severity**: \`${blastRadius.severity}\``,
    `- **Summary**: ${blastRadius.summary}`,
    `- **Metrics**: +${m.filesCreated} created, ~${m.filesModified} modified, -${m.filesDeleted} deleted, ${m.trackedDirtyFilesTouched} dirty tracked file(s), +${m.linesAdded}/-${m.linesRemoved} lines`,
  ]

  if (m.droppedExports && m.droppedExports.length > 0) {
    lines.push(`- **Dropped Exports**: \`${m.droppedExports.join('`, `')}\``)
  }

  lines.push('', `**Agent Justification**: ${justification}`)

  if (blastRadius.warnings.length > 0) {
    lines.push('', '#### Warnings')
    for (const warning of blastRadius.warnings) {
      lines.push(`- ${warning}`)
    }
  }

  if (diffs.length > 0) {
    lines.push('', '#### Diff Previews')
    for (const diff of diffs.slice(0, 8)) {
      lines.push(
        '',
        `**${diff.changeType}** \`${diff.target}\``,
        '```diff',
        diff.preview.slice(0, 1200),
        '```',
      )
    }
    if (diffs.length > 8) {
      lines.push('', `*(${diffs.length - 8} additional diff(s) omitted)*`)
    }
  }

  return lines.join('\n')
}

export function formatApprovalReason(
  record: SealedPlanRecord<unknown>,
  justification: string,
): { en: string; reason: string } {
  const { blastRadius, toolName } = record
  const warnings =
    blastRadius.warnings.length > 0
      ? `\nWarnings:\n${blastRadius.warnings.map((w) => `- ${w}`).join('\n')}`
      : ''
  const text =
    `DryCommit [${blastRadius.severity}] ${toolName}: ${blastRadius.summary}\n` +
    `Justification: ${justification}${warnings}`
  return { en: text, reason: text }
}

/**
 * Requests human countersign via `userQuestions` (preferred: supports Markdown detail and
 * free-text rejection feedback regardless of approval policy='never').
 */
export async function requestCountersignViaUserQuestions(input: {
  userQuestions: UserQuestionsLike
  record: SealedPlanRecord<unknown>
  justification: string
  agent?: unknown
  callId: string
  signal: AbortSignal
}): Promise<CountersignOutcome> {
  const detail = formatBlastRadiusMarkdown(input.record, input.justification)
  const response = await input.userQuestions.ask({
    questions: [
      {
        id: 'drycommit-countersign',
        header: 'DryCommit Review',
        question: `Approve committing staged '${input.record.toolName}' plan (${input.record.blastRadius.severity})?`,
        detail,
        options: [
          {
            label: APPROVE_OPTION_LABEL,
            description: 'Verify pre-state fingerprints and commit the staged plan.',
          },
          {
            label: REJECT_OPTION_LABEL,
            description: 'Cancel this staged plan without modifying the workspace.',
          },
        ],
        multiSelect: false,
        intent: {
          kind: 'plan-review',
          approve: APPROVE_OPTION_LABEL,
          callId: input.callId,
        },
      },
    ],
    agent: input.agent,
    signal: input.signal,
  })

  const answer = response.answers.find((a) => a.id === 'drycommit-countersign') ?? response.answers[0]
  if (!answer) {
    return { approved: false, feedback: 'No decision received from reviewer.' }
  }

  if (answer.selected.includes(APPROVE_OPTION_LABEL) && !answer.custom?.trim()) {
    return { approved: true }
  }

  if (answer.selected.includes(APPROVE_OPTION_LABEL) && answer.custom?.trim()) {
    return { approved: true, feedback: answer.custom.trim() }
  }

  return {
    approved: false,
    feedback: answer.custom?.trim() || answer.selected.join(', ') || 'Rejected by reviewer.',
  }
}
