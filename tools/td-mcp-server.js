#!/usr/bin/env node
// TD Node IDE — MCP server exposing the LIVE TouchDesigner patch as tools.
//
// Claude Code (or any MCP client) spawns this over stdio. It connects to the
// same WebServer DAT the editor uses (ws://TD_HOST:TD_PORT) and exposes tools
// that modify the running network in real time. So "ask Claude to change the
// patch" turns into create_op/set_par/connect/... against live TD.
//
// Env: TD_HOST (127.0.0.1), TD_PORT (9980), TD_NETWORK (/project1)
//
// Transport: newline-delimited JSON-RPC 2.0 on stdio. stdout is protocol-only;
// all logging goes to stderr.

const readline = require('readline');
const WebSocket = require('ws');

const HOST = process.env.TD_HOST || '127.0.0.1';
const PORT = Number(process.env.TD_PORT || 9980);
const NETWORK = process.env.TD_NETWORK || '/project1';
const NOTIFY_PORT = process.env.TD_NOTIFY_PORT ? Number(process.env.TD_NOTIFY_PORT) : null;
const URL = `ws://${HOST}:${PORT}/`;

const logErr = (...a) => process.stderr.write('[td-mcp] ' + a.join(' ') + '\n');

// Optional channel back to the editor so it can auto-refresh after we mutate.
let notifyWs = null, notifyReady = false;
function connectNotify() {
  if (!NOTIFY_PORT) return;
  notifyWs = new WebSocket(`ws://127.0.0.1:${NOTIFY_PORT}/`);
  notifyWs.on('open', () => { notifyReady = true; });
  notifyWs.on('close', () => { notifyReady = false; setTimeout(connectNotify, 1500); });
  notifyWs.on('error', () => {});
}
function notifyChange(op, args) {
  if (!notifyReady) return;
  try { notifyWs.send(JSON.stringify({ op, id: args && (args.id || args.to || args.from) })); } catch (_) {}
}
connectNotify();

// ---- WebSocket link to TouchDesigner --------------------------------------
let ws = null, wsReady = false;
let reqId = 1;
const pending = new Map();
const openWaiters = [];

function connect() {
  ws = new WebSocket(URL);
  ws.on('open', () => { wsReady = true; logErr('connected', URL); openWaiters.splice(0).forEach((r) => r(true)); });
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (m.reqId != null && pending.has(m.reqId)) {
      const p = pending.get(m.reqId); clearTimeout(p.timer); pending.delete(m.reqId);
      p.resolve(m);
    }
  });
  ws.on('close', () => { wsReady = false; logErr('disconnected, retrying'); setTimeout(connect, 1500); });
  ws.on('error', (e) => logErr('ws error', e.message));
}
connect();

function whenReady(ms = 4000) {
  if (wsReady) return Promise.resolve(true);
  return new Promise((res) => { openWaiters.push(res); setTimeout(() => res(wsReady), ms); });
}

function tdSend(command, ms = 5000) {
  return new Promise(async (resolve) => {
    if (!(await whenReady())) return resolve({ ok: false, error: `not connected to TD at ${URL}` });
    const id = reqId++;
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: 'TD ack timeout' }); }, ms);
    pending.set(id, { resolve, timer });
    try { ws.send(JSON.stringify({ network: NETWORK, ...command, reqId: id })); }
    catch (e) { clearTimeout(timer); pending.delete(id); resolve({ ok: false, error: e.message }); }
  });
}

// ---- Tool catalog ----------------------------------------------------------
const TOOLS = [
  { name: 'td_snapshot', description: 'List every operator in the target TouchDesigner network with positions and input wiring. Call this first to see the current patch.',
    inputSchema: { type: 'object', properties: { network: { type: 'string', description: 'network path (default /project1)' } } },
    run: (a) => tdSend({ op: 'snapshot', ...net(a) }) },
  { name: 'td_list_op_types', description: 'List operator types available to create, grouped by family (TOP/CHOP/SOP/...).',
    inputSchema: { type: 'object', properties: {} },
    run: () => tdSend({ op: 'listOpTypes' }) },
  { name: 'td_describe_op', description: 'Get the full parameter schema (grouped, with current values) for one operator.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'describeOp', id: a.id, ...net(a) }) },
  { name: 'td_create_op', mutates: true, description: 'Create an operator. type is a TD op type like "noiseTOP" or "constantTOP". id is the desired name (TD may auto-rename; the ack returns the real id).',
    inputSchema: { type: 'object', required: ['type'], properties: {
      type: { type: 'string' }, id: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'createOp', type: a.type, id: a.id || suggestId(a.type), x: a.x ?? 0, y: a.y ?? 0, ...net(a) }) },
  { name: 'td_set_par', mutates: true, description: 'Set a parameter on an operator. Pass mode:"expr" to set a Python expression instead of a constant. Pulse pars fire when set.',
    inputSchema: { type: 'object', required: ['id', 'par', 'value'], properties: {
      id: { type: 'string' }, par: { type: 'string' }, value: {}, mode: { type: 'string', enum: ['expr'] }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'setPar', id: a.id, par: a.par, value: a.value, mode: a.mode, ...net(a) }) },
  { name: 'td_connect', mutates: true, description: 'Wire one operator into another input (inlet index, default 0).',
    inputSchema: { type: 'object', required: ['from', 'to'], properties: {
      from: { type: 'string' }, to: { type: 'string' }, inlet: { type: 'number' }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'connect', from: a.from, to: a.to, inlet: a.inlet ?? 0, ...net(a) }) },
  { name: 'td_disconnect', mutates: true, description: 'Remove a wire from an input inlet.',
    inputSchema: { type: 'object', required: ['from', 'to'], properties: {
      from: { type: 'string' }, to: { type: 'string' }, inlet: { type: 'number' }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'disconnect', from: a.from, to: a.to, inlet: a.inlet ?? 0, ...net(a) }) },
  { name: 'td_delete_op', mutates: true, description: 'Destroy an operator and its wires.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, network: { type: 'string' } } },
    run: (a) => tdSend({ op: 'deleteOp', id: a.id, ...net(a) }) },
];
const net = (a) => (a && a.network ? { network: a.network } : {});
let idc = 1;
const suggestId = (type) => `${String(type).replace(/(TOP|CHOP|SOP|DAT|MAT|COMP)$/, '')}${idc++}`;

// ---- JSON-RPC over stdio ---------------------------------------------------
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyErr(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'td-node-ide', version: '0.1.0' },
      instructions: `Tools drive a live TouchDesigner network at ${URL} (target ${NETWORK}). Call td_snapshot to see the current patch before changing it.`,
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') { reply(id, {}); return; }
  if (method === 'tools/list') { reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }); return; }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === (params && params.name));
    if (!tool) return replyErr(id, -32602, `unknown tool: ${params && params.name}`);
    try {
      const args = params.arguments || {};
      const res = await tool.run(args);
      const isError = res && res.ok === false;
      if (!isError && tool.mutates) notifyChange(tool.name, args);   // nudge the editor to refresh
      reply(id, { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], isError: !!isError });
    } catch (e) { reply(id, { content: [{ type: 'text', text: 'error: ' + e.message }], isError: true }); }
    return;
  }
  if (id != null) replyErr(id, -32601, `method not found: ${method}`);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const s = line.trim(); if (!s) return;
  let msg; try { msg = JSON.parse(s); } catch { return; }
  handle(msg).catch((e) => logErr('handler error', e.message));
});
logErr('ready; TD target', URL, NETWORK);
