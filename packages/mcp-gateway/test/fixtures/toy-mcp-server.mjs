import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

const records = new Map([
  ['rec-1', 'initial value line 1\ninitial value line 2'],
])

const server = new Server(
  { name: 'toy-upstream-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'get_record',
      description: 'Read a record by ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'update_record',
      description: 'Update a record by ID.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['id', 'content'],
      },
      annotations: { destructiveHint: true },
    },
  ],
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params
  if (name === 'get_record') {
    const id = String(args.id ?? '')
    return {
      isError: false,
      content: [{ type: 'text', text: records.get(id) ?? 'NOT_FOUND' }],
    }
  }
  if (name === 'update_record') {
    const id = String(args.id ?? '')
    const content = String(args.content ?? '')
    records.set(id, content)
    return {
      isError: false,
      content: [{ type: 'text', text: `UPDATED:${id}` }],
    }
  }
  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)
