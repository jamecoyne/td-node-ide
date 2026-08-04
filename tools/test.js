// Headless integration test: TDBridge <-> mock TD engine.
// Boots the mock on an ephemeral port, drives the bridge, asserts protocol
// behaviour. Run: node tools/test.js   (or: npm test)

const { spawn } = require('child_process');
const path = require('path');
const TDBridge = require('../src/bridge/td-bridge.js');

const PORT = 9987;
let passed = 0, failed = 0;
function ok(name, cond) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.log('  ✗ ' + name)); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mock = spawn('node', [path.join(__dirname, 'mock-td-server.js')],
    { env: { ...process.env, TD_PORT: String(PORT) }, stdio: 'ignore' });
  await wait(600);

  try {
    const b = new TDBridge();

    console.log('\nconnect + query verbs');
    const conn = await b.connect({ transport: 'ws', host: '127.0.0.1', port: PORT });
    ok('connects over ws', conn.ok === true);
    const cat = await b.send({ op: 'listOpTypes' });
    ok('listOpTypes returns a catalog', cat.ok && cat.catalog && Array.isArray(cat.catalog.TOP));

    console.log('\nmutations + mirror');
    const c1 = await b.send({ op: 'createOp', type: 'noiseTOP', id: 'noise1', x: 10, y: 20, pars: {} });
    ok('createOp ack ok', c1.ok === true);
    ok('mirror has the node', !!b.getState().ops.noise1);
    await b.send({ op: 'createOp', type: 'blurTOP', id: 'blur1', x: 10, y: 120, pars: {} });
    await b.send({ op: 'connect', from: 'noise1', to: 'blur1', inlet: 0 });
    ok('mirror has the connection', b.getState().connections.length === 1);

    console.log('\nquery verbs do not touch the mirror');
    const before = JSON.stringify(b.getState());
    const d = await b.send({ op: 'describeOp', id: 'noise1' });
    ok('describeOp returns grouped pages', d.ok && d.pages.some((p) => p.pars.some((x) => x.type === 'color')));
    ok('describeOp exposes expression mode field', d.pages[0].pars.every((x) => 'mode' in x));
    const t = await b.send({ op: 'thumbnail', id: 'noise1' });
    ok('thumbnail returns a data url', t.ok && /^data:image\//.test(t.data));
    ok('mirror unchanged by queries', before === JSON.stringify(b.getState()));

    console.log('\nsnapshot reflects the network');
    const snap = await b.send({ op: 'snapshot' });
    ok('snapshot lists both ops', snap.ok && snap.ops.length === 2);
    const blur = snap.ops.find((o) => o.id === 'blur1');
    ok('snapshot carries input wiring', blur && blur.inputs.length === 1 && blur.inputs[0].from === 'noise1');

    console.log('\nexpression mode');
    const e = await b.send({ op: 'setPar', id: 'noise1', par: 'period', value: 'absTime.seconds', mode: 'expr' });
    ok('setPar expr ok', e.ok === true);

    console.log('\npollDirty (push-refresh path)');
    const pd = await b.send({ op: 'pollDirty' });
    ok('pollDirty returns a dirty list', pd.ok && Array.isArray(pd.dirty));

    console.log('\nreconnect is snapshot-driven (no double-create)');
    b.disconnect(); await wait(200);
    await b.connect({ transport: 'ws', host: '127.0.0.1', port: PORT });
    const snap2 = await b.send({ op: 'snapshot' });
    ok('reconnect snapshot still has exactly 2 ops', snap2.ok && snap2.ops.length === 2);

    console.log('\nlatency measured');
    ok('bridge recorded a latency', typeof b.latencyMs === 'number');

    b.disconnect();
  } finally {
    mock.kill();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
