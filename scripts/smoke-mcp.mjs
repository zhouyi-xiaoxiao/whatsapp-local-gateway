import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const serverPath = path.join(appRoot, 'src', 'mcp-server.mjs');
const client = new Client({ name: 'whatsapp-local-smoke', version: '1.0.0' });

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: appRoot,
    stderr: 'pipe'
  }));
  const { tools } = await client.listTools();
  const statusResult = await client.callTool({
    name: 'whatsapp_status',
    arguments: {}
  });
  const status = statusResult.structuredContent || {};
  process.stdout.write(`${JSON.stringify({
    ok: !statusResult.isError,
    server: client.getServerVersion(),
    toolCount: tools.length,
    tools: tools.map((tool) => ({ name: tool.name, annotations: tool.annotations })),
    connection: status.connection ?? null,
    qrAvailable: status.qrAvailable ?? null,
    archive: status.archive ?? null
  }, null, 2)}\n`);
} finally {
  await client.close();
}
