import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  ABSENT_FINGERPRINT,
  computeUnifiedDiff,
  detectDroppedSymbols,
  DryCommitError,
  DryCommitErrorCode,
  formatSha256Fingerprint,
  splitLines,
  type BlastRadius,
  type BlastSeverity,
  type FileDiffPreview,
  type PolicyVerdict,
  type PreStateEntry,
} from '@drycommit/core'
import { findEmbeddedSecrets, isSensitivePath } from './classifier.js'

export interface FsGuardOptions {
  readonly shrinkageThreshold?: number
  readonly minLinesForShrinkage?: number
  readonly secretTruncationThreshold?: number
}

export interface FsGuardArtifact {
  readonly kind: 'fs'
  readonly targetPath: string
  readonly displayTarget: string
  readonly preStateFingerprint: string
  readonly nextContent: string
  readonly existedBefore: boolean
}

export interface FsGuardRehearsalOutcome {
  readonly intercepted: true
  readonly policyVerdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly preStateFingerprints: readonly PreStateEntry[]
  readonly artifact: FsGuardArtifact
}

export interface FsGuardBypassOutcome {
  readonly intercepted: false
  readonly reason: string
}

export type FsGuardResult = FsGuardRehearsalOutcome | FsGuardBypassOutcome

/**
 * Rehearses file write/edit operations in memory to detect lazy LLM truncation,
 * dropped exported symbols, sensitive path edits, and embedded secrets.
 */
export class FsGuardDriver {
  private readonly shrinkageThreshold: number
  private readonly minLinesForShrinkage: number

  public constructor(options: FsGuardOptions = {}) {
    this.shrinkageThreshold = options.shrinkageThreshold ?? 0.35
    this.minLinesForShrinkage = options.minLinesForShrinkage ?? 30
  }

  public async rehearse(input: {
    toolName: string
    args: Record<string, unknown>
    workspaceRoot: string
  }): Promise<FsGuardResult> {
    const rawPath = this.extractFilePath(input.toolName, input.args)
    if (!rawPath) {
      return { intercepted: false, reason: 'No target file path provided.' }
    }

    const targetPath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(input.workspaceRoot, rawPath)
    const displayTarget = this.toDisplayPath(input.workspaceRoot, targetPath)

    let beforeText: string | null = null
    let preStateFingerprint: string = ABSENT_FINGERPRINT
    try {
      const buf = await fs.readFile(targetPath)
      beforeText = buf.toString('utf8')
      preStateFingerprint = formatSha256Fingerprint(buf)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { intercepted: false, reason: 'Existing file could not be read for rehearsal.' }
      }
    }

    const afterText = this.computeAfterText(input.toolName, input.args, beforeText)
    if (afterText === null) {
      return {
        intercepted: false,
        reason: 'Edit target string did not match current file content; delegating to native tool error.',
      }
    }

    const beforeLines = beforeText === null ? 0 : splitLines(beforeText).length
    const afterLines = splitLines(afterText).length
    const shrinkageRatio =
      beforeLines > 0 && afterLines < beforeLines
        ? (beforeLines - afterLines) / beforeLines
        : 0
    const shrinkagePercent = Math.round(shrinkageRatio * 1000) / 10

    const droppedExports =
      beforeText !== null ? detectDroppedSymbols(beforeText, afterText, targetPath) : []
    const sensitive = isSensitivePath(displayTarget) || isSensitivePath(targetPath)
    const addedSecrets = this.detectNewSecrets(beforeText, afterText)

    const triggersTruncation =
      beforeText !== null &&
      ((beforeLines >= this.minLinesForShrinkage && shrinkageRatio > this.shrinkageThreshold) ||
        (beforeLines >= 20 && shrinkageRatio > 0.2 && droppedExports.length > 0))

    if (!triggersTruncation && !sensitive && addedSecrets.length === 0) {
      return { intercepted: false, reason: 'File change did not match any FsGuard risk rule.' }
    }

    const diff = computeUnifiedDiff(displayTarget, beforeText, afterText)
    const warnings: string[] = []
    let severity: BlastSeverity = 'LOW'
    let policyVerdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'> = 'SELF_COMMITTABLE'

    if (triggersTruncation) {
      const signMsg = `File shrinks by ${shrinkagePercent}% (${beforeLines} -> ${afterLines} lines)`
      if (droppedExports.length > 0) {
        warnings.push(
          `CRITICAL: ${signMsg} and drops exported symbols: ${droppedExports.join(', ')}.`,
        )
        severity = 'CRITICAL'
        policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
      } else {
        warnings.push(`HIGH: ${signMsg}. Verify no existing code was unintentionally truncated.`)
        severity = shrinkageRatio > 0.5 ? 'HIGH' : 'MEDIUM'
        policyVerdict = shrinkageRatio > 0.5 ? 'NEEDS_HUMAN_COUNTERSIGN' : 'SELF_COMMITTABLE'
      }
    }

    if (sensitive) {
      warnings.push(`WARNING: Modifies sensitive configuration or manifest file '${displayTarget}'.`)
      if (severity === 'LOW') severity = 'MEDIUM'
      if (/(^|\/)\.env(\..+)?$|secret|credential|\.ssh|id_rsa|\.pem$|\.key$/i.test(displayTarget)) {
        severity = severity === 'CRITICAL' ? 'CRITICAL' : 'HIGH'
        policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
      }
    }

    if (addedSecrets.length > 0) {
      warnings.push(
        `CRITICAL: Detected potential hardcoded secret(s) in added content: ${addedSecrets.join(', ')}.`,
      )
      severity = 'CRITICAL'
      policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
    }

    const summary =
      beforeText === null
        ? `Creates sensitive file '${displayTarget}' (+${diff.linesAdded} lines).`
        : `Modifies '${displayTarget}' (+${diff.linesAdded}/-${diff.linesRemoved} lines` +
          (droppedExports.length > 0
            ? `, dropped ${droppedExports.length} export(s)`
            : '') +
          (shrinkagePercent > 0 ? `, -${shrinkagePercent}% size` : '') +
          ').'

    const blastRadius: BlastRadius = {
      severity,
      summary,
      metrics: {
        filesCreated: beforeText === null ? 1 : 0,
        filesModified: beforeText === null ? 0 : 1,
        filesDeleted: 0,
        trackedDirtyFilesTouched: 0,
        linesAdded: diff.linesAdded,
        linesRemoved: diff.linesRemoved,
        ...(droppedExports.length > 0 ? { droppedExports } : {}),
        ...(shrinkagePercent > 0 ? { shrinkagePercent } : {}),
      },
      warnings,
    }

    const diffs: FileDiffPreview[] = [
      {
        target: displayTarget,
        changeType: beforeText === null ? 'CREATE' : 'MODIFY',
        preStateFingerprint,
        preview: diff.preview,
      },
    ]

    return {
      intercepted: true,
      policyVerdict,
      blastRadius,
      diffs,
      preStateFingerprints: [{ target: displayTarget, fingerprint: preStateFingerprint }],
      artifact: {
        kind: 'fs',
        targetPath,
        displayTarget,
        preStateFingerprint,
        nextContent: afterText,
        existedBefore: beforeText !== null,
      },
    }
  }

  /**
   * Checks whether the target file on disk still matches the rehearsed pre-state fingerprint.
   */
  public async verifyPreState(artifact: FsGuardArtifact): Promise<void> {
    let currentFingerprint: string = ABSENT_FINGERPRINT
    try {
      const buf = await fs.readFile(artifact.targetPath)
      currentFingerprint = formatSha256Fingerprint(buf)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }

    if (currentFingerprint !== artifact.preStateFingerprint) {
      throw new DryCommitError(
        DryCommitErrorCode.STATE_DRIFT_CONFLICT,
        `Concurrent modification detected on '${artifact.displayTarget}'. Expected ${artifact.preStateFingerprint}, found ${currentFingerprint}. Re-read the file and rehearse again.`,
        {
          driftedTargets: [artifact.displayTarget],
          expected: artifact.preStateFingerprint,
          actual: currentFingerprint,
        },
      )
    }
  }

  /**
   * Re-verifies TOCTOU fingerprint and atomically writes the staged file content via temp + rename.
   */
  public async commit(artifact: FsGuardArtifact): Promise<string> {
    await this.verifyPreState(artifact)

    const dir = path.dirname(artifact.targetPath)
    await fs.mkdir(dir, { recursive: true })
    const tmpPath = path.join(dir, `.drycommit-tmp-${randomUUID()}`)
    try {
      let existingMode: number | undefined
      if (artifact.existedBefore) {
        try {
          const stat = await fs.stat(artifact.targetPath)
          existingMode = stat.mode
        } catch {
          // Ignore mode preservation if stat fails.
        }
      }
      await fs.writeFile(tmpPath, artifact.nextContent, 'utf8')
      if (existingMode !== undefined) {
        await fs.chmod(tmpPath, existingMode)
      }
      await fs.rename(tmpPath, artifact.targetPath)
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => {})
      throw error
    }

    return `${artifact.existedBefore ? 'Updated' : 'Created'} '${artifact.displayTarget}' atomically after fingerprint verification.`
  }

  private extractFilePath(toolName: string, args: Record<string, unknown>): string | null {
    if (toolName === 'str_replace_editor') {
      return typeof args.path === 'string' && args.path.trim() ? args.path : null
    }
    if (typeof args.file_path === 'string' && args.file_path.trim()) {
      return args.file_path
    }
    if (typeof args.path === 'string' && args.path.trim()) {
      return args.path
    }
    return null
  }

  private computeAfterText(
    toolName: string,
    args: Record<string, unknown>,
    beforeText: string | null,
  ): string | null {
    if (toolName === 'write' || toolName === 'fs_write') {
      return typeof args.content === 'string' ? args.content : null
    }

    if (toolName === 'edit') {
      if (beforeText === null) return null
      const oldStr = typeof args.old_string === 'string' ? args.old_string : null
      const newStr = typeof args.new_string === 'string' ? args.new_string : null
      if (oldStr === null || newStr === null || oldStr.length === 0) return null
      if (!beforeText.includes(oldStr)) return null
      if (args.replace_all === true) {
        return beforeText.split(oldStr).join(newStr)
      }
      const idx = beforeText.indexOf(oldStr)
      return beforeText.slice(0, idx) + newStr + beforeText.slice(idx + oldStr.length)
    }

    if (toolName === 'str_replace_editor') {
      const cmd = args.command
      if (cmd === 'create') {
        return typeof args.file_text === 'string' ? args.file_text : ''
      }
      if (cmd === 'str_replace') {
        if (beforeText === null) return null
        const oldStr = typeof args.old_str === 'string' ? args.old_str : null
        const newStr = typeof args.new_str === 'string' ? args.new_str : ''
        if (oldStr === null || !beforeText.includes(oldStr)) return null
        const idx = beforeText.indexOf(oldStr)
        return beforeText.slice(0, idx) + newStr + beforeText.slice(idx + oldStr.length)
      }
      if (cmd === 'insert') {
        if (beforeText === null) return null
        const insertLine = typeof args.insert_line === 'number' ? args.insert_line : 0
        const newStr = typeof args.new_str === 'string' ? args.new_str : ''
        const lines = beforeText.split('\n')
        const clamped = Math.max(0, Math.min(lines.length, insertLine))
        lines.splice(clamped, 0, ...newStr.split('\n'))
        return lines.join('\n')
      }
    }

    return null
  }

  private detectNewSecrets(beforeText: string | null, afterText: string): string[] {
    const afterHits = findEmbeddedSecrets(afterText)
    if (afterHits.length === 0 || beforeText === null) {
      return afterHits
    }
    const beforeSet = new Set(findEmbeddedSecrets(beforeText))
    return afterHits.filter((hit) => !beforeSet.has(hit))
  }

  private toDisplayPath(workspaceRoot: string, targetPath: string): string {
    const rel = path.relative(workspaceRoot, targetPath)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/')
    }
    return targetPath.replace(/\\/g, '/')
  }
}
