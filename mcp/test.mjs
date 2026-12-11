// MCP test against a running Research Tree server. Called by tests/test_release.py:
//   node mcp/test.mjs <server address> <temporary folder>
// Exits non-zero on the first tool error or failed check.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [server, tmp] = process.argv.slice(2);
if (!server || !tmp) { console.error('usage: node mcp/test.mjs <server address> <temporary folder>'); process.exit(2); }
const here = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env, RESEARCH_TREE_SERVER: server, RESEARCH_TREE_HOME: path.join(tmp, 'files') };
const client = new Client({ name: 'rt-test', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, 'server.mjs')], env }));

async function call(name, args, check) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  console.log(`=== ${name} ${r.isError ? '[ERROR]' : 'ok'}\n${text.slice(0, 400)}`);
  if (r.isError) { await client.close(); process.exit(1); }
  if (check && !check(r, text)) { console.error(`check failed after ${name}`); await client.close(); process.exit(1); }
  return r;
}

await call('rt_create_plan', { research: 'mcp-made', title: 'Made by the test', questions: ['Does it work?'] });
await call('rt_add_hypothesis', { file: 'mcp-made', hypothesis: 'It works', method: 'Run the test', prediction: 'It passes', supportedIf: 'exit 0', refutedIf: 'exit 1', lock: true });
await call('rt_record_result', { file: 'mcp-made', node: 'H1', outcome: 'supported', conclusion: 'It passed.', evidence: [{ label: 'figure', imagePath: path.join(tmp, 'fig.png') }, { label: 'log', url: 'https://example.org/log' }] });
await call('rt_read', { file: 'mcp-made' }, (r, t) => t.includes('It works') && t.includes('rt_image'));
await call('rt_image', { file: 'mcp-made', node: 'H1' }, (r) => r.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));
await call('rt_image', { file: 'old', node: 'H1' }, (r) => r.content.some((c) => c.type === 'image'));   // image pasted in a 0.4 build
await call('rt_next', { file: 'mcp-made' });
await call('rt_list', {}, (r, t) => t.includes('mcp-made') && t.includes('old'));
await call('rt_export', { file: 'mcp-made', outDir: path.join(tmp, 'export') });
await client.close();
console.log('MCP test passed');
