import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
const inputSchema = process.argv[2] === '2020-12'
  ? { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {}, unevaluatedProperties: false }
  : { type: 'object', properties: {}, additionalProperties: false }
const server = new Server({ name: 'process-fixture', version: '1' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'identity', description: 'Report process and directory', inputSchema }] }))
server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, cwd: process.cwd() }) }] }))
await server.connect(new StdioServerTransport())
