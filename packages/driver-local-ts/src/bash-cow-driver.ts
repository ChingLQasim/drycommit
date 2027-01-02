import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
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

const DEFAULT_MAX_SNAPSHOT_FILES = 5000
const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024

class SnapshotLimitError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'SnapshotLimitError'
  }
}

async function hashFileStreaming(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(absPath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function fingerprintFile(absPath: string, maxFileSizeBytes: number): Promise<string> {
  const stat = await fs.stat(absPath)
  if (stat.size > maxFileSizeBytes) {
    const hex = await hashFileStreaming(absPath)
    return `sha256:${hex}`
  }
  const buf = await fs.readFile(absPath)
  return formatSha256Fingerprint(buf)
}

const HARMLESS_DEV_NULL_PATTERN =
  /(?:\d?&?>>?\|?\s*['"]?\/dev\/null['"]?|\bof=['"]?\/dev\/null['"]?)/g

const DEGRADED_OUTSIDE_WRITE_PATTERNS: readonly RegExp[] = [
  // Shell redirections (>, >>, >|, &>, &>>) to absolute, home, traversal, or dynamic targets.
  /(?:^|[;&|()\s]|\d|&)>>?\|?\s*['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // tee writing to absolute, home, traversal, or dynamic targets.
  /(?:^|[;&|(`]\s*|\s)tee\b[^;&|\n]*\s['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // File-mutating commands referencing outside or dynamic paths.
  /(?:^|[;&|(`]\s*|\s)(?:rm|mv|cp|chmod|chown|touch|mkdir|rmdir|truncate|ln|install|unlink|shred|rsync)\b[^;&|\n]*\s['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // dd writing to outside or dynamic of= paths.
  /\bdd\b[^;&|\n]*\bof=['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // In-place sed editing targeting outside or dynamic paths.
  /(?:^|[;&|(`]\s*|\s)sed\b[^;&|\n]*(?:-[a-zA-Z]*i|--in-place)[^;&|\n]*\s['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // tar / patch directory-switching flags targeting outside or dynamic paths.
  /(?:^|[;&|(`]\s*|\s)(?:tar|patch)\b[^;&|\n]*(?:\s(?:-C|-d|--directory)(?:=|\s+))['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // git repository/work-tree flags targeting outside or dynamic paths.
  /(?:^|[;&|(`]\s*|\s)git\b[^;&|\n]*(?:\s(?:-C|--work-tree|--git-dir)(?:=|\s+))['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)/,
  // Downloaders writing files directly to disk.
  /(?:^|[;&|(`]\s*|\s)(?:curl|wget)\b[^;&|\n]*(?:\s(?:-o|-O|--output|--output-document|-P|--directory-prefix)(?:=|\s+|$))/,
  // find with outside/dynamic root combined with mutating/exec actions.
  /(?:^|[;&|(`]\s*|\s)find\b[^;&|\n]*\s['"]?(?:\/|~|\$|\.\.(?:\/|\s|['"]|$)|`)[^;&|\n]*\s(?:-(?:delete|exec|execdir|ok))\b/,
  // Script interpreters, nested shells, and indirect launchers that can mutate arbitrary host paths.
  /(?:^|[;&|(`]\s*|\$\(\s*)(?:(?:\/[^\s;&|]*\/)?(?:env\s+(?:-[^\s]+\s+|[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*)?)?(?:\/[^\s;&|]*\/)?(?:python(?:\d+(?:\.\d+)*)?|node|deno|bun|perl|ruby|php|lua|g?awk|mawk|nawk|sh|bash|zsh|dash|ksh|fish|eval|exec|xargs)(?=\s|$|[;&|)`])/,
]

function hasDegradedOutsideWrite(command: string): boolean {
  const sanitized = command.replace(HARMLESS_DEV_NULL_PATTERN, ' ')
  return DEGRADED_OUTSIDE_WRITE_PATTERNS.some((pattern) => pattern.test(sanitized))
}

export interface SandboxCapabilities {
  readonly platform: NodeJS.Platform
  readonly canApfsClone: boolean
  readonly canMacSandboxExec: boolean
  readonly canLinuxBwrap: boolean
  readonly canLinuxUnshare: boolean
  readonly hasWriteIsolation: boolean
}

export interface BashCowDriverOptions {
  readonly commandTimeoutMs?: number
  readonly maxAutoDeleteFiles?: number
  readonly maxSnapshotFiles?: number
  readonly maxFileSizeBytes?: number
  readonly requireWriteIsolation?: boolean
  readonly capabilitiesOverride?: SandboxCapabilities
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

let cachedCapabilities: Promise<SandboxCapabilities> | null = null

async function probeCapabilities(): Promise<SandboxCapabilities> {
  if (cachedCapabilities) {
    return cachedCapabilities
  }

  cachedCapabilities = (async () => {
    const platform = process.platform
    let canApfsClone = false
    let canMacSandboxExec = false
    let canLinuxBwrap = false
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
      let probeDir: string | null = null
      try {
        probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-bwrap-'))
        await execFileAsync(
          'bwrap',
          [
            '--ro-bind',
            '/',
            '/',
            '--bind',
            probeDir,
            probeDir,
            '--dev',
            '/dev',
            '--proc',
            '/proc',
            '--unshare-net',
            '--',
            '/bin/sh',
            '-c',
            'true',
          ],
          { timeout: 2000 },
        )
        canLinuxBwrap = true
      } catch {
        canLinuxBwrap = false
      } finally {
        if (probeDir) {
          await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {})
        }
      }

      try {
        await execFileAsync('unshare', ['-Urn', 'true'], { timeout: 2000 })
        canLinuxUnshare = true
      } catch {
        canLinuxUnshare = false
      }
    }

    const hasWriteIsolation = canMacSandboxExec || canLinuxBwrap
    return {
      platform,
      canApfsClone,
      canMacSandboxExec,
      canLinuxBwrap,
      canLinuxUnshare,
      hasWriteIsolation,
    }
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
  private readonly maxSnapshotFiles: number
  private readonly maxFileSizeBytes: number
  private readonly requireWriteIsolation: boolean
  private readonly capabilitiesOverride?: SandboxCapabilities
  private readonly activeArtifactDirs = new Set<string>()

  public constructor(options: BashCowDriverOptions = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 5000
    this.maxAutoDeleteFiles = options.maxAutoDeleteFiles ?? 20
    this.maxSnapshotFiles = options.maxSnapshotFiles ?? DEFAULT_MAX_SNAPSHOT_FILES
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES
    this.requireWriteIsolation = options.requireWriteIsolation ?? false
    this.capabilitiesOverride = options.capabilitiesOverride
  }

  public async rehearse(input: {
    command: string
    workspaceRoot: string
    workdir?: string
    signal?: AbortSignal
  }): Promise<BashCowRehearsalResult> {
    const caps = this.capabilitiesOverride ?? (await probeCapabilities())

    if (caps.platform === 'win32') {
      return {
        policyVerdict: 'HARD_BLOCKED',
        blastRadius: {
          severity: 'CRITICAL',
          summary:
            'BashCowDriver shadow rehearsal is unsupported on Windows (POSIX shell and OS sandbox isolation required).',
          metrics: {
            filesCreated: 0,
            filesModified: 0,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
          warnings: [
            'CRITICAL: Shadow rehearsal requires macOS sandbox-exec or Linux bubblewrap (bwrap) and a POSIX /bin/sh environment.',
          ],
        },
        diffs: [],
        preStateFingerprints: [],
        artifact: null,
      }
    }

    if (!caps.hasWriteIsolation && this.requireWriteIsolation) {
      return {
        policyVerdict: 'HARD_BLOCKED',
        blastRadius: {
          severity: 'CRITICAL',
          summary:
            'Blocked rehearsal because requireWriteIsolation is enabled and host lacks OS write-isolation sandbox (install macOS sandbox-exec or Linux bwrap).',
          metrics: {
            filesCreated: 0,
            filesModified: 0,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
          warnings: [
            'CRITICAL: Unisolated degraded rehearsal is disallowed when requireWriteIsolation is true.',
          ],
        },
        diffs: [],
        preStateFingerprints: [],
        artifact: null,
      }
    }

    if (!caps.hasWriteIsolation && hasDegradedOutsideWrite(input.command)) {
      return {
        policyVerdict: 'HARD_BLOCKED',
        blastRadius: {
          severity: 'CRITICAL',
          summary:
            'Blocked out-of-workspace writes, dynamic redirections, or script interpreters, nested shells, and indirect launchers in degraded mode (all interpreter, nested shell, and indirect launcher invocations are blocked regardless of read-only or workspace-local paths because host lacks OS write-isolation sandbox; install bwrap on Linux).',
          metrics: {
            filesCreated: 0,
            filesModified: 0,
            filesDeleted: 0,
            trackedDirtyFilesTouched: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
          warnings: [
            'CRITICAL: Without sandbox-exec or bubblewrap (bwrap), degraded mode unconditionally blocks out-of-workspace writes, dynamic redirections, and all script interpreters, nested shells, and indirect launchers (including read-only or workspace-local invocations) because static checks cannot guarantee they will not mutate the real host filesystem during rehearsal.',
          ],
        },
        diffs: [],
        preStateFingerprints: [],
        artifact: null,
      }
    }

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

    let rawTempRoot: string | null = null
    let tempRoot: string | null = null
    let shadowDir: string | null = null
    let keepStagedDir = false

    try {
      rawTempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-cow-'))
      tempRoot = await fs.realpath(rawTempRoot)
      shadowDir = path.join(tempRoot, 'work')
      const stagedBlobsDir = path.join(tempRoot, 'staged')
      const isolatedHomeDir = path.join(tempRoot, 'home')
      const isolatedTmpDir = path.join(tempRoot, 'tmp')
      await fs.mkdir(shadowDir, { recursive: true })
      await fs.mkdir(stagedBlobsDir, { recursive: true })
      await fs.mkdir(isolatedHomeDir, { recursive: true })
      await fs.mkdir(isolatedTmpDir, { recursive: true })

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
        isolatedHomeDir,
        isolatedTmpDir,
        caps,
        signal: input.signal,
      })

      if (execOutcome.spawnError) {
        return {
          policyVerdict: 'HARD_BLOCKED',
          blastRadius: {
            severity: 'CRITICAL',
            summary: `Failed to spawn sandboxed rehearsal process: ${execOutcome.spawnError}`,
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: [`CRITICAL: Sandbox spawn error: ${execOutcome.spawnError}`],
          },
          diffs: [],
          preStateFingerprints: [],
          artifact: null,
        }
      }

      if (execOutcome.aborted) {
        return {
          policyVerdict: 'HARD_BLOCKED',
          blastRadius: {
            severity: 'HIGH',
            summary: 'Shadow rehearsal was aborted before completion.',
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: ['WARNING: Rehearsal aborted by caller signal.'],
          },
          diffs: [],
          preStateFingerprints: [],
          artifact: null,
        }
      }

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
          let preview = '@@ -0,0 +0,0 @@ (deleted)'
          let deletedLines = 0
          try {
            if (pre.size > this.maxFileSizeBytes) {
              fp = `sha256:${await hashFileStreaming(originalAbs)}`
              preview = `@@ -1,? +0,0 @@ (large file ${pre.size} bytes deleted; preview omitted)`
            } else {
              origBuf = await fs.readFile(originalAbs)
              fp = formatSha256Fingerprint(origBuf)
              if (!isBinaryBuffer(origBuf)) {
                const diff = computeUnifiedDiff(relPath, origBuf.toString('utf8'), null)
                linesRemoved += diff.linesRemoved
                deletedLines = origBuf.toString('utf8').split('\n').length
                preview = diff.preview
              }
            }
          } catch {
            // Keep pre-snapshot fingerprint.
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
            linesRemoved: deletedLines,
          })
          diffs.push({ target: relPath, changeType: 'DELETE', preStateFingerprint: fp, preview })
          preStateFingerprints.push({ target: relPath, fingerprint: fp })
          continue
        }

        if (post.kind === 'file' && pre.kind === 'file') {
          const shadowAbs = path.join(shadowDir, relPath)
          const isOversized =
            pre.size > this.maxFileSizeBytes || post.size > this.maxFileSizeBytes
          const postHash = isOversized
            ? await hashFileStreaming(shadowAbs)
            : formatSha256Fingerprint(await fs.readFile(shadowAbs)).slice('sha256:'.length)
          if (postHash !== pre.sha256 || post.mode !== pre.mode) {
            filesModified += 1
            const originalAbs = path.join(realWorkspaceRoot, relPath)
            const stagedBlobPath = path.join(stagedBlobsDir, `${randomUUID()}.blob`)
            let fp = pre.sha256 ? `sha256:${pre.sha256}` : ABSENT_FINGERPRINT
            let preview = '(binary file modified)'
            let added = 0
            let removed = 0

            if (isOversized) {
              fp = await fingerprintFile(originalAbs, this.maxFileSizeBytes)
              await fs.copyFile(shadowAbs, stagedBlobPath)
              preview = `(file exceeds diff preview size limit: ${post.size} bytes)`
            } else {
              const postBuf = await fs.readFile(shadowAbs)
              const origBuf = await fs.readFile(originalAbs)
              fp = formatSha256Fingerprint(origBuf)
              await fs.writeFile(stagedBlobPath, postBuf)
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
        const stagedBlobPath = path.join(stagedBlobsDir, `${randomUUID()}.blob`)
        let preview = '(binary file created)'
        let added = 0
        if (post.size > this.maxFileSizeBytes) {
          await fs.copyFile(shadowAbs, stagedBlobPath)
          preview = `(file exceeds diff preview size limit: ${post.size} bytes)`
        } else {
          const postBuf = await fs.readFile(shadowAbs)
          await fs.writeFile(stagedBlobPath, postBuf)
          if (!isBinaryBuffer(postBuf)) {
            const diff = computeUnifiedDiff(relPath, null, postBuf.toString('utf8'))
            added = diff.linesAdded
            linesAdded += added
            preview = diff.preview
          }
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

      if (!caps.hasWriteIsolation) {
        warnings.push(
          "WARNING: Host lacks OS write-isolation sandbox (install bubblewrap 'bwrap' on Linux); degraded rehearsal executed without kernel write isolation and cannot guarantee the real host filesystem was not modified during rehearsal. Verify host state before committing, or set requireWriteIsolation: true to fail closed.",
        )
        policyVerdict = 'NEEDS_HUMAN_COUNTERSIGN'
        if (severity === 'LOW' || severity === 'MEDIUM') {
          severity = 'HIGH'
        }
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
    } catch (error) {
      if (error instanceof SnapshotLimitError) {
        return {
          policyVerdict: 'HARD_BLOCKED',
          blastRadius: {
            severity: 'HIGH',
            summary: error.message,
            metrics: {
              filesCreated: 0,
              filesModified: 0,
              filesDeleted: 0,
              trackedDirtyFilesTouched: 0,
              linesAdded: 0,
              linesRemoved: 0,
            },
            warnings: [`CRITICAL: ${error.message}`],
          },
          diffs: [],
          preStateFingerprints: [],
          artifact: null,
        }
      }
      throw error
    } finally {
      if (shadowDir) {
        await fs.rm(shadowDir, { recursive: true, force: true }).catch(() => {})
      }
      const rootToClean = tempRoot ?? rawTempRoot
      if (!keepStagedDir && rootToClean) {
        await fs.rm(rootToClean, { recursive: true, force: true }).catch(() => {})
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
        currentFp = await fingerprintFile(targetAbs, this.maxFileSizeBytes)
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
        const blobStat = await fs.stat(mutation.stagedBlobPath)
        if (blobStat.size > this.maxFileSizeBytes) {
          await fs.copyFile(mutation.stagedBlobPath, tmpPath)
        } else {
          const content = await fs.readFile(mutation.stagedBlobPath)
          await fs.writeFile(tmpPath, content)
        }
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
    let copiedFiles = 0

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
            if (caps.hasWriteIsolation) {
              await fs.symlink(srcAbs, dstAbs, 'dir')
              symlinkedHeavyDirs.add(rel)
            }
            continue
          }
          if (insideGit && GIT_READONLY_SUBDIRS.has(entry.name)) {
            if (caps.hasWriteIsolation) {
              await fs.symlink(srcAbs, dstAbs, 'dir')
              symlinkedHeavyDirs.add(rel)
            }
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
          copiedFiles += 1
          if (copiedFiles > this.maxSnapshotFiles) {
            throw new SnapshotLimitError(
              `Workspace exceeds maxSnapshotFiles (${this.maxSnapshotFiles}); shadow rehearsal aborted to prevent unbounded disk/memory usage.`,
            )
          }
          const stat = await fs.stat(srcAbs)
          await this.cloneFile(srcAbs, dstAbs, caps)
          let sha256: string | undefined
          if (!insideGit) {
            sha256 =
              stat.size > this.maxFileSizeBytes
                ? await hashFileStreaming(srcAbs)
                : formatSha256Fingerprint(await fs.readFile(srcAbs)).slice('sha256:'.length)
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
    isolatedHomeDir: string
    isolatedTmpDir: string
    caps: SandboxCapabilities
    signal?: AbortSignal
  }): Promise<{
    exitCode: number | null
    stdout: string
    stderr: string
    timedOut: boolean
    aborted: boolean
    spawnError?: string
  }> {
    if (input.signal?.aborted) {
      return {
        exitCode: null,
        stdout: '',
        stderr: 'Aborted before sandbox launch.',
        timedOut: false,
        aborted: true,
      }
    }

    let bin = '/bin/sh'
    let args = ['-c', input.command]

    if (input.caps.canMacSandboxExec) {
      const profile = buildSeatbeltProfile(input.tempRoot)
      bin = '/usr/bin/sandbox-exec'
      args = ['-p', profile, '/bin/sh', '-c', input.command]
    } else if (input.caps.canLinuxBwrap) {
      bin = 'bwrap'
      args = [
        '--ro-bind',
        '/',
        '/',
        '--bind',
        input.tempRoot,
        input.tempRoot,
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--unshare-net',
        '--chdir',
        input.shadowWorkdir,
        '--',
        '/bin/sh',
        '-c',
        input.command,
      ]
    } else if (input.caps.canLinuxUnshare) {
      bin = 'unshare'
      args = ['-Urn', '/bin/sh', '-c', input.command]
    }

    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let aborted = false
      let spawnError: string | undefined
      let finished = false
      let killEscalationTimer: NodeJS.Timeout | undefined

      const child = spawn(bin, args, {
        cwd: input.shadowWorkdir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          HOME: input.isolatedHomeDir,
          TMPDIR: input.isolatedTmpDir,
          DRYCOMMIT_REHEARSAL: '1',
        },
      })

      const killGroup = (sig: NodeJS.Signals) => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, sig)
            return
          } catch {
            // Fall back to direct child kill.
          }
        }
        try {
          child.kill(sig)
        } catch {
          // Process may already have exited.
        }
      }

      const terminateProcessGroup = () => {
        killGroup('SIGTERM')
        if (!killEscalationTimer) {
          killEscalationTimer = setTimeout(() => {
            killGroup('SIGKILL')
          }, 500)
          killEscalationTimer.unref()
        }
      }

      const timer = setTimeout(() => {
        timedOut = true
        terminateProcessGroup()
      }, this.commandTimeoutMs)
      timer.unref()

      const onAbort = () => {
        aborted = true
        terminateProcessGroup()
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
        if (killEscalationTimer) {
          clearTimeout(killEscalationTimer)
          killEscalationTimer = undefined
        }
        input.signal?.removeEventListener('abort', onAbort)
        resolve({ exitCode, stdout, stderr, timedOut, aborted, spawnError })
      }

      child.on('error', (err) => {
        spawnError = err.message
        stderr += err.message
        done(1)
      })
      child.on('close', (code) => {
        done(code)
      })
    })
  }
}
