// Unit tests for the atlas tile packing (tools/atlas-pack.js), focused on the
// add/remove reflow that was reported broken. Verifies: correct grid, no
// overlapping tiles, all tiles in-bounds, aspect preserved, distinct cells, and
// that packing stays valid across a sequence of adds and removes.

const { packAtlas, rectsOverlap } = require('./atlas-pack.js');

let passed = 0, failed = 0;
const ok = (n, c, extra) => c ? (passed++, console.log('  ✓ ' + n)) : (failed++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : '')));

const ids = (n) => Array.from({ length: n }, (_, i) => 'n' + i);
const sq = (n) => ids(n).map((id) => ({ id, w: 256, h: 256 }));

// Validate a packed atlas: every id present, in-bounds, non-overlapping, and
// each tile inside a distinct grid cell.
function validate(sources, cell = 128) {
  const { atlasW, atlasH, cols, cells } = packAtlas(sources, cell);
  const rects = sources.map((s) => cells[s.id]);
  for (const s of sources) if (!cells[s.id]) return `missing ${s.id}`;
  for (const r of rects) {
    if (r[0] < -1e-6 || r[1] < -1e-6 || r[0] + r[2] > 1 + 1e-6 || r[1] + r[3] > 1 + 1e-6) return `out of bounds ${JSON.stringify(r)}`;
  }
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++)
      if (rectsOverlap(rects[i], rects[j])) return `overlap ${sources[i].id}/${sources[j].id}`;
  // each tile must sit within its index's grid cell
  for (let i = 0; i < sources.length; i++) {
    const col = i % cols, row = Math.floor(i / cols);
    const r = cells[sources[i].id];
    const cx0 = (col * cell) / atlasW, cy0 = (row * cell) / atlasH;
    const cxw = cell / atlasW, cyh = cell / atlasH;
    if (r[0] < cx0 - 1e-6 || r[1] < cy0 - 1e-6 || r[0] + r[2] > cx0 + cxw + 1e-6 || r[1] + r[3] > cy0 + cyh + 1e-6)
      return `${sources[i].id} escapes its cell`;
  }
  return null;
}

console.log('\ngrid dimensions');
{
  ok('1 op → 1×1', (() => { const p = packAtlas(sq(1)); return p.cols === 1 && p.rows === 1; })());
  ok('4 ops → 2×2', (() => { const p = packAtlas(sq(4)); return p.cols === 2 && p.rows === 2; })());
  ok('5 ops → 3×2', (() => { const p = packAtlas(sq(5)); return p.cols === 3 && p.rows === 2; })());
  ok('7 ops → 3×3', (() => { const p = packAtlas(sq(7)); return p.cols === 3 && p.rows === 3; })());
}

console.log('\nvalid packing for every count 1..16 (square + mixed aspects)');
{
  let allSq = true, allMixed = true;
  for (let n = 1; n <= 16; n++) {
    if (validate(sq(n))) { allSq = false; console.log('    square n=' + n + ': ' + validate(sq(n))); }
    const mixed = ids(n).map((id, i) => ({ id, w: [256, 1920, 200, 512][i % 4], h: [256, 1080, 400, 512][i % 4] }));
    if (validate(mixed)) { allMixed = false; console.log('    mixed n=' + n + ': ' + validate(mixed)); }
  }
  ok('square: no overlaps / in-bounds / distinct cells, n=1..16', allSq);
  ok('mixed aspect ratios: same, n=1..16', allMixed);
}

console.log('\naspect ratio preserved within the cell');
{
  const p = packAtlas([{ id: 'wide', w: 1920, h: 1080 }, { id: 'tall', w: 400, h: 800 }, { id: 'sq', w: 256, h: 256 }]);
  const ar = (r) => (r[2] * p.atlasW) / (r[3] * p.atlasH);
  ok('wide 16:9 tile keeps ~1.78', Math.abs(ar(p.cells.wide) - 1920 / 1080) < 1e-3, ar(p.cells.wide).toFixed(3));
  ok('tall 1:2 tile keeps ~0.5', Math.abs(ar(p.cells.tall) - 400 / 800) < 1e-3, ar(p.cells.tall).toFixed(3));
  ok('square tile keeps 1.0', Math.abs(ar(p.cells.sq) - 1) < 1e-3);
}

console.log('\nADD nodes: packing stays valid and every id keeps a tile');
{
  let good = true;
  let src = sq(3);
  for (const add of [1, 1, 2, 3]) {   // 3 → 4 → 5 → 7 → 10
    const before = src.map((s) => s.id);
    src = src.concat(ids(add).map((x, i) => ({ id: 'add' + src.length + '_' + i, w: 256, h: 256 })));
    const err = validate(src); if (err) { good = false; console.log('    after +' + add + ' (n=' + src.length + '): ' + err); }
    const p = packAtlas(src);
    for (const id of before) if (!p.cells[id]) { good = false; console.log('    lost tile ' + id); }
  }
  ok('valid + no lost tiles across a chain of adds', good);
}

console.log('\nREMOVE nodes: repack is valid, survivors distinct, removed id gone');
{
  let good = true;
  let src = sq(8);
  for (const removeIdx of [3, 0, 4]) {   // remove a middle, then first, then another
    const removed = src[removeIdx].id;
    src = src.filter((_, i) => i !== removeIdx);
    const err = validate(src); if (err) { good = false; console.log('    after removing ' + removed + ' (n=' + src.length + '): ' + err); }
    const p = packAtlas(src);
    if (p.cells[removed]) { good = false; console.log('    removed id still packed: ' + removed); }
  }
  ok('valid + removed ids dropped across a chain of removes', good);
}

console.log('\nADD then REMOVE sequence (the reported scenario)');
{
  let good = true;
  let src = sq(4);
  const ops = ['+2', '-1', '+3', '-4', '+1', '-2'];
  let counter = 100;
  for (const op of ops) {
    const k = Number(op.slice(1));
    if (op[0] === '+') src = src.concat(ids(k).map(() => ({ id: 's' + (counter++), w: 256, h: 256 })));
    else src = src.slice(0, Math.max(0, src.length - k));
    if (src.length === 0) { src = sq(1); }   // atlas needs ≥1 source
    const err = validate(src);
    if (err) { good = false; console.log('    ' + op + ' → n=' + src.length + ': ' + err); }
    // every surviving id must map to a unique cell rect
    const p = packAtlas(src);
    const seen = new Set();
    for (const s of src) { const k2 = p.cells[s.id].join(','); if (seen.has(k2)) { good = false; console.log('    ' + op + ': duplicate cell rect'); } seen.add(k2); }
  }
  ok('every step of add/remove packs validly with unique cells', good);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
