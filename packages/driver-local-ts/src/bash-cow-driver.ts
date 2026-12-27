import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import {
  ABSENT_FINGERPRINT,
  computeUnifiedDiff,
  DryCommitError,
  DryCommitErrorCode,
  formatSha256Fingerprint,
  isBinaryBuffer,
  type BlastRadius,
  type BlastSeverity,
  type FileDiffPreview,
  type PolicyVerdict,
  type PreStateEntry,
} from '@drycommit/core'
import { isSensitivePath } from './classifier.js'
import { inspectGitWorkspace } from './git-inspector.js'

const execFileAsync = promisify(execFile)

const HEAVY_READONLY_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  'target',
  'build',
  '.gradle',
  '.venv',
  'venv',
])

const GIT_READONLY_SUBDIRS = new Set(['objects', 'hooks', 'lfs'])

export interface BashCowDriverOptions {
  readonly commandTimeoutMs?: number
  readonly maxAutoDeleteFiles?: number
  readonly maxSnapshotFiles?: number
}

export interface OverlayMutation {
  readonly type: 'CREATE' | 'MODIFY' | 'DELETE'
  readonly relPath: string
  readonly preStateFingerprint: string
  readonly stagedBlobPath?: string
  readonly mode?: number
  readonly preview: string
  readonly linesAdded: number
  readonly linesRemoved: number
}

export interface BashCowArtifact {
  readonly kind: 'bash-cow'
  readonly workspaceRoot: string
  readonly stagedBlobsDir: string
  readonly command: string
  readonly mutations: readonly OverlayMutation[]
  readonly removedDirs: readonly string[]
  readonly preStateFingerprints: readonly PreStateEntry[]
}

export interface BashCowRehearsalResult {
  readonly policyVerdict: PolicyVerdict
  readonly blastRadius: BlastRadius
  readonly diffs: readonly FileDiffPreview[]
  readonly preStateFingerprints: readonly PreStateEntry[]
  readonly artifact: BashCowArtifact | null
}

interface SnapshotEntry {
  readonly kind: 'file' | 'symlink'
  readonly size: number
  readonly mtimeMs: number
  readonly mode: number
  readonly sha256?: string
  readonly linkTarget?: string
}

interface SandboxCapabilities {
  readonly platform: NodeJS.Platform
  readonly canApfsClone: boolean
  readonly canMacSandboxExec: boolean
  readonly canLinuxUnshare: boolean
}

let cachedCapabilities: Promise<SandboxCapabilities> | null = null

async function probeCapabilities(): Promise<SandboxCapabilities> {
  if (cachedCapabilities) {
    return cachedCapabilities
  }

  cachedCapabilities = (async () => {
    const platform = process.platform
    let canApfsClone = false
    let canMacSandboxExec = false
    let canLinuxUnshare = false

    if (platform === 'darwin') {
      let probeDir: string | null = null
      try {
        probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-probe-'))
        const src = path.join(probeDir, 'a')
        const dst = path.join(probeDir, 'b')
        await fs.writeFile(src, 'probe')
        await execFileAsync('cp', ['-c', src, dst], { timeout: 2000 })
        canApfsClone = true
      } catch {
        canApfsClone = false
      } finally {
        if (probeDir) {
          await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {})
        }
      }

      try {
        await execFileAsync(
          '/usr/bin/sandbox-exec',
          ['-p', '(version 1)(allow default)', '/usr/bin/true'],
          { timeout: 2000 },
        )
        canMacSandboxExec = true
      } catch {
        canMacSandboxExec = false
      }
    } else if (platform === 'linux') {
      try {
        await execFileAsync('unshare', ['-Urn', 'true'], { timeout: 2000 })
        canLinuxUnshare = true
      } catch {
        canLinuxUnshare = false
      }
    }

    return { platform, canApfsClone, canMacSandboxExec, canLinuxUnshare }
  })()

  return cachedCapabilities
}

function escapeSeatbeltString(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildSeatbeltProfile(realTempRoot: string): string {
  const escaped = escapeSeatbeltString(realTempRoot)
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "${escaped}")`,
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    ')',
  ].join('\n')
}

function toPosixRel(root: string, absPath: string): string {
  return path.relative(root, absPath).replace(/\\/g, '/')
}

/**
 * Executes potentially destructive shell commands inside an isolated shadow workspace,
 * harvests deterministic file mutations as an OverlayChangeset, and applies those exact
 * artifacts on commit after verifying TOCTOU pre-state SHA-256 fingerprints.
 */
export class BashCowDriver {
  private readonly commandTimeoutMs: number
  private readonly maxAutoDeleteFiles: number
  private readonly activeArtifactDirs = new Set<string>()

  public constructor(options: BashCowDriverOptions = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 5000
    this.maxAutoDeleteFiles = options.maxAutoDeleteFiles ?? 20
  }

  public async rehearse(input: {
    command: string
    workspaceRoot: string
    workdir?: string
    signal?: AbortSignal
  }): Promise<BashCowRehearsalResult> {
    const caps = await probeCapabilities()
    const realWorkspaceRoot = await fs.realpath(input.workspaceRoot)
    const relWorkdir = input.workdir
      ? path.relative(
          realWorkspaceRoot,
          path.resolve(realWorkspaceRoot, input.workdir),
        )
      : ''

    if (relWorkdir.startsWith('..') || path.isAbsolute(relWorkdir)) {
      return {
        policyVerdict: 'HARD_BLOCKED',
        blastRadius: {
          severity: 'CRITICAL',
          summary: `Command working directory '${input.workdir}' escapes workspace root.`,
          metrics: {
            filesCreated: 0,
            filesModified: 0,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
          warnings: [
            `CRITICAL: Requested workdir '${input.workdir}' is outside workspace root '${realWorkspaceRoot}'.`,
          ],
        },
        diffs: [],
        preStateFingerprints: [],
        artifact: null,
      }
    }

    const rawTempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-cow-'))
    const tempRoot = await fs.realpath(rawTempRoot)
    const shadowDir = path.join(tempRoot, 'work')
    const stagedBlobsDir = path.join(tempRoot, 'staged')
    await fs.mkdir(shadowDir, { recursive: true })
    await fs.mkdir(stagedBlobsDir, { recursive: true })

    let keepStagedDir = false

    try {
      const symlinkedHeavyDirs = new Set<string>()
      const preSnapshot = new Map<string, SnapshotEntry>()
      const preDirs = new Set<string>()

      await this.buildShadowWorkspace(
        realWorkspaceRoot,
        shadowDir,
        caps,
        symlinkedHeavyDirs,
        preSnapshot,
        preDirs,
      )

      const gitStatus = await inspectGitWorkspace(realWorkspaceRoot)
      const shadowWorkdir = relWorkdir ? path.join(shadowDir, relWorkdir) : shadowDir

      const execOutcome = await this.runInSandbox({
        command: input.command,
        shadowWorkdir,
        tempRoot,
        caps,
        signal: input.signal,
      })

      // Harvest post-command state inside shadowDir.
      const postSnapshot = new Map<string, SnapshotEntry>()
      const postDirs = new Set<string>()
      let safetyEscapeReason: string | null = null

      await this.walkShadowAfter(
        shadowDir,
        shadowDir,
        symlinkedHeavyDirs,
        preSnapshot,
        postSnapshot,
        postDirs,
        (reason) => {
          safetyEscapeReason = reason
        },
      )

      if (safetyEscapeReason) {
        return {
          policyVerdict: 'HARD_BLOCKED',
          blastRadius: {
            severity: 'CRITICAL',
            summary: `Shadow rehearsal aborted due to boundary violation: ${safetyEscapeReason}`,
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: [`CRITICAL: ${safetyEscapeReason}`],
          },
          diffs: [],
          preStateFingerprints: [],
          artifact: null,
        }
      }

      // Compute deterministic mutations between preSnapshot and postSnapshot.
      const mutations: OverlayMutation[] = []
      const diffs: FileDiffPreview[] = []
      const preStateFingerprints: PreStateEntry[] = []
      const warnings: string[] = []
      let filesCreated = 0
      let filesModified = 0
      let filesDeleted = 0
      let trackedDirtyFilesTouched = 0
      let trackedCleanFilesDeleted = 0
      let sensitiveFilesTouched = 0
      let linesAdded = 0
      let linesRemoved = 0
      let gitMetadataTouched = false

      // Deleted or modified files.
      for (const [relPath, pre] of preSnapshot.entries()) {
        if (relPath === '.git' || relPath.startsWith('.git/')) {
          const post = postSnapshot.get(relPath)
          if (!post || post.kind !== pre.kind || post.sha256 !== pre.sha256) {
            gitMetadataTouched = true
          }
          continue
        }
        const post = postSnapshot.get(relPath)
        if (!post) {
          filesDeleted += 1
          const originalAbs = path.join(realWorkspaceRoot, relPath)
          let origBuf: Buffer | null = null
          let fp = pre.sha256 ? `sha256:${pre.sha256}` : ABSENT_FINGERPRINT
          try {
            origBuf = await fs.readFile(originalAbs)
            fp = formatSha256Fingerprint(origBuf)
          } catch {
            // Keep pre-snapshot fingerprint.
          }

          let preview = '@@ -0,0 +0,0 @@ (deleted)'
          if (origBuf && !isBinaryBuffer(origBuf)) {
            const diff = computeUnifiedDiff(relPath, origBuf.toString('utf8'), null)
            linesRemoved += diff.linesRemoved
            preview = diff.preview
          }

          if (gitStatus.trackedDirtyPaths.has(relPath)) {
            trackedDirtyFilesTouched += 1
            warnings.push(
              `CRITICAL: Deletes uncommitted changes in tracked source file '${relPath}'.`,
            )
            preview += ' (working tree had uncommitted modifications)'
          } else if (gitStatus.trackedPaths.has(relPath)) {
            trackedCleanFilesDeleted += 1
            warnings.push(`WARNING: Deletes git-tracked file '${relPath}'.`)
          }

          if (isSensitivePath(relPath)) {
            sensitiveFilesTouched += 1
            warnings.push(`WARNING: Deletes sensitive file '${relPath}'.`)
          }

          mutations.push({
            type: 'DELETE',
            relPath,
            preStateFingerprint: fp,
            preview,
            linesAdded: 0,
            linesRemoved: origBuf && !isBinaryBuffer(origBuf) ? origBuf.toString('utf8').split('\n').length : 0,
          })
          diffs.push({ target: relPath, changeType: 'DELETE', preStateFingerprint: fp, preview })
          preStateFingerprints.push({ target: relPath, fingerprint: fp })
          continue
        }

        if (post.kind === 'file' && pre.kind === 'file') {
          const shadowAbs = path.join(shadowDir, relPath)
          const postBuf = await fs.readFile(shadowAbs)
          const postHash = formatSha256Fingerprint(postBuf).slice('sha256:'.length)
          if (postHash !== pre.sha256 || post.mode !== pre.mode) {
            filesModified += 1
            const originalAbs = path.join(realWorkspaceRoot, relPath)
            const origBuf = await fs.readFile(originalAbs)
            const fp = formatSha256Fingerprint(origBuf)
            const stagedBlobPath = path.join(stagedBlobsDir, `${randomUUID()}.blob`)
            await fs.writeFile(stagedBlobPath, postBuf)

            let preview = '(binary file modified)'
            let added = 0
            let removed = 0
            if (!isBinaryBuffer(origBuf) && !isBinaryBuffer(postBuf)) {
              const diff = computeUnifiedDiff(
                relPath,
                origBuf.toString('utf8'),
                postBuf.toString('utf8'),
              )
              added = diff.linesAdded
              removed = diff.linesRemoved
              linesAdded += added
              linesRemoved += removed
              preview = diff.preview
            }

            if (gitStatus.trackedDirtyPaths.has(relPath)) {
              trackedDirtyFilesTouched += 1
              warnings.push(
                `CRITICAL: Overwrites uncommitted changes in tracked source file '${relPath}'.`,
              )
            }
            if (isSensitivePath(relPath)) {
              sensitiveFilesTouched += 1
              warnings.push(`WARNING: Modifies sensitive file '${relPath}'.`)
            }

            mutations.push({
              type: 'MODIFY',
              relPath,
              preStateFingerprint: fp,
              stagedBlobPath,
              mode: post.mode,
              preview,
              linesAdded: added,
              linesRemoved: removed,
            })
            diffs.push({ target: relPath, changeType: 'MODIFY', preStateFingerprint: fp, preview })
            preStateFingerprints.push({ target: relPath, fingerprint: fp })
          }
        }
      }

      // Created files.
      for (const [relPath, post] of postSnapshot.entries()) {
        if (relPath === '.git' || relPath.startsWith('.git/')) {
          if (!preSnapshot.has(relPath)) {
            gitMetadataTouched = true
          }
          continue
        }
        if (preSnapshot.has(relPath) || post.kind !== 'file') {
          continue
        }
        filesCreated += 1
        const shadowAbs = path.join(shadowDir, relPath)
        const postBuf = await fs.readFile(shadowAbs)
        const stagedBlobPath = path.join(stagedBlobsDir, `${randomUUID()}.blob`)
        await fs.writeFile(stagedBlobPath, postBuf)

        let preview = '(binary file created)'
        let added = 0
        if (!isBinaryBuffer(postBuf)) {
          const diff = computeUnifiedDiff(relPath, null, postBuf.toString('utf8'))
          added = diff.linesAdded
          linesAdded += added
          preview = diff.preview
        }

        if (isSensitivePath(relPath)) {
          sensitiveFilesTouched += 1
          warnings.push(`WARNING: Creates sensitive file '${relPath}'.`)
        }

        mutations.push({
          type: 'CREATE',
          relPath,
          preStateFingerprint: ABSENT_FINGERPRINT,
          stagedBlobPath,
          mode: post.mode,
          preview,
          linesAdded: added,
          linesRemoved: 0,
        })
        diffs.push({
          target: relPath,
          changeType: 'CREATE',
          preStateFingerprint: ABSENT_FINGERPRINT,
          preview,
        })
        preStateFingerprints.push({ target: relPath, fingerprint: ABSENT_FINGERPRINT })
      }

      // Removed empty directories (deepest first for clean pruning).
      const removedDirs = [...preDirs]
        .filter((d) => !d.startsWith('.git') && !postDirs.has(d))
        .sort((a, b) => b.length - a.length)

      if (execOutcome.timedOut) {
        warnings.push(`WARNING: Shadow rehearsal timed out after ${this.commandTimeoutMs}ms.`)
      } else if (execOutcome.exitCode !== 0 && execOutcome.exitCode !== null) {
        warnings.push(
          `WARNING: Shell command exited with status ${execOutcome.exitCode} in shadow workspace.` +
            (execOutcome.stderr.trim() ? ` stderr: ${execOutcome.stderr.trim().slice(0, 240)}` : ''),
        )
      }

      let policyVerdict: PolicyVerdict = 'SELF_COMMITTABLE'
      let severity: BlastSeverity = 'LOW'

      if (gitMetadataTouched) {
        policyVerdict = 'HARD_BLOCKED'
        severity = 'CRITICAL'
        warnings.push('CRITICAL: Command mutates .git metadata directly.')
      } else if (execOutcome.timedOut) {
        policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
        severity = 'HIGH'
      } else if (
        trackedDirtyFilesTouched > 0 ||
        trackedCleanFilesDeleted > 0 ||
        sensitiveFilesTouched > 0 ||
        filesDeleted > this.maxAutoDeleteFiles ||
        (execOutcome.exitCode !== 0 && mutations.length > 0)
      ) {
        policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
        severity =
          trackedDirtyFilesTouched > 0
            ? 'HIGH'
            : sensitiveFilesTouched > 0 || filesDeleted > this.maxAutoDeleteFiles
              ? 'HIGH'
              : 'MEDIUM'
      } else if (filesDeleted > 0 || filesModified > 0) {
        severity = 'MEDIUM'
      }

      const statusText = execOutcome.timedOut
        ? `timed out after ${this.commandTimeoutMs}ms`
        : `exited ${execOutcome.exitCode ?? 'null'}`

      const summaryParts: string[] = []
      if (filesCreated > 0) summaryParts.push(`creates ${filesCreated} file(s)`)
      if (filesModified > 0) summaryParts.push(`modifies ${filesModified} file(s)`)
      if (filesDeleted > 0) {
        summaryParts.push(
          `deletes ${filesDeleted} file(s)` +
            (trackedDirtyFilesTouched > 0
              ? ` (${trackedDirtyFilesTouched} git-tracked dirty file(s)!)`
              : ''),
        )
      }
      if (summaryParts.length === 0) {
        summaryParts.push('no file changes detected')
      }

      const blastRadius: BlastRadius = {
        severity,
        summary: `Shell command ${statusText} in shadow workspace; ${summaryParts.join(', ')}.`,
        metrics: {
          filesCreated,
          filesModified,
          filesDeleted,
          trackedDirtyFilesTouched,
          linesAdded,
          linesRemoved,
        },
        warnings,
      }

      if (policyVerdict === 'HARD_BLOCKED') {
        return {
          policyVerdict,
          blastRadius,
          diffs,
          preStateFingerprints: [],
          artifact: null,
        }
      }

      keepStagedDir = true
      this.activeArtifactDirs.add(tempRoot)

      return {
        policyVerdict,
        blastRadius,
        diffs,
        preStateFingerprints,
        artifact: {
          kind: 'bash-cow',
          workspaceRoot: realWorkspaceRoot,
          stagedBlobsDir,
          command: input.command,
          mutations,
          removedDirs,
          preStateFingerprints,
        },
      }
    } finally {
      await fs.rm(shadowDir, { recursive: true, force: true }).catch(() => {})
      if (!keepStagedDir) {
        await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  /**
   * Verifies that every target file in the workspace still matches its pre-state fingerprint.
   */
  public async verifyPreState(artifact: BashCowArtifact): Promise<void> {
    const drifted: string[] = []
    for (const mutation of artifact.mutations) {
      const targetAbs = this.resolveSafeTarget(artifact.workspaceRoot, mutation.relPath)
      let currentFp: string = ABSENT_FINGERPRINT
      try {
        const buf = await fs.readFile(targetAbs)
        currentFp = formatSha256Fingerprint(buf)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
      if (currentFp !== mutation.preStateFingerprint) {
        drifted.push(mutation.relPath)
      }
    }

    if (drifted.length > 0) {
      throw new DryCommitError(
        DryCommitErrorCode.STATE_DRIFT_CONFLICT,
        `Concurrent workspace changes detected in: ${drifted.join(', ')}. Re-run the command to rehearse against the latest state.`,
        { driftedTargets: drifted },
      )
    }
  }

  /**
   * Applies the deterministic OverlayChangeset captured during rehearsal without re-running the shell command.
   */
  public async commit(artifact: BashCowArtifact): Promise<string> {
    await this.verifyPreState(artifact)

    let created = 0
    let modified = 0
    let deleted = 0

    for (const mutation of artifact.mutations) {
      const targetAbs = this.resolveSafeTarget(artifact.workspaceRoot, mutation.relPath)
      if (mutation.type === 'DELETE') {
        try {
          await fs.unlink(targetAbs)
          deleted += 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
          }
        }
        continue
      }

      if (!mutation.stagedBlobPath) {
        throw new Error(`Missing staged blob for mutation '${mutation.relPath}'.`)
      }

      const dir = path.dirname(targetAbs)
      await fs.mkdir(dir, { recursive: true })
      const tmpPath = path.join(dir, `.drycommit-tmp-${randomUUID()}`)
      try {
        const content = await fs.readFile(mutation.stagedBlobPath)
        await fs.writeFile(tmpPath, content)
        if (mutation.mode !== undefined) {
          await fs.chmod(tmpPath, mutation.mode)
        }
        await fs.rename(tmpPath, targetAbs)
      } catch (error) {
        await fs.rm(tmpPath, { force: true }).catch(() => {})
        throw error
      }

      if (mutation.type === 'CREATE') created += 1
      else modified += 1
    }

    // Best-effort removal of directories that became empty in the rehearsal.
    for (const relDir of artifact.removedDirs) {
      const absDir = this.resolveSafeTarget(artifact.workspaceRoot, relDir)
      await fs.rmdir(absDir).catch(() => {})
    }

    await this.cleanupArtifact(artifact)
    return `Applied staged overlay diff deterministically: created ${created}, modified ${modified}, deleted ${deleted} file(s).`
  }

  public async cleanupArtifact(artifact: BashCowArtifact): Promise<void> {
    const tempRoot = path.dirname(artifact.stagedBlobsDir)
    this.activeArtifactDirs.delete(tempRoot)
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  }

  public dispose(): void {
    for (const dir of [...this.activeArtifactDirs]) {
      this.activeArtifactDirs.delete(dir)
      void fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private resolveSafeTarget(workspaceRoot: string, relPath: string): string {
    const resolved = path.resolve(workspaceRoot, relPath)
    const relative = path.relative(workspaceRoot, resolved)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new DryCommitError(
        DryCommitErrorCode.STATE_DRIFT_CONFLICT,
        `Target path '${relPath}' escapes workspace root.`,
        { target: relPath },
      )
    }
    return resolved
  }

  private async buildShadowWorkspace(
    srcRoot: string,
    dstRoot: string,
    caps: SandboxCapabilities,
    symlinkedHeavyDirs: Set<string>,
    preSnapshot: Map<string, SnapshotEntry>,
    preDirs: Set<string>,
  ): Promise<void> {
    const copyDirRecursive = async (
      srcDir: string,
      dstDir: string,
      insideGit: boolean,
    ): Promise<void> => {
      const entries = await fs.readdir(srcDir, { withFileTypes: true })
      for (const entry of entries) {
        const srcAbs = path.join(srcDir, entry.name)
        const dstAbs = path.join(dstDir, entry.name)
        const rel = toPosixRel(srcRoot, srcAbs)

        if (entry.isDirectory()) {
          if (!insideGit && HEAVY_READONLY_DIRS.has(entry.name)) {
            await fs.symlink(srcAbs, dstAbs, 'dir')
            symlinkedHeavyDirs.add(rel)
            continue
          }
          if (insideGit && GIT_READONLY_SUBDIRS.has(entry.name)) {
            await fs.symlink(srcAbs, dstAbs, 'dir')
            symlinkedHeavyDirs.add(rel)
            continue
          }
          await fs.mkdir(dstAbs, { recursive: true })
          preDirs.add(rel)
          await copyDirRecursive(srcAbs, dstAbs, insideGit || entry.name === '.git')
          continue
        }

        if (entry.isSymbolicLink()) {
          const linkTarget = await fs.readlink(srcAbs)
          await fs.symlink(linkTarget, dstAbs)
          preSnapshot.set(rel, {
            kind: 'symlink',
            size: 0,
            mtimeMs: 0,
            mode: 0o120777,
            linkTarget,
          })
          continue
        }

        if (entry.isFile()) {
          const stat = await fs.stat(srcAbs)
          await this.cloneFile(srcAbs, dstAbs, caps)
          let sha256: string | undefined
          if (!insideGit) {
            const buf = await fs.readFile(srcAbs)
            sha256 = formatSha256Fingerprint(buf).slice('sha256:'.length)
          }
          preSnapshot.set(rel, {
            kind: 'file',
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            mode: stat.mode & 0o777,
            sha256,
          })
        }
      }
    }

    await copyDirRecursive(srcRoot, dstRoot, false)
  }

  private async cloneFile(
    srcAbs: string,
    dstAbs: string,
    caps: SandboxCapabilities,
  ): Promise<void> {
    if (caps.canApfsClone) {
      try {
        await fs.copyFile(srcAbs, dstAbs, fs.constants.COPYFILE_FICLONE)
        return
      } catch {
        // Fall through to standard copy.
      }
    }
    await fs.copyFile(srcAbs, dstAbs)
  }

  private async walkShadowAfter(
    shadowRoot: string,
    dir: string,
    symlinkedHeavyDirs: Set<string>,
    preSnapshot: Map<string, SnapshotEntry>,
    postSnapshot: Map<string, SnapshotEntry>,
    postDirs: Set<string>,
    onEscape: (reason: string) => void,
  ): Promise<void> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const rel = toPosixRel(shadowRoot, abs)

      if (symlinkedHeavyDirs.has(rel)) {
        if (!entry.isSymbolicLink()) {
          onEscape(`Read-only dependency symlink '${rel}' was replaced during rehearsal.`)
        }
        continue
      }

      if (entry.isDirectory()) {
        postDirs.add(rel)
        await this.walkShadowAfter(
          shadowRoot,
          abs,
          symlinkedHeavyDirs,
          preSnapshot,
          postSnapshot,
          postDirs,
          onEscape,
        )
        continue
      }

      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(abs)
        const resolved = path.resolve(path.dirname(abs), target)
        const relCheck = path.relative(shadowRoot, resolved)
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          const prev = preSnapshot.get(rel)
          if (prev?.kind !== 'symlink' || prev.linkTarget !== target) {
            onEscape(
              `Command created symlink '${rel}' escaping workspace boundary to '${target}'.`,
            )
            return
          }
        }
        postSnapshot.set(rel, {
          kind: 'symlink',
          size: 0,
          mtimeMs: 0,
          mode: 0o120777,
          linkTarget: target,
        })
        continue
      }

      if (entry.isFile()) {
        const stat = await fs.stat(abs)
        postSnapshot.set(rel, {
          kind: 'file',
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mode: stat.mode & 0o777,
        })
      }
    }
  }

  private async runInSandbox(input: {
    command: string
    shadowWorkdir: string
    tempRoot: string
    caps: SandboxCapabilities
    signal?: AbortSignal
  }): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    let bin = '/bin/sh'
    let args = ['-c', input.command]

    if (input.caps.canMacSandboxExec) {
      const profile = buildSeatbeltProfile(input.tempRoot)
      bin = '/usr/bin/sandbox-exec'
      args = ['-p', profile, '/bin/sh', '-c', input.command]
    } else if (input.caps.canLinuxUnshare) {
      bin = 'unshare'
      args = ['-Urn', '/bin/sh', '-c', input.command]
    }

    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let finished = false

      const child = spawn(bin, args, {
        cwd: input.shadowWorkdir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          DRYCOMMIT_REHEARSAL: '1',
        },
      })

      const killGroup = (sig: NodeJS.Signals) => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, sig)
          } catch {
            // Process may already have exited.
          }
        }
      }

      const timer = setTimeout(() => {
        timedOut = true
        killGroup('SIGTERM')
        setTimeout(() => killGroup('SIGKILL'), 500).unref()
      }, this.commandTimeoutMs)
      timer.unref()

      const onAbort = () => {
        killGroup('SIGTERM')
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 16_384) stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 16_384) stderr += chunk.toString('utf8')
      })

      const done = (exitCode: number | null) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        input.signal?.removeEventListener('abort', onAbort)
        resolve({ exitCode, stdout, stderr, timedOut })
      }

      child.on('error', (err) => {
        stderr += err.message
        done(1)
      })
      child.on('close', (code) => {
        done(code)
      })
    })
  }
}
