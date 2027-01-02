import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BashCowDriver, FsGuardDriver } from '../src/index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-driver-test-'))
  tempDirs.push(dir)
  return dir
}

describe('BashCowDriver hardening', () => {
  it('hard-blocks on Windows without attempting /bin/sh spawn', async () => {
    const ws = await makeWorkspace()
    const driver = new BashCowDriver({
      capabilitiesOverride: {
        platform: 'win32',
        canApfsClone: false,
        canMacSandboxExec: false,
        canLinuxBwrap: false,
        canLinuxUnshare: false,
        hasWriteIsolation: false,
      },
    })

    const res = await driver.rehearse({ command: 'rm foo.txt', workspaceRoot: ws })
    expect(res.policyVerdict).toBe('HARD_BLOCKED')
    expect(res.artifact).toBeNull()
    expect(res.blastRadius.summary).toContain('Windows')
  })

  it('degrades safely when host lacks write isolation: blocks outside writes and forces countersign', async () => {
    const ws = await makeWorkspace()
    await fs.writeFile(path.join(ws, 'note.txt'), 'hello\n', 'utf8')
    const driver = new BashCowDriver({
      capabilitiesOverride: {
        platform: 'linux',
        canApfsClone: false,
        canMacSandboxExec: false,
        canLinuxBwrap: false,
        canLinuxUnshare: false,
        hasWriteIsolation: false,
      },
    })

    // Out-of-workspace redirections, mutating commands, and script interpreters must be hard-blocked before spawning.
    const blockedCommands = [
      'echo pwn > /tmp/should-not-exist-drycommit',
      'dd of=/etc/drycommit-test if=/dev/zero count=1',
      'python3 -c "open(\'/tmp/drycommit-py\',\'w\').write(\'x\')"',
      'install -D note.txt /tmp/drycommit-install',
      'echo pwn > "/tmp/drycommit-quoted"',
      'F=/tmp/drycommit-var; echo hi > $F',
      "sed -i '' 's/a/b/' /tmp/drycommit-sed",
      'echo note.txt | xargs rm',
      // Degraded mode unconditionally blocks all script interpreters, nested shells,
      // and indirect launchers (including read-only or workspace-local invocations).
      'node script.js',
      "awk '{print}' note.txt",
      'grep hello note.txt | xargs cat',
      'eval echo hi',
    ]
    for (const command of blockedCommands) {
      const blocked = await driver.rehearse({ command, workspaceRoot: ws })
      expect(blocked.policyVerdict, command).toBe('HARD_BLOCKED')
      expect(blocked.artifact, command).toBeNull()
      if (command === "awk '{print}' note.txt") {
        expect(blocked.blastRadius.summary).toContain(
          'script interpreters, nested shells, and indirect launchers',
        )
        expect(blocked.blastRadius.summary).toContain(
          'read-only or workspace-local',
        )
        expect(
          blocked.blastRadius.warnings.some(
            (w) =>
              w.includes('unconditionally blocks') &&
              w.includes('read-only or workspace-local'),
          ),
        ).toBe(true)
      }
    }

    // requireWriteIsolation must fail closed even for workspace-local commands.
    const strictDriver = new BashCowDriver({
      requireWriteIsolation: true,
      capabilitiesOverride: {
        platform: 'linux',
        canApfsClone: false,
        canMacSandboxExec: false,
        canLinuxBwrap: false,
        canLinuxUnshare: false,
        hasWriteIsolation: false,
      },
    })
    const strictBlocked = await strictDriver.rehearse({
      command: 'echo updated > note.txt',
      workspaceRoot: ws,
    })
    expect(strictBlocked.policyVerdict).toBe('HARD_BLOCKED')
    expect(strictBlocked.artifact).toBeNull()
    expect(strictBlocked.blastRadius.summary).toContain('requireWriteIsolation')

    // In-workspace write and harmless 2>/dev/null succeed in degraded mode but warn explicitly and force NEEDS_HUMAN_COUNTERSIGN.
    const degraded = await driver.rehearse({
      command: 'echo updated > note.txt 2>/dev/null',
      workspaceRoot: ws,
    })
    expect(degraded.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
    expect(degraded.blastRadius.severity).toBe('HIGH')
    expect(degraded.blastRadius.warnings.some((w) => w.includes('bwrap'))).toBe(true)
    expect(
      degraded.blastRadius.warnings.some((w) =>
        w.includes('real host filesystem was not modified'),
      ),
    ).toBe(true)
    if (degraded.artifact) {
      await driver.cleanupArtifact(degraded.artifact)
    }
  })

  it('enforces maxSnapshotFiles limit cleanly', async () => {
    const ws = await makeWorkspace()
    for (let i = 0; i < 4; i += 1) {
      await fs.writeFile(path.join(ws, `f${i}.txt`), 'x', 'utf8')
    }

    const driver = new BashCowDriver({ maxSnapshotFiles: 2 })
    const res = await driver.rehearse({ command: 'rm f0.txt', workspaceRoot: ws })
    expect(res.policyVerdict).toBe('HARD_BLOCKED')
    expect(res.blastRadius.summary).toContain('maxSnapshotFiles')
    expect(res.artifact).toBeNull()
  })

  it('streams hashes and omits diff previews for files exceeding maxFileSizeBytes', async () => {
    const ws = await makeWorkspace()
    const bigPath = path.join(ws, 'big.txt')
    await fs.writeFile(bigPath, 'A'.repeat(2048), 'utf8')

    const bashDriver = new BashCowDriver({ maxFileSizeBytes: 512 })
    const res = await bashDriver.rehearse({
      command: 'printf "B%.0s" $(seq 1 1024) > big.txt',
      workspaceRoot: ws,
    })
    expect(res.diffs[0]?.preview).toContain('size limit')
    expect(res.artifact).not.toBeNull()
    await bashDriver.commit(res.artifact!)
    expect((await fs.stat(bigPath)).size).toBe(1024)

    const fsDriver = new FsGuardDriver({ maxFileSizeBytes: 512 })
    const fsRes = await fsDriver.rehearse({
      toolName: 'write',
      args: { file_path: 'big.txt', content: 'small' },
      workspaceRoot: ws,
    })
    expect(fsRes.intercepted).toBe(true)
    if (fsRes.intercepted) {
      expect(fsRes.policyVerdict).toBe('NEEDS_HUMAN_COUNTERSIGN')
      expect(fsRes.diffs[0]?.preview).toContain('maxFileSizeBytes')
      await fsDriver.commit(fsRes.artifact)
      expect(await fs.readFile(bigPath, 'utf8')).toBe('small')
    }
  })

  it('escalates abort signal from SIGTERM to SIGKILL for signal-ignoring subprocesses', async () => {
    const ws = await makeWorkspace()
    const driver = new BashCowDriver({ commandTimeoutMs: 10_000 })
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 150)

    const res = await driver.rehearse({
      command: "trap '' TERM; sleep 30",
      workspaceRoot: ws,
      signal: controller.signal,
    })
    const elapsed = Date.now() - started
    expect(res.policyVerdict).toBe('HARD_BLOCKED')
    expect(res.blastRadius.summary).toContain('aborted')
    expect(elapsed).toBeLessThan(3000)
  })
})
