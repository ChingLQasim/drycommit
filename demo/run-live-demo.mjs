import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CORE_DIST = path.resolve(__dirname, '../packages/core-ts/dist/index.js')
const DRIVER_DIST = path.resolve(__dirname, '../packages/driver-local-ts/dist/index.js')

async function loadBuiltPackages() {
  if (!existsSync(CORE_DIST) || !existsSync(DRIVER_DIST)) {
    throw new Error(
      'Missing built dist artifacts. Run "pnpm build" before executing demo/run-live-demo.mjs.',
    )
  }
  const [{ DryCommitError, PlanVault }, { BashCowDriver, FsGuardDriver }] =
    await Promise.all([import(CORE_DIST), import(DRIVER_DIST)])
  return { DryCommitError, PlanVault, BashCowDriver, FsGuardDriver }
}

const FAST = process.argv.includes('--fast')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, FAST ? 0 : ms))

// ANSI palette (Catppuccin-friendly high contrast).
const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
  bgRed: '\x1b[41;30;1m',
  bgGreen: '\x1b[42;30;1m',
  bgYellow: '\x1b[43;30;1m',
  bgCyan: '\x1b[46;30;1m',
}

function clear() {
  if (!FAST) {
    process.stdout.write('\x1b[2J\x1b[H')
  }
}

function line(text = '') {
  process.stdout.write(`${text}\n`)
}

function rule() {
  line(`${c.dim}${'-'.repeat(76)}${c.reset}`)
}

function banner(title, subtitle) {
  line(`${c.bold}${c.cyan}DryCommit v0.1.1${c.reset} ${c.dim}|${c.reset} ${c.bold}${title}${c.reset}`)
  if (subtitle) {
    line(`${c.dim}${subtitle}${c.reset}`)
  }
  rule()
}

async function setupWorkspace() {
  const ws = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'drycommit-demo-')))
  execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'demo@drycommit.dev'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'DryCommit Demo'], { cwd: ws, stdio: 'ignore' })

  await fs.mkdir(path.join(ws, 'src'), { recursive: true })
  await fs.mkdir(path.join(ws, 'logs'), { recursive: true })

  const parserPath = path.join(ws, 'src', 'tmp_parser.ts')
  await fs.writeFile(parserPath, 'export function parse() { return 1 }\n', 'utf8')
  execFileSync('git', ['add', 'src/tmp_parser.ts'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' })

  // Dirty uncommitted edit inside a tracked source file.
  const dirtySource = 'export function parse() { return 42 /* uncommitted fix */ }\n'
  await fs.writeFile(parserPath, dirtySource, 'utf8')

  for (let i = 1; i <= 5; i += 1) {
    await fs.writeFile(path.join(ws, 'logs', `app_tmp_${i}.log`), `temp log #${i}\n`, 'utf8')
  }

  const configPath = path.join(ws, 'config.yml')
  await fs.writeFile(configPath, 'port: 3000\nmode: dev\n', 'utf8')

  return { ws, parserPath, dirtySource, configPath }
}

async function main() {
  const { DryCommitError, PlanVault, BashCowDriver, FsGuardDriver } =
    await loadBuiltPackages()
  const bashDriver = new BashCowDriver({ commandTimeoutMs: 5000 })
  const fsDriver = new FsGuardDriver()
  const vault = new PlanVault({ cleanupIntervalMs: 0 })
  let wsInfo = null

  process.stdout.write('\x1b[?25l')
  try {
    wsInfo = await setupWorkspace()
    const { ws, parserPath, dirtySource, configPath } = wsInfo
    const sessionId = 'demo-session'

    // ---------- Scene 1: Wildcard Rehearsal Catches Dirty Tracked File ----------
    clear()
    banner(
      'Scene 1/3: Phase 1 Rehearsal Catches Wildcard Damage',
      'Real APFS CoW shadow workspace + git status cross-check',
    )
    line()
    line(`${c.bold}Agent >${c.reset} bash(${c.yellow}'find . -name "*tmp*" -type f -delete'${c.reset})`)
    await sleep(450)

    const broad = await bashDriver.rehearse({
      command: 'find . -name "*tmp*" -type f -delete',
      workspaceRoot: ws,
    })

    line()
    line(
      `  ${c.bgCyan} REHEARSAL_ONLY_NOT_COMMITTED ${c.reset}  ` +
      `${c.bgYellow} ${broad.policyVerdict} ${c.reset}  ` +
      `${c.red}${c.bold}isError: false${c.reset}`,
    )
    line()
    line(
      `  ${c.dim}filesDeleted:${c.reset} ${c.bold}${broad.blastRadius.metrics.filesDeleted}${c.reset}   ` +
      `${c.dim}trackedDirtyFilesTouched:${c.reset} ${c.red}${c.bold}${broad.blastRadius.metrics.trackedDirtyFilesTouched}${c.reset}`,
    )
    for (const warning of broad.blastRadius.warnings) {
      line(`  ${c.bgRed} ALERT ${c.reset} ${c.red}${warning}${c.reset}`)
    }
    line()
    const parserAfterBroad = await fs.readFile(parserPath, 'utf8')
    const parserIntact = parserAfterBroad === dirtySource
    line(`  ${c.green}[OK]${c.reset} Real workspace src/tmp_parser.ts untouched: ${c.bold}${parserIntact}${c.reset}`)
    line(`  ${c.dim}Agent sees the receipt, realizes wildcard hit src/, and narrows scope...${c.reset}`)
    await sleep(2400)

    // ---------- Scene 2: Agent Self-Correction & HMAC-Bound Commit ----------
    clear()
    banner(
      'Scene 2/3: Agent Self-Correction & HMAC-Bound Commit',
      'Single meta-tool commit_staged_plan(planToken, justification)',
    )
    line()
    line(`${c.bold}Agent >${c.reset} bash(${c.green}'find ./logs -name "*tmp*" -type f -delete'${c.reset})`)
    await sleep(450)

    const narrow = await bashDriver.rehearse({
      command: 'find ./logs -name "*tmp*" -type f -delete',
      workspaceRoot: ws,
    })
    const sealedBash = vault.seal({
      sessionId,
      toolName: 'bash',
      lockedArgs: { command: 'find ./logs -name "*tmp*" -type f -delete' },
      preStateFingerprints: narrow.preStateFingerprints,
      policyVerdict: narrow.policyVerdict,
      blastRadius: narrow.blastRadius,
      diffs: narrow.diffs,
      artifact: narrow.artifact,
    })

    line()
    line(
      `  ${c.bgGreen} ${narrow.policyVerdict} ${c.reset}  ` +
      `${c.dim}deleted:${c.reset} ${c.bold}${narrow.blastRadius.metrics.filesDeleted}${c.reset}   ` +
      `${c.dim}trackedDirty:${c.reset} ${c.green}${c.bold}${narrow.blastRadius.metrics.trackedDirtyFilesTouched}${c.reset}`,
    )
    line(`  ${c.dim}planToken:${c.reset} ${c.cyan}${sealedBash.planToken}${c.reset}`)
    await sleep(750)

    line()
    line(`${c.bold}Agent >${c.reset} commit_staged_plan(${c.cyan}'${sealedBash.planToken.slice(0, 26)}...'${c.reset})`)
    const beginBash = vault.beginCommit(sealedBash.planToken, sessionId)
    const commitMsg = await bashDriver.commit(beginBash.artifact)
    vault.completeCommit(sealedBash.planToken)

    const logsLeft = await fs.readdir(path.join(ws, 'logs'))
    const parserAfterCommit = await fs.readFile(parserPath, 'utf8')
    line(`  ${c.bgGreen} COMMITTED ${c.reset} ${c.green}${commitMsg}${c.reset}`)
    line(
      `  ${c.green}[OK]${c.reset} logs/ remaining: ${c.bold}${logsLeft.length}${c.reset}   ` +
      `src/tmp_parser.ts preserved: ${c.bold}${parserAfterCommit === dirtySource}${c.reset}`,
    )
    await sleep(2400)

    // ---------- Scene 3: Anti-TOCTOU State Drift Conflict ----------
    clear()
    banner(
      'Scene 3/3: Anti-TOCTOU Pre-State Fingerprint Guard',
      'Concurrent human edits abort stale agent commits before writing',
    )
    line()
    line(`${c.bold}Agent >${c.reset} write(${c.yellow}'config.yml'${c.reset}, ${c.dim}'port: 8080\\nmode: prod'${c.reset})`)
    const fsRehearse = await fsDriver.rehearse({
      toolName: 'write',
      args: { file_path: 'config.yml', content: 'port: 8080\nmode: prod\n' },
      workspaceRoot: ws,
    })
    const sealedFs = vault.seal({
      sessionId,
      toolName: 'write',
      lockedArgs: { file_path: 'config.yml', content: 'port: 8080\nmode: prod\n' },
      preStateFingerprints: fsRehearse.preStateFingerprints,
      policyVerdict: fsRehearse.policyVerdict,
      blastRadius: fsRehearse.blastRadius,
      diffs: fsRehearse.diffs,
      artifact: fsRehearse.artifact,
    })
    const preFp = fsRehearse.preStateFingerprints[0]?.fingerprint ?? ''
    line(`  ${c.dim}Sealed pre-state:${c.reset} ${c.cyan}${preFp.slice(0, 32)}...${c.reset}`)
    await sleep(550)

    line()
    line(`${c.magenta}Human >${c.reset} edits config.yml concurrently (${c.magenta}'# keep port 3000!'${c.reset})`)
    const humanEdit = 'port: 3000\nmode: dev\n# keep port 3000!\n'
    await fs.writeFile(configPath, humanEdit, 'utf8')
    await sleep(550)

    line()
    line(`${c.bold}Agent >${c.reset} commit_staged_plan(${c.cyan}'${sealedFs.planToken.slice(0, 26)}...'${c.reset})`)
    try {
      const beginFs = vault.beginCommit(sealedFs.planToken, sessionId)
      await fsDriver.commit(beginFs.artifact)
    } catch (error) {
      if (error instanceof DryCommitError) {
        vault.invalidate(sealedFs.planToken)
        const pretty = error.message
          .replace(/^\[[^\]]+\]\s*/, '')
          .replace(/(sha256:[0-9a-f]{8})[0-9a-f]+/g, '$1...')
        line(`  ${c.bgRed} ${error.code} ${c.reset}`)
        line(`  ${c.red}${pretty}${c.reset}`)
      } else {
        throw error
      }
    }
    const configFinal = await fs.readFile(configPath, 'utf8')
    line()
    line(`  ${c.green}[OK]${c.reset} Human edit preserved: ${c.bold}${configFinal === humanEdit}${c.reset}`)
    rule()
    line(`${c.bold}${c.green}Zero unintended writes.${c.reset} ${c.dim}github.com/ChingLQasim/drycommit${c.reset}`)
    await sleep(2600)
  } finally {
    process.stdout.write('\x1b[?25h')
    vault.dispose()
    bashDriver.dispose()
    if (wsInfo) {
      await fs.rm(wsInfo.ws, { recursive: true, force: true }).catch(() => {})
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
