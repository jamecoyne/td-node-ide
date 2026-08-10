// Pure mirror of the atlas tile-packing math in
// touchdesigner/webserver_callbacks.py :: _atlas_build_srcs. Kept in sync with
// it so the packing can be unit-tested and visualized in Node (see
// tools/test-atlas.js and tools/atlas-visual.html) — the layout that breaks
// after add/remove lives here.
//
// sources: [{ id, w, h }]  (w/h = source pixel dimensions; default square)
// returns: { atlasW, atlasH, cols, rows, cell, cells: { id: [x, y, w, h] } }
// where each cell rect is a fraction of the atlas, top-left origin.

const round6 = (v) => Math.round(v * 1e6) / 1e6;

function packAtlas(sources, cell = 128) {
  const n = Math.max(1, sources.length);
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const atlasW = cols * cell, atlasH = rows * cell;
  const cells = {};
  sources.forEach((s, i) => {
    const col = i % cols, row = Math.floor(i / cols);
    const sw = s.w || 1, sh = s.h || 1;
    const ar = sh ? sw / sh : 1;
    const [cw, ch] = ar >= 1 ? [cell, cell / ar] : [cell * ar, cell];
    const cx = col * cell + (cell - cw) / 2;
    const cy = row * cell + (cell - ch) / 2;
    cells[s.id] = [round6(cx / atlasW), round6(cy / atlasH), round6(cw / atlasW), round6(ch / atlasH)];
  });
  return { atlasW, atlasH, cols, rows, cell, cells };
}

// Do two fractional rects [x,y,w,h] overlap (with a small epsilon)?
function rectsOverlap(a, b, eps = 1e-6) {
  return a[0] < b[0] + b[2] - eps && b[0] < a[0] + a[2] - eps
      && a[1] < b[1] + b[3] - eps && b[1] < a[1] + a[3] - eps;
}

module.exports = { packAtlas, rectsOverlap, round6 };
