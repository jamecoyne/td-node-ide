// Automated atlas debugger. Talks to the running TouchDesigner WebServer DAT
// over the same WebSocket the editor uses, pushes the current callbacks, then
// queries `atlasDebug` — which samples the atlas at each cell center so we can
// tell TILING (distinct colors) from BLENDING (same color) without screenshots.
//
//   node tools/atlas-debug.js [host] [port]
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const HOST = process.argv[2] || '127.0.0.1';
const PORT = process.argv[3] || '9980';
const URL = `ws://${HOST}:${PORT}/`;
const CB = path.join(__dirname, '..', 'touchdesigner', 'webserver_callbacks.py');

function rpc(op, extra, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const reqId = Math.floor(Math.random() * 1e6);
    const timer = setTimeout(() => { try { ws.close(); } catch (_) {} reject(new Error(`${op} timeout`)); }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({ op, reqId, ...extra })));
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(d.toString()); } catch { return; }
      if (m.reqId !== reqId) return;                 // ignore engine-ready / other frames
      clearTimeout(timer); try { ws.close(); } catch (_) {} resolve(m);
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function retry(fn, n = 8, gapMs = 1000) {
  let last;
  for (let i = 0; i < n; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, gapMs)); }
  }
  throw last;
}

(async () => {
  const code = fs.readFileSync(CB, 'utf8');
  process.stdout.write(`→ pushing callbacks (${code.length} bytes) to ${URL}\n`);
  try {
    const p = await rpc('reloadCallbacks', { code });
    console.log('  reloadCallbacks:', p.ok ? `ok (${p.callbacksDAT || ''})` : `FAILED ${p.error}`);
  } catch (e) { console.log('  reloadCallbacks error:', e.message, '(will still try to query)'); }

  await new Promise((r) => setTimeout(r, 500));        // soft reload — no restart wait

  if (process.argv.includes('probe')) {
    const n = Number(process.argv[process.argv.indexOf('probe') + 1]) || 5;
    const r = await retry(() => rpc('atlasProbe', { n }));
    console.log(`\nEXPLICIT-BUILD calibration  atlas=${r.atlasW}x${r.atlasH}`);
    // Rects are top-origin (cy from top); TD op.sample(y=) is bottom-origin, so a
    // correctly-placed tile matches at atBot (= 1-cyf). That's the success case.
    let ok = 0;
    for (const a of r.result || []) {
      if (a.err) { console.log(`  ${a.id}: ERR ${a.err}`); continue; }
      const good = a.dBot < 0.1;
      if (good) ok++;
      console.log(`  ${a.id} color=${JSON.stringify(a.color)} rect=${JSON.stringify(a.rect)}  atBot=${JSON.stringify(a.atBot)}(d${a.dBot}) atTop=${JSON.stringify(a.atTop)}(d${a.dTop})  ${good ? '✅' : '❌'}`);
    }
    console.log(`\n${ok}/${(r.result || []).length} tiles land at their reported rect`);
    process.exit(0);
  }

  if (process.argv.includes('retile')) {
    // Drive the STATEFUL re-tile through a sequence of add/remove source sets and
    // check every tile still lands after each rebuild (the add/remove bug).
    const r = await retry(() => rpc('atlasRetile', {}));
    console.log('\nRE-TILE sequence (add/remove on the same composite):');
    let allOk = true;
    for (const s of r.steps || []) {
      const good = s.ok === s.total;
      if (!good) allOk = false;
      console.log(`  n=${s.n} atlas=${s.atlasW}x${s.atlasH}  ${s.ok}/${s.total} tiles correct  ${good ? '✅' : '❌'}`);
      for (const f of s.fails || []) console.log(`      ${f.id}: ${f.err || `want ${JSON.stringify(f.want)} got ${JSON.stringify(f.got)} (d${f.d})`}`);
    }
    console.log(allOk ? '\n✅ re-tile stable across add/remove' : '\n❌ re-tile BREAKS on add/remove (see steps above)');
    process.exit(allOk ? 0 : 1);
  }

  process.stdout.write('→ querying atlasDebug…\n');
  const res = await retry(() => rpc('atlasDebug', {}));
  if (res.ok === false) { console.log('atlasDebug error:', res.error); process.exit(1); }

  console.log('\n===== ATLAS DEBUG =====');
  console.log(`atlas ${res.atlasW}x${res.atlasH}  layout ${res.layoutW}x${res.layoutH}  inputs=${res.numInputs}`);
  if (res.srcMap) {
    console.log('id → preview-op path (inAtlas?):');
    for (const s of res.srcMap) console.log(`  ${s.inAtlas ? '✔' : '✗ DROPPED'}  ${s.id}  →  ${s.pt}`);
  }
  if (res.dupPaths && res.dupPaths.length) {
    console.log('⚠ DUPLICATE preview-op paths (collision → second id dropped/empty):');
    for (const d of res.dupPaths) console.log(`  ${d.a} and ${d.b} both → ${d.path}`);
  } else if (res.srcMap) {
    console.log('no duplicate preview-op paths');
  }
  console.log('inputs:', (res.inputs || []).map((i) => `${i.n}(${i.w}x${i.h})`).join(', '));
  console.log('layout pars:', JSON.stringify(res.pars));
  if (res.allPars) {
    console.log('ALL layout params:');
    for (const p of res.allPars) console.log(`  ${p.n} = ${JSON.stringify(p.v)}${p.menu ? '  menu=' + JSON.stringify(p.menu) : ''}`);
  }
  console.log('cell samples (center RGB per cell):');
  for (const s of res.cellSamples || []) console.log(`  cell ${s.cell} @${s.xy}  rgb=${s.rgb}`);
  if (res.detect) {
    console.log(`grid ${JSON.stringify(res.grid)} — detected fill order (source → best-matching cell):`);
    for (const d of res.detect) {
      if (d.err) { console.log(`  ${d.id}: ERR ${d.err}`); continue; }
      console.log(`  i=${d.i} ${d.id} rgb=${JSON.stringify(d.srcRGB)}  expect=${JSON.stringify(d.expectCell)}  topY→${JSON.stringify(d.bestTopY)}(d${d.dTop})  botY→${JSON.stringify(d.bestBotY)}(d${d.dBot})`);
    }
  }
  console.log(`color spread across cells: ${res.cellColorSpread}`);
  console.log(res.likelyTiling ? '✅ LIKELY TILING (cells differ)' : '❌ LIKELY BLENDING (cells look the same)');
  if (res.sampleErr) console.log('sampleErr:', res.sampleErr);
  process.exit(0);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
