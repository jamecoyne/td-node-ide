// Mock TouchDesigner engine — a WebSocket server that speaks the same protocol
// as the WebServer DAT handler (touchdesigner/webserver_callbacks.py), so the
// whole editor <-> bridge <-> engine loop is testable without TD.
//
//   npm run mock-td              # ws://127.0.0.1:9980
//   TD_PORT=9981 npm run mock-td # alternate port (e.g. when real TD holds 9980)
//
// Implements: createOp/setPar/moveOp/connect/disconnect/deleteOp,
// describeOp (grouped params), thumbnail (animated), snapshot, listOpTypes,
// and pollDirty (rotates a "dirty" TOP so the push-refresh path is exercised).

const { WebSocketServer } = require('ws');

const PORT = process.env.TD_PORT ? Number(process.env.TD_PORT) : 9980;
const DEFAULT_NET = '/project1';

const CATALOG = {
  TOP: ['constantTOP', 'moviefileinTOP', 'noiseTOP', 'rampTOP', 'circleTOP', 'blurTOP',
        'levelTOP', 'transformTOP', 'compositeTOP', 'feedbackTOP', 'nullTOP', 'outTOP'],
  CHOP: ['constantCHOP', 'lfoCHOP', 'noiseCHOP', 'mathCHOP', 'patternCHOP', 'nullCHOP'],
  SOP: ['circleSOP', 'sphereSOP', 'boxSOP', 'gridSOP', 'noiseSOP', 'nullSOP'],
  DAT: ['textDAT', 'tableDAT', 'executeDAT', 'nullDAT'],
  MAT: ['constantMAT', 'phongMAT', 'pbrMAT'],
  COMP: ['containerCOMP', 'baseCOMP', 'geometryCOMP'],
};

const graph = { ops: {}, connections: [] };   // ops keyed by `${net}|${id}`
let dirtyRot = 0;

const family = (type) => (String(type).match(/(TOP|CHOP|SOP|DAT|MAT|COMP)$/) || [, 'TOP'])[1];
const key = (net, id) => `${net}|${id}`;

function uniqueId(net, id) {
  if (!graph.ops[key(net, id)]) return id;
  let i = 1, base = id.replace(/\d+$/, '');
  while (graph.ops[key(net, `${base}${i}`)]) i++;
  return `${base}${i}`;
}

function apply(cmd) {
  const net = cmd.network || DEFAULT_NET;
  switch (cmd.op) {
    case 'createOp': {
      const id = uniqueId(net, cmd.id);
      graph.ops[key(net, id)] = { id, net, type: cmd.type, family: family(cmd.type),
        x: cmd.x, y: cmd.y, pars: cmd.pars || {} };
      return { ok: true, id, path: `${net}/${id}`, family: family(cmd.type), opType: cmd.type };
    }
    case 'setPar': {
      const o = graph.ops[key(net, cmd.id)];
      if (!o) return { ok: false, error: `no op ${cmd.id}` };
      o.pars[cmd.par] = cmd.mode === 'expr' ? `=${cmd.value}` : cmd.value;
      return { ok: true };
    }
    case 'moveOp': {
      const o = graph.ops[key(net, cmd.id)];
      if (o) { o.x = cmd.x; o.y = cmd.y; }
      return { ok: true };
    }
    case 'connect':
      graph.connections.push({ net, from: cmd.from, to: cmd.to, inlet: cmd.inlet || 0 });
      return { ok: true };
    case 'disconnect':
      graph.connections = graph.connections.filter(
        (c) => !(c.net === net && c.from === cmd.from && c.to === cmd.to && c.inlet === (cmd.inlet || 0)));
      return { ok: true };
    case 'deleteOp':
      delete graph.ops[key(net, cmd.id)];
      graph.connections = graph.connections.filter(
        (c) => !(c.net === net && (c.from === cmd.id || c.to === cmd.id)));
      return { ok: true };
    default:
      return { ok: false, error: `unknown op ${cmd.op}` };
  }
}

// A grouped, typed schema exercising every inspector widget (incl. color/vector,
// expression mode).
function describe(cmd) {
  const net = cmd.network || DEFAULT_NET;
  const o = graph.ops[key(net, cmd.id)];
  const fam = o ? o.family : 'TOP';
  const P = (extra) => ({ mode: 'CONSTANT', expr: '', enabled: true, ...extra });
  return {
    family: fam, opType: o ? o.type : 'unknown', error: false, warning: false,
    pages: [
      { name: 'Parameters', pars: [
        P({ name: 'period', label: 'Period', type: 'number', value: 4, default: 1, min: 0, max: 16, members: ['period'] }),
        P({ name: 'color', label: 'Color', type: 'color',
            members: [{ name: 'colorr', value: 0.9, default: 0, min: 0, max: 1 },
                      { name: 'colorg', value: 0.4, default: 0, min: 0, max: 1 },
                      { name: 'colorb', value: 0.2, default: 0, min: 0, max: 1 }] }),
        P({ name: 't', label: 'Translate', type: 'vector',
            members: [{ name: 'tx', value: 0, default: 0, min: -1, max: 1 },
                      { name: 'ty', value: 0, default: 0, min: -1, max: 1 },
                      { name: 'tz', value: 0, default: 0, min: -1, max: 1 }] }),
        P({ name: 'type', label: 'Type', type: 'menu', value: 'sparse', default: 'sparse',
            menu: ['sparse', 'hermite', 'perlin'], menuLabels: ['Sparse', 'Hermite', 'Perlin'],
            members: ['type'] }),
        P({ name: 'mono', label: 'Monochrome', type: 'toggle', value: true, default: false, members: ['mono'] }),
        P({ name: 'reset', label: 'Reset', type: 'pulse', members: ['reset'] }),
      ] },
      { name: 'Common', pars: [
        P({ name: 'res', label: 'Resolution', type: 'vector',
            members: [{ name: 'resolutionw', value: 1280, default: 1280, min: 1, max: 3840 },
                      { name: 'resolutionh', value: 720, default: 720, min: 1, max: 2160 }] }),
      ] },
    ],
  };
}

function thumbnail(cmd) {
  const id = cmd.id;
  const t = (Date.now() / 400) % (Math.PI * 2);
  const hue = Math.floor((Date.now() / 20 + id.length * 40) % 360);
  const cx = 100 + Math.sin(t) * 50, cy = 75 + Math.cos(t * 1.3) * 30;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150">` +
    `<rect width="200" height="150" fill="hsl(${hue},45%,12%)"/>` +
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="34" fill="hsl(${hue},70%,55%)"/>` +
    `<text x="8" y="142" fill="#fff" font-family="monospace" font-size="12">${id}</text></svg>`;
  return { data: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), w: 200, h: 150 };
}

function snapshot(cmd) {
  const net = cmd.network || DEFAULT_NET;
  const ops = Object.values(graph.ops).filter((o) => o.net === net).map((o) => ({
    id: o.id, type: o.type, family: o.family, x: o.x, y: o.y, isCOMP: o.family === 'COMP',
    error: false, warning: false,
    inputs: graph.connections.filter((c) => c.net === net && c.to === o.id)
      .map((c) => ({ from: c.from, inlet: c.inlet })),
  }));
  return { network: net, ops };
}

// Rotate through the TOP ids so the editor's "refresh only dirty" path runs.
function pollDirty(cmd) {
  const net = cmd.network || DEFAULT_NET;
  const tops = Object.values(graph.ops).filter((o) => o.net === net && o.family === 'TOP').map((o) => o.id);
  if (!tops.length) return { dirty: [] };
  return { dirty: [tops[dirtyRot++ % tops.length]] };
}

const QUERIES = { describeOp: describe, thumbnail, snapshot, listOpTypes: () => ({ catalog: CATALOG }), pollDirty };

const wss = new WebSocketServer({ port: PORT });
console.log(`[mock-td] listening on ws://127.0.0.1:${PORT}`);

wss.on('connection', (ws) => {
  console.log('[mock-td] editor connected');
  ws.send(JSON.stringify({ kind: 'info', message: 'mock TD engine ready' }));

  ws.on('message', (buf) => {
    let cmd;
    try { cmd = JSON.parse(buf.toString()); }
    catch (e) { ws.send(JSON.stringify({ kind: 'error', message: 'bad json' })); return; }

    const q = QUERIES[cmd.op];
    if (q) {
      ws.send(JSON.stringify({ kind: 'ack', reqId: cmd.reqId, ok: true, ...q(cmd) }));
      return;
    }
    const res = apply(cmd);
    console.log(`[mock-td] ${cmd.op} ${cmd.id || cmd.from || ''} -> ${res.ok ? 'ok' : 'FAIL'}`);
    ws.send(JSON.stringify({ kind: 'ack', reqId: cmd.reqId, ...res }));
    if (res.ok && cmd.id) ws.send(JSON.stringify({ kind: 'cook', id: res.id || cmd.id, ms: 1 }));
  });

  ws.on('close', () => console.log('[mock-td] editor disconnected'));
});
