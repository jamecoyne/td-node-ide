// Unit tests for the DSL → TD handoff (pure Node): DSL text → evaluate →
// planApply → apply commands to a faithful in-memory TD model → verify the
// engine state matches the DSL exactly. Exercises every step: create, update,
// param set (scalar + expression), wire, delete, unwire, rewire, prune-on-empty,
// sub-networks, idempotent re-apply, and command ordering.

const dsl = require('../src/renderer/dsl.js');
const { createModel } = require('./td-model.js');

const CAT = {
  TOP: ['noiseTOP', 'blurTOP', 'levelTOP', 'constantTOP', 'compositeTOP', 'nullTOP', 'outTOP'],
  CHOP: ['lfoCHOP', 'noiseCHOP'],
  COMP: ['baseCOMP', 'containerCOMP'],
};

let passed = 0, failed = 0;
const ok = (n, c, extra) => c ? (passed++, console.log('  ✓ ' + n)) : (failed++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : '')));

// Run the full handoff: evaluate DSL, plan against the model's current state,
// apply every command. Returns { graph, plan }.
function applyDSL(model, source) {
  const graph = dsl.evaluate(source, { catalog: CAT });
  const top = graph.network || '/project1';
  const nets = [...new Set([top, ...graph.nodes.map((n) => n.network || top)])];
  const existingByNet = {};
  for (const net of nets) existingByNet[net] = model.snapshot(net).ops;
  const plan = dsl.planApply(graph, existingByNet, { network: top });
  for (const c of plan) model.apply(c);
  return { graph, plan };
}

// Does the engine state match the evaluated graph exactly (ops + wires per net)?
function mismatch(model, graph) {
  const top = graph.network || '/project1';
  const nets = [...new Set([top, ...graph.nodes.map((n) => n.network || top)])];
  for (const net of nets) {
    const snap = model.snapshot(net);
    const want = graph.nodes.filter((n) => (n.network || top) === net);
    if (snap.ops.length !== want.length) return `op count in ${net}: engine ${snap.ops.length} vs dsl ${want.length}`;
    for (const n of want) {
      const o = snap.ops.find((x) => x.id === n.id);
      if (!o) return `missing op ${n.id}`;
      if (o.type !== n.type) return `type of ${n.id}: ${o.type} vs ${n.type}`;
    }
    const wantEdges = graph.edges.filter((e) => (e.network || top) === net).map((e) => `${e.from}>${e.to}@${e.inlet}`).sort();
    const gotEdges = [];
    for (const o of snap.ops) for (const inp of o.inputs) gotEdges.push(`${inp.from}>${o.id}@${inp.inlet}`);
    gotEdges.sort();
    if (JSON.stringify(wantEdges) !== JSON.stringify(gotEdges)) return `wires in ${net}: engine ${JSON.stringify(gotEdges)} vs dsl ${JSON.stringify(wantEdges)}`;
  }
  return null;
}

console.log('\ncreate: new ops, params, positions');
{
  const m = createModel();
  const { graph } = applyDSL(m, 'bg = noiseTOP({ period: 4 }).blurTOP({ size: 8 }).levelTOP({ gamma: 1.4 })');
  ok('handoff matches DSL', !mismatch(m, graph), mismatch(m, graph));
  ok('three ops created', m.snapshot().ops.length === 3);
  ok('scalar params applied', m.paramsOf('/project1', 'bg').gamma === 1.4);
  const noise = m.snapshot().ops.find((o) => o.type === 'noiseTOP');
  ok('upstream param applied', m.paramsOf('/project1', noise.id).period === 4);
}

console.log('\nconnect: single + multi-input wiring');
{
  const m = createModel();
  const { graph } = applyDSL(m, `
    a = constantTOP()
    b = noiseTOP()
    comp = [a, b].compositeTOP()
  `);
  ok('handoff matches DSL', !mismatch(m, graph), mismatch(m, graph));
  const comp = m.snapshot().ops.find((o) => o.id === 'comp');
  ok('inlet 0 = a', comp.inputs.some((i) => i.from === 'a' && i.inlet === 0));
  ok('inlet 1 = b', comp.inputs.some((i) => i.from === 'b' && i.inlet === 1));
}

console.log('\nexpression params (CHOP → parameter)');
{
  const m = createModel();
  applyDSL(m, `
    ramp = lfoCHOP({ frequency: 2 })
    tint = constantTOP({ color: [ramp[0], 0, 0] })
  `);
  ok('colorr is an expression', m.paramsOf('/project1', 'tint').colorr === '=op("ramp")[0]');
  ok('colorg is a constant', m.paramsOf('/project1', 'tint').colorg === 0);
}

console.log('\nidempotent re-apply: no duplicates, no spurious creates');
{
  const m = createModel();
  const src = 'bg = noiseTOP().blurTOP()\nbase = constantTOP()\ncomp = [base, bg].compositeTOP()';
  applyDSL(m, src);
  const before = m.snapshot().ops.length;
  const { graph, plan } = applyDSL(m, src);
  ok('op count unchanged', m.snapshot().ops.length === before, `${before} → ${m.snapshot().ops.length}`);
  ok('second apply creates nothing', !plan.some((c) => c.op === 'createOp'));
  ok('second apply deletes nothing', !plan.some((c) => c.op === 'deleteOp'));
  ok('still matches DSL', !mismatch(m, graph), mismatch(m, graph));
}

console.log('\ndelete: op removed from the DSL is deleted from the engine');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = noiseTOP()\nc = levelTOP()');
  ok('3 ops present', m.snapshot().ops.length === 3);
  const { graph, plan } = applyDSL(m, 'a = constantTOP()\nc = levelTOP()');   // dropped b
  ok('deleteOp issued for b', plan.some((c) => c.op === 'deleteOp' && c.id === 'b'));
  ok('b gone from engine', !m.snapshot().ops.some((o) => o.id === 'b'));
  ok('a and c remain', m.snapshot().ops.length === 2);
  ok('matches DSL', !mismatch(m, graph), mismatch(m, graph));
}

console.log('\nunwire: edge removed but nodes kept → inlet disconnected');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = a.blurTOP()');   // a → b
  ok('wired a → b', m.snapshot().ops.find((o) => o.id === 'b').inputs.length === 1);
  // keep both ops, drop the wire (b no longer built from a)
  const { graph, plan } = applyDSL(m, 'a = constantTOP()\nb = blurTOP()');
  ok('disconnect issued for b inlet 0', plan.some((c) => c.op === 'disconnect' && c.to === 'b' && c.inlet === 0));
  ok('b now has no inputs', m.snapshot().ops.find((o) => o.id === 'b').inputs.length === 0);
  ok('both ops still present', m.snapshot().ops.length === 2);
  ok('matches DSL', !mismatch(m, graph), mismatch(m, graph));
}

console.log('\nrewire: inlet source changed → replaced, not duplicated');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = noiseTOP()\nsink = a.levelTOP()');   // a → sink
  const { graph } = applyDSL(m, 'a = constantTOP()\nb = noiseTOP()\nsink = b.levelTOP()');   // now b → sink
  const sink = m.snapshot().ops.find((o) => o.id === 'sink');
  ok('exactly one input on sink', sink.inputs.length === 1, `${sink.inputs.length}`);
  ok('input is now b', sink.inputs[0] && sink.inputs[0].from === 'b');
  ok('matches DSL', !mismatch(m, graph), mismatch(m, graph));
}

console.log('\nprune on empty: clearing the DSL empties the top network');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = a.blurTOP()');
  ok('2 ops present', m.snapshot().ops.length === 2);
  applyDSL(m, '// nothing here\n');
  ok('top network emptied', m.snapshot().ops.length === 0);
}

console.log('\nsub-networks: COMP children land in the sub-net');
{
  const m = createModel();
  const { graph } = applyDSL(m, `
    grp = baseCOMP(() => {
      inner = constantTOP({ color: [1, 0, 0] })
      outp = inner.blurTOP()
    })
  `);
  ok('COMP at top level', m.snapshot('/project1').ops.some((o) => o.id === 'grp'));
  ok('children in sub-net', m.snapshot('/project1/grp').ops.length === 2);
  ok('sub-net wired', m.snapshot('/project1/grp').ops.find((o) => o.id === 'outp').inputs.length === 1);
  ok('matches DSL', !mismatch(m, graph), mismatch(m, graph));
}

console.log('\nno collateral: ops in an untouched network are left alone');
{
  const m = createModel();
  // seed a foreign network directly
  m.apply({ op: 'createOp', type: 'nullTOP', id: 'keep1', x: 0, y: 0, network: '/other' });
  applyDSL(m, 'a = constantTOP()');   // only touches /project1
  ok('foreign op untouched', m.snapshot('/other').ops.some((o) => o.id === 'keep1'));
  ok('project1 has a', m.snapshot('/project1').ops.some((o) => o.id === 'a'));
}

console.log('\ncommand ordering: create → connect → delete/disconnect');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = noiseTOP()\nsink = [a, b].compositeTOP()');
  const { plan } = applyDSL(m, 'a = constantTOP()\nsink = a.compositeTOP()');   // drop b, rewire sink
  const firstDelete = plan.findIndex((c) => c.op === 'deleteOp' || c.op === 'disconnect');
  const lastConnect = plan.map((c) => c.op).lastIndexOf('connect');
  const lastCreateOrMove = Math.max(plan.map((c) => c.op).lastIndexOf('createOp'), plan.map((c) => c.op).lastIndexOf('moveOp'));
  ok('creates/updates precede connects', lastCreateOrMove < lastConnect || lastConnect === -1);
  ok('deletes/disconnects come last', firstDelete === -1 || firstDelete > lastConnect);
}

console.log('\ndelete a node with wires: its wires go with it (no stray disconnect target)');
{
  const m = createModel();
  applyDSL(m, 'a = constantTOP()\nb = a.blurTOP()');   // a → b
  applyDSL(m, 'a = constantTOP()');                     // delete b
  ok('b removed', !m.snapshot().ops.some((o) => o.id === 'b'));
  ok('no dangling connections', m.snapshot().ops.every((o) => o.inputs.length === 0));
  ok('a survives', m.snapshot().ops.some((o) => o.id === 'a'));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
