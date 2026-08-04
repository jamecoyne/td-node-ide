// Test the MCP server against the mock TD engine over real stdio JSON-RPC.
const { spawn } = require('child_process');
const path = require('path');
const { WebSocketServer } = require('../node_modules/ws');

const PORT = 9986;
let passed = 0, failed = 0;
const ok = (n, c) => c ? (passed++, console.log('  ✓ ' + n)) : (failed++, console.log('  ✗ ' + n));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mock = spawn('node', [path.join(__dirname, 'mock-td-server.js')], { env: { ...process.env, TD_PORT: String(PORT) }, stdio: 'ignore' });
  await wait(500);

  // Stand up a notify server (mimics the app) to catch MCP change pings.
  const notifies = [];
  const notifySrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => notifySrv.on('listening', r));
  notifySrv.on('connection', (s) => s.on('message', (b) => { try { notifies.push(JSON.parse(b.toString())); } catch {} }));
  const notifyPort = notifySrv.address().port;

  const mcp = spawn('node', [path.join(__dirname, 'td-mcp-server.js')], { env: { ...process.env, TD_PORT: String(PORT), TD_NOTIFY_PORT: String(notifyPort) } });

  const replies = new Map(); const waiters = new Map();
  let buf = '';
  mcp.stdout.on('data', (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id != null) { replies.set(m.id, m); if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } }
    }
  });
  const rpc = (id, method, params) => new Promise((res) => {
    waiters.set(id, res);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => res(replies.get(id) || { TIMEOUT: true }), 4000);
  });
  await wait(400);

  try {
    console.log('\nhandshake');
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    ok('initialize returns serverInfo', init.result && init.result.serverInfo.name === 'td-node-ide');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    console.log('\ntools/list');
    const list = await rpc(2, 'tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    ok('exposes td_create_op / td_set_par / td_snapshot', ['td_create_op', 'td_set_par', 'td_snapshot'].every((n) => names.includes(n)));
    ok('every tool has an inputSchema', list.result.tools.every((t) => t.inputSchema && t.inputSchema.type === 'object'));

    console.log('\ntools/call → live patch');
    const cr = await rpc(3, 'tools/call', { name: 'td_create_op', arguments: { type: 'noiseTOP', id: 'mcpNoise' } });
    const crText = cr.result.content[0].text;
    ok('td_create_op succeeds', !cr.result.isError && /"ok": true/.test(crText));
    const sp = await rpc(4, 'tools/call', { name: 'td_snapshot', arguments: {} });
    ok('td_snapshot shows the created op', /mcpNoise/.test(sp.result.content[0].text));
    const bad = await rpc(5, 'tools/call', { name: 'td_set_par', arguments: { id: 'nope', par: 'x', value: 1 } });
    ok('failed tool call flagged isError', bad.result.isError === true);

    console.log('\nauto-refresh notify channel');
    notifies.length = 0;
    await rpc(6, 'tools/call', { name: 'td_create_op', arguments: { type: 'blurTOP', id: 'mcpBlur' } });
    await wait(300);
    ok('mutating tool pings the editor', notifies.some((m) => m.op === 'td_create_op'));
    const nBefore = notifies.length;
    await rpc(7, 'tools/call', { name: 'td_snapshot', arguments: {} });
    await wait(300);
    ok('query tool does NOT ping', notifies.length === nBefore);

    console.log('\nunknown method');
    const um = await rpc(8, 'frobnicate', {});
    ok('unknown method → JSON-RPC error', um.error && um.error.code === -32601);
  } finally {
    mcp.kill(); mock.kill(); notifySrv.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
