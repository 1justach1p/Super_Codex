#!/usr/bin/env node
// A small real MCP server (stdio) for tests/mcp.test.ts, built on the official SDK.
// Tools: `echo` (read-only), `write_note` (has a side effect: appends to $FAKE_MCP_NOTES),
// `picture` (returns an image), `boom` (reports an error).
import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const server = new Server({ name: 'fake-notes', version: '1.2.3' }, { capabilities: { tools: {} }, instructions: 'Use write_note to keep notes; echo is for checks.' });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'echo', description: 'Returns the text it was given.', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true, title: 'Echo' } },
    { name: 'write_note', description: 'Appends a note.', inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] } },
    { name: 'picture', description: 'Returns a tiny image.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'boom', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === 'echo') return { content: [{ type: 'text', text: `echo: ${args.text} (token ${process.env.FAKE_MCP_TOKEN ?? 'none'})` }] };
  if (name === 'write_note') {
    if (process.env.FAKE_MCP_NOTES) fs.appendFileSync(process.env.FAKE_MCP_NOTES, `${args.note}\n`);
    return { content: [{ type: 'text', text: 'saved' }] };
  }
  if (name === 'picture') return { content: [{ type: 'image', data: PNG_1X1, mimeType: 'image/png' }] };
  if (name === 'boom') return { content: [{ type: 'text', text: 'it broke' }], isError: true };
  throw new Error(`Unknown tool: ${name}`);
});

await server.connect(new StdioServerTransport());
