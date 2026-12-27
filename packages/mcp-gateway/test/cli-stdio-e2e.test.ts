import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { CommitReceipt, RehearsalReceipt } from '@drycommit/core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../dist/cli.js')
const FIXTURE_SERVER_PATH = path.resolve(
  __dirname,
  './fixtures/toy-mcp-server.mjs',
)

function getText(result: unknown): string {
  const rec = result as { content?: Array<{ type: string; text?: string }> }
  return rec.content?.find((b) => b.type === 'text')?.text ?? ''
}

describe('drycommit-mcp-gateway CLI stdio E2E', () => {
  it('keeps stdout JSON-RPC pure even with --console-port 0 and executes full two-phase commit over OS pipes', async () => {
    const stderrChunks: string[] = []
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        CLI_PATH,
        '--console-port',
        '0',
        '--countersign-mode',
        'auto-approve',
        '--',
        process.execPath,
        FIXTURE_SERVER_PATH,
      ],
      stderr: 'pipe',
    })

    transport.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'))
    })

    const client = new Client(
      { name: 'cli-e2e-client', version: '0.1.0' },
      { capabilities: {} },
    )

    try {
      await client.connect(transport)

      const tools = await client.listTools()
      expect(tools.tools.map((t) => t.name)).toEqual([
        'get_record',
        'update_record',
        'commit_staged_plan',
      ])

      const rehearseRes = await client.callTool({
        name: 'update_record',
        arguments: { id: 'rec-1', content: 'updated over stdio pipes' },
      })
      expect(rehearseRes.isError).toBe(false)
      const receipt = JSON.parse(getText(rehearseRes)) as RehearsalReceipt
      expect(receipt.executionPhase).toBe('REHEARSAL_ONLY_NOT_COMMITTED')
      expect(receipt.planToken).toBeTruthy()

      const commitRes = await client.callTool({
        name: 'commit_staged_plan',
        arguments: {
          planToken: receipt.planToken,
          justification: 'Verified update over real stdio pipes.',
        },
      })
      expect(commitRes.isError).toBe(false)
      const committed = JSON.parse(getText(commitRes)) as CommitReceipt
      expect(committed.status).toBe('COMMITTED')
      expect(committed.output).toBe('UPDATED:rec-1')

      const verifyRes = await client.callTool({
        name: 'get_record',
        arguments: { id: 'rec-1' },
      })
      expect(getText(verifyRes)).toBe('updated over stdio pipes')

      const stderrText = stderrChunks.join('')
      expect(stderrText).toContain('Countersign console listening at http://127.0.0.1:')
    } finally {
      await client.close()
    }
  })
})
