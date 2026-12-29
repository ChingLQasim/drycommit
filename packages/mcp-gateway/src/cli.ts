#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CountersignBroker,
  type CountersignMode,
} from './countersign-broker.js'
import { DryCommitMcpGateway } from './gateway.js'
import {
  validateAndCompilePolicy,
  type McpGatewayPolicyConfig,
} from './policy.js'
import { ReviewHttpServer } from './review-server.js'

interface CliOptions {
  configPath?: string
  workspaceRoot?: string
  consolePort?: number
  consoleHost: string
  consoleToken?: string
  ttlMs?: number
  maxAttempts?: number
  countersignMode?: CountersignMode
  showHelp: boolean
  upstreamCommand: string[]
}

const HELP_TEXT = `Usage: drycommit-mcp-gateway [options] -- <upstream-mcp-command> [args...]

Wraps an arbitrary stdio MCP server with DryCommit two-phase rehearsal,
anti-TOCTOU pre-state fingerprinting, and optional HTTP countersign console.

Options:
  --config <path>                Path to JSON policy configuration file
  --workspace <dir>              Workspace root for local-fs/local-bash drivers
  --console-port <port>          Start HTTP/SSE countersign console on given port (0 = ephemeral)
  --console-host <host>          Host for HTTP countersign console (default: 127.0.0.1)
  --console-token <token>        Bearer token for review HTTP API (required when binding non-loopback; or DRYCOMMIT_CONSOLE_TOKEN)
  --ttl-ms <ms>                  Staged plan token lifetime in ms (default: 300000)
  --max-attempts <n>             Consecutive HARD_BLOCKED attempts before circuit opens (default: 3)
  --countersign-mode <mode>      console | reject-unattended | auto-approve
  -h, --help                     Show this help message
`

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    consoleHost: '127.0.0.1',
    showHelp: false,
    upstreamCommand: [],
  }

  const separatorIndex = argv.indexOf('--')
  const flagArgs = separatorIndex === -1 ? argv : argv.slice(0, separatorIndex)
  options.upstreamCommand =
    separatorIndex === -1 ? [] : argv.slice(separatorIndex + 1)

  for (let i = 0; i < flagArgs.length; i += 1) {
    const arg = flagArgs[i]!
    const nextValue = () => {
      const val = flagArgs[i + 1]
      if (val === undefined) {
        throw new Error(`Missing value for option '${arg}'.`)
      }
      i += 1
      return val
    }

    switch (arg) {
      case '-h':
      case '--help':
        options.showHelp = true
        break
      case '--config':
        options.configPath = nextValue()
        break
      case '--workspace':
        options.workspaceRoot = nextValue()
        break
      case '--console-port': {
        const parsed = Number(nextValue())
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error('--console-port must be an integer between 0 and 65535.')
        }
        options.consolePort = parsed
        break
      }
      case '--console-host':
        options.consoleHost = nextValue()
        break
      case '--console-token':
        options.consoleToken = nextValue()
        break
      case '--ttl-ms': {
        const parsed = Number(nextValue())
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error('--ttl-ms must be a positive number.')
        }
        options.ttlMs = parsed
        break
      }
      case '--max-attempts': {
        const parsed = Number(nextValue())
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error('--max-attempts must be a positive integer.')
        }
        options.maxAttempts = parsed
        break
      }
      case '--countersign-mode': {
        const mode = nextValue()
        if (
          mode !== 'console' &&
          mode !== 'reject-unattended' &&
          mode !== 'auto-approve'
        ) {
          throw new Error(
            "--countersign-mode must be one of 'console', 'reject-unattended', or 'auto-approve'.",
          )
        }
        options.countersignMode = mode
        break
      }
      default:
        throw new Error(`Unknown option '${arg}'.`)
    }
  }

  return options
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.showHelp) {
    process.stderr.write(HELP_TEXT)
    return
  }

  const command = options.upstreamCommand[0]
  if (!command) {
    process.stderr.write('Error: Missing upstream MCP command after "--".\n\n')
    process.stderr.write(HELP_TEXT)
    process.exitCode = 1
    return
  }

  let policy: McpGatewayPolicyConfig = {}
  if (options.configPath) {
    const raw = await readFile(options.configPath, 'utf8')
    policy = JSON.parse(raw) as McpGatewayPolicyConfig
  }

  const mergedPolicy: McpGatewayPolicyConfig = {
    ...policy,
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.maxAttempts !== undefined
      ? { maxRehearsalAttempts: options.maxAttempts }
      : {}),
  }

  const compiledPolicy = validateAndCompilePolicy(mergedPolicy)

  const countersignMode: CountersignMode =
    options.countersignMode ??
    (options.consolePort !== undefined ? 'console' : 'reject-unattended')

  const authToken = options.consoleToken ?? process.env.DRYCOMMIT_CONSOLE_TOKEN
  const broker = new CountersignBroker({ mode: countersignMode })
  let reviewServer: ReviewHttpServer | undefined
  if (options.consolePort !== undefined) {
    reviewServer = new ReviewHttpServer({
      broker,
      host: options.consoleHost,
      port: options.consolePort,
      authToken,
    })
    const url = await reviewServer.start()
    // Stdio hygiene: never write diagnostics to stdout (reserved for MCP JSON-RPC).
    process.stderr.write(
      `[drycommit-mcp-gateway] Countersign console listening at ${url}${authToken ? ' (Bearer auth enabled; enter token in console UI or open with #token=<token>)' : ''}\n`,
    )
  }

  const upstreamTransport = new StdioClientTransport({
    command,
    args: options.upstreamCommand.slice(1),
    stderr: 'inherit',
  })

  const upstreamClient = new Client(
    { name: 'drycommit-mcp-gateway-client', version: '0.1.0' },
    { capabilities: {} },
  )

  await upstreamClient.connect(upstreamTransport)

  const gateway = new DryCommitMcpGateway({
    upstreamClient,
    policy: compiledPolicy,
    broker,
    countersignMode,
  })

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    await Promise.allSettled([
      gateway.close(),
      reviewServer ? reviewServer.close() : Promise.resolve(),
    ])
  }

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0))
  })
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0))
  })

  const serverTransport = new StdioServerTransport()
  await gateway.connect(serverTransport)
  process.stderr.write(
    `[drycommit-mcp-gateway] Proxying upstream MCP server '${command}' (countersign mode: ${countersignMode})\n`,
  )
}

main().catch((error) => {
  process.stderr.write(
    `[drycommit-mcp-gateway] Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exit(1)
})
