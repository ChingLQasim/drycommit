import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface GitWorkspaceStatus {
  readonly isGitRepo: boolean
  readonly repoRoot?: string
  readonly trackedPaths: ReadonlySet<string>
  readonly trackedDirtyPaths: ReadonlySet<string>
  readonly untrackedPaths: ReadonlySet<string>
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/**
 * Collects tracked, dirty-tracked, and untracked paths in the workspace relative to `workspaceRoot`.
 * Returns an empty non-repo status cleanly when git is unavailable or the folder is not a repository.
 */
export async function inspectGitWorkspace(
  workspaceRoot: string,
): Promise<GitWorkspaceStatus> {
  const empty: GitWorkspaceStatus = {
    isGitRepo: false,
    trackedPaths: new Set(),
    trackedDirtyPaths: new Set(),
    untrackedPaths: new Set(),
  }

  try {
    const { stdout: topLevelOut } = await execFileAsync(
      'git',
      ['-C', workspaceRoot, 'rev-parse', '--show-toplevel'],
      { timeout: 3000, maxBuffer: 1024 * 1024 },
    )
    const repoRoot = topLevelOut.trim()
    if (!repoRoot) {
      return empty
    }

    const trackedPaths = new Set<string>()
    const trackedDirtyPaths = new Set<string>()
    const untrackedPaths = new Set<string>()

    // Tracked files relative to workspaceRoot.
    const { stdout: lsFilesOut } = await execFileAsync(
      'git',
      ['-C', workspaceRoot, 'ls-files', '-z'],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
    )
    for (const entry of lsFilesOut.split('\0')) {
      if (entry) {
        trackedPaths.add(normalizeRelPath(entry))
      }
    }

    // Porcelain v1 status relative to repo root; use --no-optional-locks to avoid mutating index.
    const { stdout: statusOut } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        '-C',
        workspaceRoot,
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
        '--',
        '.',
      ],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
    )

    const tokens = statusOut.split('\0')
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]
      if (!token || token.length < 4) continue
      const xy = token.slice(0, 2)
      let filePath = token.slice(3)

      // Rename/copy entries carry an extra NUL-terminated original path.
      if (xy[0] === 'R' || xy[0] === 'C') {
        i += 1
      }

      filePath = normalizeRelPath(filePath)
      // Convert repo-root-relative path when workspaceRoot is a subdirectory.
      const relPrefix = computeSubpathPrefix(repoRoot, workspaceRoot)
      if (relPrefix) {
        if (!filePath.startsWith(relPrefix)) continue
        filePath = filePath.slice(relPrefix.length)
      }

      if (xy === '??') {
        untrackedPaths.add(filePath)
      } else if (xy !== '!!') {
        trackedDirtyPaths.add(filePath)
        trackedPaths.add(filePath)
      }
    }

    return {
      isGitRepo: true,
      repoRoot,
      trackedPaths,
      trackedDirtyPaths,
      untrackedPaths,
    }
  } catch {
    return empty
  }
}

function computeSubpathPrefix(repoRoot: string, workspaceRoot: string): string {
  const normRepo = normalizeRelPath(repoRoot)
  const normWs = normalizeRelPath(workspaceRoot)
  if (normRepo === normWs) return ''
  if (normWs.startsWith(`${normRepo}/`)) {
    return `${normWs.slice(normRepo.length + 1)}/`
  }
  return ''
}

export async function getGitHeadCommit(workspaceRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', workspaceRoot, 'rev-parse', 'HEAD'],
      { timeout: 3000 },
    )
    const hash = stdout.trim()
    return hash.length > 0 ? hash : null
  } catch {
    return null
  }
}
