import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { promisify } from 'node:util'
import {
  ABSENT_FINGERPRINT,
  DryCommitError,
  DryCommitErrorCode,
  formatSha256Fingerprint,
  type BlastRadius,
  type BlastSeverity,
  type FileDiffPreview,
  type PolicyVerdict,
  type PreStateEntry,
} from '@drycommit/core'
import { isSensitivePath } from './classifier.js'
import { getGitHeadCommit } from './git-inspector.js'

const execFileAsync = promisify(execFile)

export type CliKind =
  | 'git-push'
  | 'npm-publish'
  | 'pnpm-publish'
  | 'kubectl'
  | 'docker'
  | 'terraform'

export interface CliDryRunArtifact {
  readonly kind: 'cli-dry-run'
  readonly cliKind: CliKind
  readonly command: string
  readonly workdir: string
  readonly preStateKind: 'git-head' | 'package-json' | 'none'
  readonly preStateFingerprint: string
}

export interface CliDryRunRehearsalResult {
  readonly policyVerdict: Exclude<PolicyVerdict, 'HARD_BLOCKED'>
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly preStateFingerprints: readonly PreStateEntry[]
  readonly artifact: CliDryRunArtifact
}

export interface CliDryRunDriverOptions {
  readonly probeTimeoutMs?: number
  readonly commitTimeoutMs?: number
}

/**
 * Intercepts external side-effect CLI commands (git push, npm/pnpm publish, kubectl, docker, terraform)
 * and executes read-only dry-run probes before sealing the original command for commit.
 */
export class CliDryRunDriver {
  private readonly probeTimeoutMs: number
  private readonly commitTimeoutMs: number

  public constructor(options: CliDryRunDriverOptions = {}) {
    this.probeTimeoutMs = options.probeTimeoutMs ?? 8000
    this.commitTimeoutMs = options.commitTimeoutMs ?? 30_000
  }

  public async rehearse(input: {
    cliKind: CliKind
    command: string
    workspaceRoot: string
    workdir?: string
  }): Promise<CliDryRunRehearsalResult> {
    const workdir = input.workdir
      ? path.resolve(input.workspaceRoot, input.workdir)
      : input.workspaceRoot

    if (input.cliKind === 'npm-publish' || input.cliKind === 'pnpm-publish') {
      return this.rehearsePublish(input.cliKind, input.command, workdir)
    }

    if (input.cliKind === 'git-push') {
      return this.rehearseGitPush(input.command, workdir)
    }

    if (input.cliKind === 'kubectl') {
      return this.rehearseKubectl(input.command, workdir)
    }

    if (input.cliKind === 'terraform') {
      return this.rehearseTerraform(input.command, workdir)
    }

    return this.rehearseDocker(input.command, workdir)
  }

  public async verifyPreState(artifact: CliDryRunArtifact): Promise<void> {
    if (artifact.preStateKind === 'none') {
      return
    }
    const currentFp = await this.readPreStateFingerprint(
      artifact.preStateKind,
      artifact.workdir,
    )
    if (currentFp !== artifact.preStateFingerprint) {
      throw new DryCommitError(
        DryCommitErrorCode.STATE_DRIFT_CONFLICT,
        `Pre-state changed for '${artifact.cliKind}' (${artifact.preStateKind}). Expected ${artifact.preStateFingerprint}, found ${currentFp}. Rehearse again before committing.`,
        {
          cliKind: artifact.cliKind,
          expected: artifact.preStateFingerprint,
          actual: currentFp,
        },
      )
    }
  }

  public async commit(artifact: CliDryRunArtifact): Promise<string> {
    await this.verifyPreState(artifact)

    const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', artifact.command], {
      cwd: artifact.workdir,
      timeout: this.commitTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    })

    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n')
    return combined || `Executed sealed '${artifact.cliKind}' command successfully.`
  }

  private async rehearsePublish(
    cliKind: 'npm-publish' | 'pnpm-publish',
    command: string,
    workdir: string,
  ): Promise<CliDryRunRehearsalResult> {
    const preStateFingerprint = await this.readPreStateFingerprint('package-json', workdir)
    const warnings: string[] = []
    let preview = ''
    let severity: BlastSeverity = 'HIGH'
    let fileCount = 0

    try {
      const { stdout, stderr } = await execFileAsync(
        'npm',
        ['pack', '--dry-run', '--json'],
        { cwd: workdir, timeout: this.probeTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
      )
      const parsed = JSON.parse(stdout) as Array<{
        name?: string
        version?: string
        size?: number
        entryCount?: number
        files?: Array<{ path: string; size?: number }>
      }>
      const pkg = parsed[0]
      const files = pkg?.files ?? []
      fileCount = pkg?.entryCount ?? files.length
      const sensitiveHits = files
        .map((f) => f.path)
        .filter((p) => isSensitivePath(p) && p !== 'package.json')
      if (sensitiveHits.length > 0) {
        severity = 'CRITICAL'
        warnings.push(
          `CRITICAL: Published tarball includes sensitive file(s): ${sensitiveHits.join(', ')}.`,
        )
      }
      const listed = files.slice(0, 30).map((f) => `  - ${f.path}`).join('\n')
      preview =
        `Package: ${pkg?.name ?? 'unknown'}@${pkg?.version ?? 'unknown'}\n` +
        `Files (${fileCount}):\n${listed}` +
        (files.length > 30 ? `\n  ... (${files.length - 30} more)` : '') +
        (stderr.trim() ? `\nstderr: ${stderr.trim().slice(0, 200)}` : '')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      warnings.push(`WARNING: npm pack --dry-run probe failed: ${msg.slice(0, 240)}`)
      preview = `Probe unavailable: ${msg.slice(0, 240)}`
    }

    return {
      policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
      blastRadius: {
        severity,
        summary: `External publish via '${cliKind}' rehearsed (${fileCount} file(s) in package preview).`,
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings,
      },
      diffs: [
        {
          target: `${cliKind}:package.json`,
          changeType: 'EXTERNAL',
          preStateFingerprint,
          preview,
        },
      ],
      preStateFingerprints: [
        { target: 'package.json', fingerprint: preStateFingerprint },
      ],
      artifact: {
        kind: 'cli-dry-run',
        cliKind,
        command,
        workdir,
        preStateKind: 'package-json',
        preStateFingerprint,
      },
    }
  }

  private async rehearseGitPush(
    command: string,
    workdir: string,
  ): Promise<CliDryRunRehearsalResult> {
    const preStateFingerprint = await this.readPreStateFingerprint('git-head', workdir)
    const isForce = /\s(--force|-f|--force-with-lease|--delete)\b/.test(` ${command}`)
    const warnings: string[] = []
    if (isForce) {
      warnings.push('CRITICAL: git push includes force/delete flags that can overwrite remote history.')
    }

    const dryRunCmd = `${command} --dry-run --porcelain`
    let preview = ''
    try {
      const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', dryRunCmd], {
        cwd: workdir,
        timeout: this.probeTimeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      })
      preview = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n') || '(no changes)'
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      warnings.push(`WARNING: git push --dry-run probe did not complete cleanly: ${msg.slice(0, 240)}`)
      preview = `Probe output: ${msg.slice(0, 240)}`
    }

    return {
      policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
      blastRadius: {
        severity: isForce ? 'CRITICAL' : 'HIGH',
        summary: isForce
          ? 'Force/delete git push rehearsed; requires explicit human countersign.'
          : 'Remote git push rehearsed with --dry-run --porcelain.',
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings,
      },
      diffs: [
        {
          target: 'git:remote',
          changeType: 'EXTERNAL',
          preStateFingerprint,
          preview,
        },
      ],
      preStateFingerprints: [{ target: 'git:HEAD', fingerprint: preStateFingerprint }],
      artifact: {
        kind: 'cli-dry-run',
        cliKind: 'git-push',
        command,
        workdir,
        preStateKind: 'git-head',
        preStateFingerprint,
      },
    }
  }

  private async rehearseKubectl(
    command: string,
    workdir: string,
  ): Promise<CliDryRunRehearsalResult> {
    const warnings: string[] = []
    let preview = ''
    try {
      const probeCmd = `${command} --dry-run=server -o yaml`
      const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', probeCmd], {
        cwd: workdir,
        timeout: this.probeTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      })
      preview = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 4000)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      warnings.push(`WARNING: kubectl --dry-run=server probe failed: ${msg.slice(0, 240)}`)
      preview = msg.slice(0, 400)
    }

    return {
      policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
      blastRadius: {
        severity: 'HIGH',
        summary: 'Kubernetes mutation command rehearsed with --dry-run=server.',
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings,
      },
      diffs: [
        {
          target: 'k8s:cluster',
          changeType: 'EXTERNAL',
          preStateFingerprint: 'unpinned',
          preview,
        },
      ],
      preStateFingerprints: [],
      artifact: {
        kind: 'cli-dry-run',
        cliKind: 'kubectl',
        command,
        workdir,
        preStateKind: 'none',
        preStateFingerprint: 'unpinned',
      },
    }
  }

  private async rehearseTerraform(
    command: string,
    workdir: string,
  ): Promise<CliDryRunRehearsalResult> {
    const warnings: string[] = []
    let preview = ''
    try {
      const { stdout, stderr } = await execFileAsync(
        'terraform',
        ['plan', '-no-color'],
        { cwd: workdir, timeout: this.probeTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
      )
      preview = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 4000)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      warnings.push(`WARNING: terraform plan probe failed: ${msg.slice(0, 240)}`)
      preview = msg.slice(0, 400)
    }

    return {
      policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
      blastRadius: {
        severity: command.includes('destroy') ? 'CRITICAL' : 'HIGH',
        summary: 'Terraform mutation command rehearsed via terraform plan.',
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings,
      },
      diffs: [
        {
          target: 'terraform:state',
          changeType: 'EXTERNAL',
          preStateFingerprint: 'unpinned',
          preview,
        },
      ],
      preStateFingerprints: [],
      artifact: {
        kind: 'cli-dry-run',
        cliKind: 'terraform',
        command,
        workdir,
        preStateKind: 'none',
        preStateFingerprint: 'unpinned',
      },
    }
  }

  private async rehearseDocker(
    command: string,
    workdir: string,
  ): Promise<CliDryRunRehearsalResult> {
    return {
      policyVerdict: 'NEEDS_HUMAN_COUNTERSIGN',
      blastRadius: {
        severity: command.includes('prune') ? 'HIGH' : 'MEDIUM',
        summary: `Destructive docker command staged without execution: '${command}'.`,
        metrics: {
          filesCreated: 0,
          filesModified: 0,
          filesDeleted: 0,
          trackedDirtyFilesTouched: 0,
          linesAdded: 0,
          linesRemoved: 0,
        },
        warnings: [
          'WARNING: Docker resource removal is irreversible once committed.',
        ],
      },
      diffs: [
        {
          target: 'docker:daemon',
          changeType: 'EXTERNAL',
          preStateFingerprint: 'unpinned',
          preview: command,
        },
      ],
      preStateFingerprints: [],
      artifact: {
        kind: 'cli-dry-run',
        cliKind: 'docker',
        command,
        workdir,
        preStateKind: 'none',
        preStateFingerprint: 'unpinned',
      },
    }
  }

  private async readPreStateFingerprint(
    kind: 'git-head' | 'package-json',
    workdir: string,
  ): Promise<string> {
    if (kind === 'git-head') {
      const head = await getGitHeadCommit(workdir)
      return head ? `git:${head}` : ABSENT_FINGERPRINT
    }
    try {
      const buf = await fs.readFile(path.join(workdir, 'package.json'))
      return formatSha256Fingerprint(buf)
    } catch {
      return ABSENT_FINGERPRINT
    }
  }
}
