// ---------------------------------------------------------------------------
// TD Node IDE — renderer
// Canvas node editor. Every mutation mirrors to TouchDesigner via
// window.td.command(...). Works offline (stub) and hydrates from a live TD.
// ---------------------------------------------------------------------------

const canvas = document.getElementById('graph');
const ctx = canvas.getContext('2d');

// Offline defaults: label + seed params. Family/inlets are derived generically,
// so operators NOT listed here still work once TD sends its catalog.
const OP_DEFS = {
  constantTOP:    { pars: { colorr: 1, colorg: 1, colorb: 1, alpha: 1 } },
  moviefileinTOP: { pars: { file: '', play: 1 } },
  noiseTOP:       { pars: { period: 4, amp: 1 } },
  blurTOP:        { pars: { size: 8 } },
  levelTOP:       { pars: { brightness: 1, gamma: 1 } },
  compositeTOP:   { pars: { operand: 'over' } },
  lfoCHOP:        { pars: { frequency: 1, amplitude: 1 } },
  mathCHOP:       { pars: { gain: 1, offset: 0 } },
  sphereSOP:      { pars: { radius: 1 } },
  noiseSOP:       { pars: { amp: 1, period: 1 } },
};
const FAMILY_COLOR = { TOP: '#9D4EDD', CHOP: '#06D6A0', SOP: '#00BBF9',
                       POP: '#3A0CA3', DAT: '#FF006E', MAT: '#FEE440', COMP: '#c9a227' };
// Known multi-input operators → inlet count (fallback is 1).
const MULTI_IN = { compositeTOP: 4, overTOP: 2, addTOP: 2, multiplyTOP: 2, crossTOP: 3,
                   switchTOP: 8, mathCHOP: 2, mergeCHOP: 8, mergeSOP: 8, switchCHOP: 8 };

const familyOf = (type) => (String(type).match(/(TOP|CHOP|SOP|POP|DAT|MAT|COMP)$/) || [, 'TOP'])[1];
const labelOf  = (type) => String(type).replace(/(TOP|CHOP|SOP|POP|DAT|MAT|COMP)$/, '') || type;
// Ops that produce a visual preview: TOPs (images) and COMPs (rendered panels).
const previewable = (n) => n && (n.family === 'TOP' || n.family === 'COMP');

// ---- Graph model ----------------------------------------------------------
const nodes = new Map();   // id -> { id, type, family, x, y, pars, inlets, schema, thumb, error, warning }
let edges = [];            // { from, to, inlet }
let nextId = 1;
const selected = new Set();
let selectedEdge = null;   // a wire clicked for deletion
let catalog = null;        // { TOP:[...], ... } from TD, else built from OP_DEFS

// current network path + breadcrumb stack
let network = '/project1';
const netStack = [];       // [{ path, label }]

// ---- View transform -------------------------------------------------------
const view = { x: 0, y: 0, scale: 1 };
let drag = null;
let spaceDown = false;
let viewAnim = null;
const NODE_W = 140, NODE_H = 92, HEADER_H = 26;

// ===========================================================================
//  Engine command wrapper — injects the current network path
// ===========================================================================
async function cmd(command) {
  const withNet = command.op === 'listOpTypes' ? command : { network, ...command };
  try {
    const res = await window.td.command(withNet);
    if (res && res.ok === false && res.error && res.transport !== 'stub') {
      log(`${command.op} failed: ${res.error}`, true);
    }
    return res || { ok: false };
  } catch (err) {
    log(`${command.op} error: ${err.message}`, true);
    return { ok: false, error: err.message };
  }
}

// ===========================================================================
//  Low-level model+engine mutations (used by both user actions and undo)
// ===========================================================================
function mCreate(spec, sendEngine) {
  const n = {
    id: spec.id, type: spec.type, family: spec.family || familyOf(spec.type),
    x: spec.x, y: spec.y, pars: { ...(spec.pars || {}) },
    inlets: spec.inlets || MULTI_IN[spec.type] || 1,
    schema: null, thumb: null, error: !!spec.error, warning: !!spec.warning,
  };
  nodes.set(n.id, n);
  if (sendEngine) {
    cmd({ op: 'createOp', type: n.type, id: n.id, x: n.x, y: n.y, pars: n.pars })
      .then((r) => { if (r && r.ok && r.id && r.id !== n.id) rekey(n.id, r.id); });
  }
  return n;
}
function mRemove(id, sendEngine) {
  const n = nodes.get(id);
  if (!n) return null;
  const removedEdges = edges.filter((e) => e.from === id || e.to === id);
  edges = edges.filter((e) => e.from !== id && e.to !== id);
  nodes.delete(id);
  selected.delete(id);
  if (sendEngine) cmd({ op: 'deleteOp', id });
  return { node: n, edges: removedEdges };
}
function mConnect(e, sendEngine) {
  if (e.from === e.to) return;
  if (edges.some((x) => x.from === e.from && x.to === e.to && x.inlet === e.inlet)) return;
  edges.push({ ...e });
  if (sendEngine) cmd({ op: 'connect', from: e.from, to: e.to, inlet: e.inlet });
}
function mDisconnect(e, sendEngine) {
  edges = edges.filter((x) => !(x.from === e.from && x.to === e.to && x.inlet === e.inlet));
  if (sendEngine) cmd({ op: 'disconnect', from: e.from, to: e.to, inlet: e.inlet });
}
function mMove(id, x, y, sendEngine) {
  const n = nodes.get(id); if (!n) return;
  n.x = x; n.y = y;
  if (sendEngine) cmd({ op: 'moveOp', id, x, y });
}
function mSetPar(id, par, value, mode, sendEngine) {
  const n = nodes.get(id); if (!n) return;
  n.pars[par] = value;
  if (sendEngine) cmd({ op: 'setPar', id, par, value, mode });
}

// When TD auto-renames an op on create, adopt the real name everywhere.
function rekey(oldId, newId) {
  const n = nodes.get(oldId); if (!n || oldId === newId) return;
  nodes.delete(oldId); n.id = newId; nodes.set(newId, n);
  edges.forEach((e) => { if (e.from === oldId) e.from = newId; if (e.to === oldId) e.to = newId; });
  if (selected.has(oldId)) { selected.delete(oldId); selected.add(newId); }
  log(`renamed ${oldId} → ${newId} (TD)`);
  draw();
}

// ===========================================================================
//  Undo / redo — every user action is a reversible transaction
// ===========================================================================
const undoStack = [], redoStack = [];
function commit(action) { action.do(); undoStack.push(action); redoStack.length = 0; }
function undo() {
  const a = undoStack.pop(); if (!a) return;
  a.undo(); redoStack.push(a); refreshInspector(); draw();
  log(`undo ${a.label}`);
}
function redo() {
  const a = redoStack.pop(); if (!a) return;
  a.do(); undoStack.push(a); refreshInspector(); draw();
  log(`redo ${a.label}`);
}

// ---- User actions (built on the mutations above) --------------------------
function addNode(type, wx, wy) {
  const id = `${labelOf(type)}${nextId++}`;
  const spec = { id, type, x: wx - NODE_W / 2, y: wy - NODE_H / 2, pars: { ...(OP_DEFS[type]?.pars || {}) } };
  commit({
    label: `add ${type}`,
    do: () => { mCreate(spec, true); selectOnly(id); draw(); },
    undo: () => { mRemove(id, true); },
  });
  return id;
}
function deleteSelection() {
  const ids = [...selected];
  if (!ids.length) return;
  const backup = ids.map((id) => nodes.get(id)).filter(Boolean)
    .map((n) => ({ ...n, pars: { ...n.pars } }));
  const backupEdges = edges.filter((e) => selected.has(e.from) || selected.has(e.to)).map((e) => ({ ...e }));
  commit({
    label: `delete ${ids.length}`,
    do: () => { ids.forEach((id) => mRemove(id, true)); selected.clear(); refreshInspector(); draw(); },
    undo: () => {
      backup.forEach((n) => mCreate(n, true));
      backupEdges.forEach((e) => mConnect(e, true));
      draw();
    },
  });
}
function userConnect(from, to, inlet) {
  const e = { from, to, inlet };
  if (edges.some((x) => x.from === from && x.to === to && x.inlet === inlet)) return;
  commit({ label: 'connect', do: () => { mConnect(e, true); draw(); }, undo: () => { mDisconnect(e, true); draw(); } });
}
function userDisconnect(e) {
  const edge = { from: e.from, to: e.to, inlet: e.inlet };
  commit({ label: 'disconnect', do: () => { mDisconnect(edge, true); draw(); }, undo: () => { mConnect(edge, true); draw(); } });
}
function userMove(moves) { // [{id, from:{x,y}, to:{x,y}}]
  if (!moves.length) return;
  commit({
    label: `move ${moves.length}`,
    do: () => { moves.forEach((m) => mMove(m.id, m.to.x, m.to.y, true)); draw(); },
    undo: () => { moves.forEach((m) => mMove(m.id, m.from.x, m.from.y, true)); draw(); },
  });
}
function userSetPar(id, par, value, mode) {
  const n = nodes.get(id); if (!n) return;
  const prev = n.pars[par];
  commit({
    label: `par ${par}`,
    do: () => mSetPar(id, par, value, mode, true),
    undo: () => mSetPar(id, par, prev, mode, true),
  });
}

// ---- Clipboard ------------------------------------------------------------
let clipboard = null;
function copySelection() {
  if (!selected.size) return;
  const ns = [...selected].map((id) => nodes.get(id)).filter(Boolean);
  const es = edges.filter((e) => selected.has(e.from) && selected.has(e.to));
  clipboard = { nodes: ns.map((n) => ({ ...n, pars: { ...n.pars } })), edges: es.map((e) => ({ ...e })) };
  log(`copied ${ns.length}`);
}
function paste() {
  if (!clipboard || !clipboard.nodes.length) return;
  const map = {}; const created = [];
  const specs = clipboard.nodes.map((n) => {
    const id = `${labelOf(n.type)}${nextId++}`;
    map[n.id] = id;
    return { ...n, id, x: n.x + 30, y: n.y + 30, pars: { ...n.pars } };
  });
  const newEdges = clipboard.edges.map((e) => ({ from: map[e.from], to: map[e.to], inlet: e.inlet }));
  commit({
    label: `paste ${specs.length}`,
    do: () => {
      specs.forEach((s) => { mCreate(s, true); created.push(s.id); });
      newEdges.forEach((e) => mConnect(e, true));
      selected.clear(); specs.forEach((s) => selected.add(s.id));
      refreshInspector(); draw();
    },
    undo: () => { specs.forEach((s) => mRemove(s.id, true)); draw(); },
  });
}

// ===========================================================================
//  Selection helpers
// ===========================================================================
function selectOnly(id) { selected.clear(); if (id) selected.add(id); refreshInspector(); }
function toggleSel(id) { selected.has(id) ? selected.delete(id) : selected.add(id); refreshInspector(); }
function refreshInspector() {
  const id = selected.size === 1 ? [...selected][0] : null;
  const n = id ? nodes.get(id) : null;
  updateViewer(n);
  if (!n) {
    document.getElementById('inspector-body').innerHTML =
      `<div class="empty">${selected.size ? selected.size + ' selected' : 'No node selected'}</div>`;
    return;
  }
  renderInspector(n);
  ensureSchema(n);
}

// ===========================================================================
//  Coordinates + hit testing
// ===========================================================================
const toWorldX = (sx) => (sx - view.x) / view.scale;
const toWorldY = (sy) => (sy - view.y) / view.scale;

function hitNode(wx, wy) {
  const arr = [...nodes.values()];
  for (let i = arr.length - 1; i >= 0; i--) {
    const n = arr[i];
    if (wx >= n.x && wx <= n.x + NODE_W && wy >= n.y && wy <= n.y + NODE_H) return n;
  }
  return null;
}

function segDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - x1) * dx + (py - y1) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
function hitWire(wx, wy) {
  const tol = 6 / view.scale;
  let best = null, bestD = tol;
  for (const e of edges) {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!a || !b) continue;
    const ac = { x: a.x + NODE_W / 2, y: a.y + NODE_H / 2 }, bc = { x: b.x + NODE_W / 2, y: b.y + NODE_H / 2 };
    const p = borderPoint(a, bc.x, bc.y), q = borderPoint(b, ac.x, ac.y);
    const d = segDist(wx, wy, p.x, p.y, q.x, q.y);
    if (d < bestD) { bestD = d; best = e; }
  }
  return best;
}

// ---- Camera: smooth tween of {x, y, scale} -------------------------------
function cancelViewAnim() { if (viewAnim) { cancelAnimationFrame(viewAnim); viewAnim = null; } }
function ringActive(now) {
  for (const n of nodes.values()) if (n._focusAt && now - n._focusAt < 700) return true;
  return false;
}
function animateTo(target, tweenMs = 340) {
  cancelViewAnim();
  const start = { x: view.x, y: view.y, scale: view.scale };
  const t0 = performance.now();
  const ease = (t) => 1 - Math.pow(1 - t, 3);   // easeOutCubic
  const step = () => {
    const now = performance.now();
    const k = ease(Math.min(1, (now - t0) / tweenMs));
    view.x = start.x + (target.x - start.x) * k;
    view.y = start.y + (target.y - start.y) * k;
    view.scale = start.scale + (target.scale - start.scale) * k;
    draw();
    // keep drawing until the tween AND any focus ring have finished
    if (k < 1 || ringActive(now)) viewAnim = requestAnimationFrame(step); else viewAnim = null;
  };
  viewAnim = requestAnimationFrame(step);
}
function applyView(target, animate) {
  if (animate) animateTo(target);
  else { cancelViewAnim(); Object.assign(view, target); draw(); }
}

// Frame nodes (all, or a subset) into the viewport.
function fitView(subset, opts = {}) {
  const list = subset && subset.length ? subset.filter(Boolean) : [...nodes.values()];
  if (!list.length) return;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const n of list) {
    minx = Math.min(minx, n.x); miny = Math.min(miny, n.y);
    maxx = Math.max(maxx, n.x + NODE_W); maxy = Math.max(maxy, n.y + NODE_H);
  }
  const pad = 60, W = canvas.clientWidth, H = canvas.clientHeight;
  const gw = maxx - minx + pad * 2, gh = maxy - miny + pad * 2;
  const scale = Math.min(2.5, Math.max(0.15, Math.min(W / gw, H / gh)));
  applyView({ scale, x: W / 2 - (minx + (maxx - minx) / 2) * scale, y: H / 2 - (miny + (maxy - miny) / 2) * scale }, opts.animate);
}

// Center + zoom the view on one node (used when selecting an op in the DSL).
function focusNode(id, opts = {}) {
  const n = nodes.get(id); if (!n) return;
  const scale = opts.scale != null ? opts.scale : Math.min(1.4, Math.max(view.scale, 0.9));
  const target = { scale, x: canvas.clientWidth / 2 - (n.x + NODE_W / 2) * scale, y: canvas.clientHeight / 2 - (n.y + NODE_H / 2) * scale };
  n._focusAt = performance.now();               // brief highlight ring
  applyView(target, opts.animate !== false);    // animate unless told otherwise
}

// ===========================================================================
//  Drawing
// ===========================================================================
function resize() {
  const wrap = document.getElementById('canvas-wrap');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = wrap.clientWidth * dpr;
  canvas.height = wrap.clientHeight * dpr;
  canvas.style.width = wrap.clientWidth + 'px';
  canvas.style.height = wrap.clientHeight + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
window.addEventListener('resize', resize);

function draw() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  drawGrid(w, h);

  ctx.save();
  ctx.translate(view.x, view.y);
  ctx.scale(view.scale, view.scale);

  for (const e of edges) {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!a || !b) continue;
    drawArrow(a, b, e === selectedEdge ? '#ffffff' : (FAMILY_COLOR[a.family] || '#888888'), e === selectedEdge);
  }
  for (const n of nodes.values()) drawNode(n);
  ctx.restore();

  // marquee (screen space)
  if (drag && drag.kind === 'box') {
    ctx.save();
    ctx.strokeStyle = '#ffffff'; ctx.fillStyle = 'rgba(255,255,255,.08)';
    ctx.lineWidth = 1;
    const x = Math.min(drag.sx, drag.cx), y = Math.min(drag.sy, drag.cy);
    const bw = Math.abs(drag.cx - drag.sx), bh = Math.abs(drag.cy - drag.sy);
    ctx.fillRect(x, y, bw, bh); ctx.strokeRect(x, y, bw, bh);
    ctx.restore();
  }
}

function drawGrid(w, h) {
  const step = 26 * view.scale;
  if (step < 6) return;
  ctx.strokeStyle = '#242424'; ctx.lineWidth = 1;
  const ox = view.x % step, oy = view.y % step;
  ctx.beginPath();
  for (let x = ox; x < w; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
  for (let y = oy; y < h; y += step) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
  ctx.stroke();
}

// Point on a node's border along the ray toward (tx, ty).
function borderPoint(n, tx, ty) {
  const cx = n.x + NODE_W / 2, cy = n.y + NODE_H / 2;
  const dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const sx = dx ? (NODE_W / 2) / Math.abs(dx) : Infinity;
  const sy = dy ? (NODE_H / 2) / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}
// Straight arrow from node a to node b, colored by the source op's family.
function drawArrow(a, b, color, sel) {
  const ac = { x: a.x + NODE_W / 2, y: a.y + NODE_H / 2 };
  const bc = { x: b.x + NODE_W / 2, y: b.y + NODE_H / 2 };
  const p = borderPoint(a, bc.x, bc.y);
  const q = borderPoint(b, ac.x, ac.y);
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = sel ? 3 : 2;
  ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
  const ang = Math.atan2(q.y - p.y, q.x - p.x), L = sel ? 12 : 10, spread = 0.5;
  ctx.beginPath();
  ctx.moveTo(q.x, q.y);
  ctx.lineTo(q.x - L * Math.cos(ang - spread), q.y - L * Math.sin(ang - spread));
  ctx.lineTo(q.x - L * Math.cos(ang + spread), q.y - L * Math.sin(ang + spread));
  ctx.closePath(); ctx.fill();
}

function drawNode(n) {
  const color = FAMILY_COLOR[n.family] || '#9d4edd';
  const isSel = selected.has(n.id);

  ctx.fillStyle = '#262626';
  ctx.strokeStyle = isSel ? '#ffffff' : '#333333';
  ctx.lineWidth = isSel ? 2 : 1;
  ctx.fillRect(n.x, n.y, NODE_W, NODE_H); ctx.strokeRect(n.x, n.y, NODE_W, NODE_H);   // square corners

  // preview area
  const px = n.x + 1, py = n.y + HEADER_H, pw = NODE_W - 2, ph = NODE_H - HEADER_H - 1;
  ctx.save(); ctx.beginPath(); ctx.rect(px, py, pw, ph); ctx.clip();
  if (previewable(n) && n.thumb && n.thumb.complete) drawImageCover(n.thumb, px, py, pw, ph);
  else {
    ctx.fillStyle = '#141414'; ctx.fillRect(px, py, pw, ph);
    ctx.fillStyle = '#333333'; ctx.font = '10px -apple-system, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(previewable(n) ? (n.family === 'COMP' ? 'panel' : 'no signal') : n.family, px + pw / 2, py + ph / 2);
    ctx.textAlign = 'left';
  }
  ctx.restore();

  ctx.fillStyle = color; ctx.fillRect(n.x, n.y, 6, HEADER_H);

  ctx.fillStyle = '#dddddd'; ctx.font = '600 12px -apple-system, sans-serif';
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillText(labelOf(n.type), n.x + 14, n.y + HEADER_H / 2);
  ctx.fillStyle = '#888888'; ctx.font = '10px -apple-system, sans-serif'; ctx.textAlign = 'right';
  ctx.fillText(n.id, n.x + NODE_W - 8, n.y + HEADER_H / 2);
  ctx.textAlign = 'left';

  // error / warning badge
  if (n.error || n.warning) {
    ctx.beginPath(); ctx.arc(n.x + NODE_W - 6, n.y + 6, 4, 0, Math.PI * 2);
    ctx.fillStyle = n.error ? '#d1493f' : '#e0a92b'; ctx.fill();
  }
  // COMP affordance
  if (n.family === 'COMP') {
    ctx.fillStyle = color; ctx.font = '9px -apple-system'; ctx.textAlign = 'center';
    ctx.fillText('⤵ dbl-click', n.x + NODE_W / 2, n.y + NODE_H - 8); ctx.textAlign = 'left';
  }

  // transient focus ring (from DSL selection)
  if (n._focusAt) {
    const t = (performance.now() - n._focusAt) / 700;
    if (t < 1) {
      const pad = 4 + t * 12;
      ctx.save();
      ctx.strokeStyle = `rgba(255,255,255,${(1 - t) * 0.9})`;
      ctx.lineWidth = 2 + (1 - t) * 3;
      ctx.strokeRect(n.x - pad, n.y - pad, NODE_W + pad * 2, NODE_H + pad * 2);   // square ring
      ctx.restore();
    } else { n._focusAt = 0; }
  }
}

function drawImageCover(img, x, y, w, h) {
  const ir = img.width / img.height, rr = w / h;
  let sw, sh, sx, sy;
  if (ir > rr) { sh = img.height; sw = sh * rr; sx = (img.width - sw) / 2; sy = 0; }
  else { sw = img.width; sh = sw / rr; sx = 0; sy = (img.height - sh) / 2; }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}
// ===========================================================================
//  Inspector (parameters, groups, expression mode)
// ===========================================================================
async function ensureSchema(n) {
  if (n.schema || n._schemaPending) return;
  n._schemaPending = true;
  const res = await cmd({ op: 'describeOp', id: n.id });
  n._schemaPending = false;
  if (res && res.ok && Array.isArray(res.pages)) {
    n.schema = res.pages; n.error = !!res.error; n.warning = !!res.warning;
    if (selected.has(n.id) && selected.size === 1) renderInspector(n);
    draw();
  }
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function renderInspector(n) {
  const body = document.getElementById('inspector-body');
  const src = n.schema ? 'live' : (n._schemaPending ? 'loading…' : 'defaults');
  let html = `<div class="node-head">${esc(labelOf(n.type))}</div>
    <div class="node-sub">${esc(n.type)} · ${esc(n.id)} · <span class="src">${src}</span></div>`;
  if (n.schema) {
    n.schema.forEach((page, i) => {
      html += `<details class="page" ${i === 0 ? 'open' : ''}><summary>${esc(page.name)}</summary>`;
      for (const p of page.pars) html += parRow(p);
      html += `</details>`;
    });
  } else {
    for (const [par, val] of Object.entries(n.pars))
      html += parRow({ name: par, label: par, type: 'number', value: val, members: [par] });
  }
  html += `<button class="btn" id="deleteBtn" style="margin-top:10px">Delete node</button>`;
  body.innerHTML = html;
  wireInspector(n, body);
}

function numControl(name, value, min, max, int, role) {
  const hasRange = Number.isFinite(min) && Number.isFinite(max) && max > min &&
                   Math.abs(min) < 1e6 && Math.abs(max) < 1e6;
  const step = int ? 1 : (hasRange ? (max - min) / 200 : 'any');
  let c = `<div class="numrow" data-member="${esc(name)}">`;
  if (hasRange) c += `<input type="range" data-role="${role}range" min="${min}" max="${max}" step="${step}" value="${value}"/>`;
  c += `<input type="number" data-role="${role}" step="${step}" value="${value}"/></div>`;
  return c;
}

function parRow(p) {
  const label = esc(p.label || p.name);
  const dis = p.enabled === false ? 'disabled' : '';
  const exprMode = p.mode === 'EXPRESSION';
  const exprToggle = (p.type === 'number' || p.type === 'vector' || p.type === 'string')
    ? `<span class="expr-toggle ${exprMode ? 'on' : ''}" data-role="exprtoggle" title="expression mode">ƒ</span>` : '';
  let control = '';
  if (exprMode) {
    control = `<input type="text" class="expr" data-role="expr" value="${esc(p.expr || p.value || '')}" ${dis}/>`;
  } else {
    switch (p.type) {
      case 'toggle':
        control = `<input type="checkbox" data-role="val" ${p.value ? 'checked' : ''} ${dis}/>`; break;
      case 'menu':
        control = `<select data-role="val" ${dis}>` + (p.menu || []).map((m, i) =>
          `<option value="${esc(m)}" ${m === p.value ? 'selected' : ''}>${esc((p.menuLabels || [])[i] || m)}</option>`).join('') + `</select>`; break;
      case 'pulse':
        control = `<button class="btn pulse" data-role="pulse" ${dis}>pulse</button>`; break;
      case 'color':
        control = `<div class="vecrow">` + p.members.map((m) =>
          numControl(m.name, m.value, m.min, m.max, false, 'val')).join('') + `</div>`; break;
      case 'vector':
        control = `<div class="vecrow">` + p.members.map((m) =>
          numControl(m.name, m.value, m.min, m.max, false, 'val')).join('') + `</div>`; break;
      case 'number':
        control = numControl(p.members ? p.members[0] : p.name, p.value, p.min, p.max, p.int, 'val'); break;
      default:
        control = `<input type="text" data-role="val" value="${esc(p.value ?? '')}" ${dis}/>`;
    }
  }
  return `<div class="par-row" data-par="${esc(p.name)}" data-type="${p.type}" data-mode="${p.mode || 'CONSTANT'}">
    <label>${label} ${exprToggle}</label>${control}</div>`;
}

function wireInspector(n, body) {
  body.querySelectorAll('.par-row').forEach((row) => {
    const par = row.dataset.par, type = row.dataset.type;

    // expression-mode toggle → re-fetch describe after switching
    const et = row.querySelector('[data-role="exprtoggle"]');
    if (et) et.addEventListener('click', () => {
      const nowExpr = !row.querySelector('[data-role="expr"]');
      if (nowExpr) userSetPar(n.id, par, String(n.pars[par] ?? 0), 'expr');
      else userSetPar(n.id, par, n.pars[par] ?? 0, undefined);
      n.schema = null; ensureSchema(n);
    });

    const expr = row.querySelector('[data-role="expr"]');
    if (expr) { expr.addEventListener('change', () => userSetPar(n.id, par, expr.value, 'expr')); return; }

    if (type === 'pulse') { row.querySelector('[data-role="pulse"]').addEventListener('click', () => userSetPar(n.id, par, 1)); return; }
    if (type === 'toggle') { const v = row.querySelector('[data-role="val"]'); v.addEventListener('change', () => userSetPar(n.id, par, v.checked ? 1 : 0)); return; }
    if (type === 'menu') { const v = row.querySelector('[data-role="val"]'); v.addEventListener('change', () => userSetPar(n.id, par, v.value)); return; }

    if (type === 'vector' || type === 'color') {
      row.querySelectorAll('.numrow').forEach((nr) => bindNumber(nr, n, nr.dataset.member));
      return;
    }
    if (type === 'number') {
      const member = row.querySelector('.numrow').dataset.member;
      bindNumber(row.querySelector('.numrow'), n, member);
      return;
    }
    const v = row.querySelector('[data-role="val"]');
    if (v) v.addEventListener('change', () => userSetPar(n.id, v ? par : par, v.value));
  });
  const del = body.querySelector('#deleteBtn');
  if (del) del.addEventListener('click', () => { selectOnly(n.id); deleteSelection(); });
}

function bindNumber(numrow, n, member) {
  const num = numrow.querySelector('[data-role="val"]');
  const range = numrow.querySelector('[data-role="valrange"]');
  const toNum = (v) => (v === '' ? 0 : parseFloat(v));
  if (range) range.addEventListener('input', () => { num.value = range.value; userSetPar(n.id, member, toNum(range.value)); });
  if (num) num.addEventListener('change', () => { if (range) range.value = num.value; userSetPar(n.id, member, toNum(num.value)); });
}

// ===========================================================================
//  Viewer pane (full-res preview of the selected TOP)
// ===========================================================================
const viewerEl = document.getElementById('viewer');
const viewerCanvas = document.getElementById('viewer-canvas');
const vctx = viewerCanvas.getContext('2d');
let viewerNodeId = null;
function updateViewer(n) {
  viewerNodeId = previewable(n) ? n.id : null;
  viewerEl.classList.toggle('hidden', !viewerNodeId);
  paintViewer();
}
function paintViewer() {
  const n = viewerNodeId ? nodes.get(viewerNodeId) : null;
  const W = viewerCanvas.width, H = viewerCanvas.height;
  vctx.clearRect(0, 0, W, H);
  if (n && n.thumb && n.thumb.complete) {
    const ir = n.thumb.width / n.thumb.height, rr = W / H;
    let dw = W, dh = H;
    if (ir > rr) dh = W / ir; else dw = H * ir;
    vctx.drawImage(n.thumb, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else { vctx.fillStyle = '#141414'; vctx.fillRect(0, 0, W, H); }
}

// ===========================================================================
//  Mouse / keyboard
// ===========================================================================
canvas.addEventListener('mousedown', (ev) => {
  cancelViewAnim();   // manual interaction wins over an in-flight camera tween
  const wx = toWorldX(ev.offsetX), wy = toWorldY(ev.offsetY);
  if (spaceDown || ev.button === 1) { drag = { kind: 'pan', sx: ev.offsetX, sy: ev.offsetY, ox: view.x, oy: view.y }; return; }

  const n = hitNode(wx, wy);
  if (n) {
    selectedEdge = null;
    if (ev.shiftKey) toggleSel(n.id);
    else if (!selected.has(n.id)) selectOnly(n.id);
    // start moving whatever is selected
    const startPos = {};
    selected.forEach((id) => { const m = nodes.get(id); startPos[id] = { x: m.x, y: m.y }; });
    drag = { kind: 'node', anchor: n.id, dx: wx - n.x, dy: wy - n.y, startPos, moved: false };
    draw();
    return;
  }
  // no node — maybe a wire
  const wire = hitWire(wx, wy);
  if (wire) { selectedEdge = wire; selectOnly(null); draw(); return; }

  selectedEdge = null;
  if (!ev.shiftKey) selectOnly(null);
  drag = { kind: 'box', sx: ev.offsetX, sy: ev.offsetY, cx: ev.offsetX, cy: ev.offsetY };
});

window.addEventListener('mousemove', (ev) => {
  if (!drag) return;
  const rect = canvas.getBoundingClientRect();
  const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
  const wx = toWorldX(sx), wy = toWorldY(sy);

  if (drag.kind === 'pan') { view.x = drag.ox + (sx - drag.sx); view.y = drag.oy + (sy - drag.sy); draw(); }
  else if (drag.kind === 'node') {
    const anchor = nodes.get(drag.anchor);
    const nx = wx - drag.dx, ny = wy - drag.dy;
    const ddx = nx - anchor.x, ddy = ny - anchor.y;
    selected.forEach((id) => { const m = nodes.get(id); m.x += ddx; m.y += ddy; });
    drag.moved = true; draw();
  } else if (drag.kind === 'box') { drag.cx = sx; drag.cy = sy; draw(); }
});

window.addEventListener('mouseup', (ev) => {
  if (!drag) return;
  if (drag.kind === 'node' && drag.moved) {
    const moves = [];
    selected.forEach((id) => {
      const n = nodes.get(id); const from = drag.startPos[id];
      if (from && (from.x !== n.x || from.y !== n.y)) moves.push({ id, from, to: { x: n.x, y: n.y } });
    });
    // reset to pre-move (commit's do() re-applies) to keep undo consistent
    moves.forEach((m) => { const n = nodes.get(m.id); n.x = m.from.x; n.y = m.from.y; });
    userMove(moves);
  } else if (drag.kind === 'box') {
    const x0 = Math.min(drag.sx, drag.cx), y0 = Math.min(drag.sy, drag.cy);
    const x1 = Math.max(drag.sx, drag.cx), y1 = Math.max(drag.sy, drag.cy);
    if (!ev.shiftKey) selected.clear();
    for (const n of nodes.values()) {
      const cx = view.x + (n.x + NODE_W / 2) * view.scale, cy = view.y + (n.y + NODE_H / 2) * view.scale;
      if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) selected.add(n.id);
    }
    refreshInspector();
  }
  drag = null; draw();
});

canvas.addEventListener('dblclick', (ev) => {
  const n = hitNode(toWorldX(ev.offsetX), toWorldY(ev.offsetY));
  if (n && n.family === 'COMP') enterNetwork(n.id);
});

canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  cancelViewAnim();
  const factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
  const ns = Math.min(2.5, Math.max(0.3, view.scale * factor));
  view.x = ev.offsetX - (ev.offsetX - view.x) * (ns / view.scale);
  view.y = ev.offsetY - (ev.offsetY - view.y) * (ns / view.scale);
  view.scale = ns; draw();
}, { passive: false });

let mouse = { x: 200, y: 150 };
canvas.addEventListener('mousemove', (ev) => { mouse = { x: ev.offsetX, y: ev.offsetY }; });

window.addEventListener('keydown', (e) => {
  if (dslOpen) return;   // code mode: node-editor shortcuts are disabled
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (e.code === 'Space' && !typing) spaceDown = true;
  const mod = e.metaKey || e.ctrlKey;

  if (!searchOpen && e.key === 'Tab' && !typing) { e.preventDefault(); openSearch(); return; }
  if (typing) return;

  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'c') { copySelection(); return; }
  if (mod && e.key.toLowerCase() === 'v') { paste(); return; }
  if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); copySelection(); paste(); return; }
  if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selected.clear(); nodes.forEach((n) => selected.add(n.id)); refreshInspector(); draw(); return; }
  if (e.key === 'f' || e.key === 'F') { fitView(selected.size ? [...selected].map((id) => nodes.get(id)) : null, { animate: true }); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (selectedEdge) { const w = selectedEdge; selectedEdge = null; userDisconnect(w); return; }
    deleteSelection(); return;
  }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') spaceDown = false; });

// ---- Hold Esc to pan/zoom the graph (works over the DSL overlay). Supports
//      macOS trackpad pinch-zoom and two-finger pan. ------------------------
const panOverlay = document.getElementById('pan-overlay');
let escHeld = false, escPan = null;
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !escHeld) { escHeld = true; panOverlay.classList.remove('hidden'); }
}, true);
window.addEventListener('keyup', (e) => {
  if (e.key === 'Escape') { escHeld = false; escPan = null; panOverlay.classList.add('hidden'); panOverlay.classList.remove('grabbing'); }
}, true);
panOverlay.addEventListener('mousedown', (e) => {
  escPan = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
  panOverlay.classList.add('grabbing'); cancelViewAnim(); e.preventDefault();
});
window.addEventListener('mousemove', (e) => {
  if (!escPan) return;
  view.x = escPan.ox + (e.clientX - escPan.sx);
  view.y = escPan.oy + (e.clientY - escPan.sy);
  draw();
});
window.addEventListener('mouseup', () => { if (escPan) { escPan = null; panOverlay.classList.remove('grabbing'); } });
// Two-finger scroll (or wheel) zooms toward the cursor; click-drag pans.
panOverlay.addEventListener('wheel', (e) => {
  e.preventDefault();
  cancelViewAnim();
  const rect = canvas.getBoundingClientRect();
  const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
  const d = e.ctrlKey ? e.deltaY * 2 : e.deltaY;   // trackpad pinch sends small deltas
  const factor = Math.max(0.5, Math.min(1.9, Math.pow(1.006, -d)));   // faster zoom
  const ns = Math.min(2.5, Math.max(0.12, view.scale * factor));
  view.x = cx - (cx - view.x) * (ns / view.scale);
  view.y = cy - (cy - view.y) * (ns / view.scale);
  view.scale = ns;
  draw();
}, { passive: false });

// ===========================================================================
//  Operator search menu (Tab)
// ===========================================================================
const searchOverlay = document.getElementById('searchOverlay');
const searchInput = document.getElementById('searchInput');
const searchResults = document.getElementById('searchResults');
let searchOpen = false, searchSel = 0, searchList = [];

function allTypes() {
  const c = catalog || buildCatalogFromDefs();
  return Object.entries(c).flatMap(([fam, types]) => types.map((t) => ({ type: t, fam })));
}
function openSearch() {
  searchOpen = true; searchSel = 0;
  searchOverlay.classList.remove('hidden');
  searchInput.value = ''; renderSearch(''); searchInput.focus();
}
function closeSearch() { searchOpen = false; searchOverlay.classList.add('hidden'); }
function renderSearch(q) {
  const ql = q.toLowerCase();
  searchList = allTypes().filter((o) => o.type.toLowerCase().includes(ql)).slice(0, 40);
  if (searchSel >= searchList.length) searchSel = 0;
  searchResults.innerHTML = searchList.map((o, i) =>
    `<div class="sr ${i === searchSel ? 'sel' : ''}" data-i="${i}">
      <span class="fam" style="color:${FAMILY_COLOR[o.fam] || '#aaa'}">${o.fam}</span> ${esc(o.type)}</div>`).join('')
    || `<div class="sr empty">no match</div>`;
}
searchInput.addEventListener('input', () => renderSearch(searchInput.value));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSearch(); return; }
  if (e.key === 'ArrowDown') { searchSel = Math.min(searchList.length - 1, searchSel + 1); renderSearch(searchInput.value); e.preventDefault(); }
  if (e.key === 'ArrowUp') { searchSel = Math.max(0, searchSel - 1); renderSearch(searchInput.value); e.preventDefault(); }
  if (e.key === 'Enter') { commitSearch(); }
});
searchResults.addEventListener('click', (e) => {
  const el = e.target.closest('.sr[data-i]'); if (!el) return;
  searchSel = +el.dataset.i; commitSearch();
});
function commitSearch() {
  const pick = searchList[searchSel]; if (!pick) return closeSearch();
  addNode(pick.type, toWorldX(mouse.x), toWorldY(mouse.y));
  closeSearch();
}

// ===========================================================================
//  Palette (built from catalog / OP_DEFS)
// ===========================================================================
function buildCatalogFromDefs() {
  const c = {};
  Object.keys(OP_DEFS).forEach((t) => { const f = familyOf(t); (c[f] = c[f] || []).push(t); });
  return c;
}
function buildPalette(cat) {
  catalog = cat;
  const list = document.getElementById('palette-list');
  list.innerHTML = '';
  for (const [fam, types] of Object.entries(cat)) {
    const g = document.createElement('div');
    g.className = 'palette-group'; g.dataset.family = fam; g.textContent = fam;
    g.style.color = FAMILY_COLOR[fam] || '#888888';
    list.appendChild(g);
    types.forEach((t) => {
      const b = document.createElement('button');
      b.className = 'op-btn'; b.dataset.type = t; b.textContent = labelOf(t);
      b.addEventListener('click', () => {
        const cx = toWorldX(canvas.clientWidth / 2), cy = toWorldY(canvas.clientHeight / 2);
        addNode(t, cx + (Math.random() * 40 - 20), cy + (Math.random() * 40 - 20));
      });
      list.appendChild(b);
    });
  }
}

// ===========================================================================
//  Network navigation (sub-networks)
// ===========================================================================
function renderBreadcrumb() {
  const el = document.getElementById('breadcrumb');
  const parts = network.split('/').filter(Boolean);
  let acc = '';
  el.innerHTML = parts.map((p, i) => {
    acc += '/' + p;
    return `<span class="crumb" data-path="${acc}">${esc(p)}</span>`;
  }).join('<span class="sep">/</span>');
  el.querySelectorAll('.crumb').forEach((c) => c.addEventListener('click', () => gotoNetwork(c.dataset.path)));
}
async function enterNetwork(compId) { await gotoNetwork(`${network}/${compId}`); }
async function gotoNetwork(path) {
  network = path; renderBreadcrumb();
  nodes.clear(); edges = []; selected.clear(); undoStack.length = 0; redoStack.length = 0;
  refreshInspector(); draw();
  if (wsConnected) { const snap = await cmd({ op: 'snapshot' }); if (snap.ok) hydrate(snap); }
}

// ===========================================================================
//  Hydrate from / push to the engine
// ===========================================================================
function hydrate(snap, opts = {}) {
  const prevView = { ...view };
  const prevSel = new Set(selected);
  nodes.clear(); edges = []; selected.clear();
  for (const o of snap.ops) {
    const inlets = Math.max(MULTI_IN[o.type] || 1, ...(o.inputs || []).map((i) => i.inlet + 1), 1);
    mCreate({ id: o.id, type: o.type, family: o.family, x: o.x, y: o.y,
      inlets, error: o.error, warning: o.warning }, false);
  }
  for (const o of snap.ops) for (const inp of (o.inputs || [])) mConnect({ from: inp.from, to: o.id, inlet: inp.inlet }, false);
  bumpNextId();
  undoStack.length = 0; redoStack.length = 0;
  if (opts.preserveSelection) prevSel.forEach((id) => { if (nodes.has(id)) selected.add(id); });
  refreshInspector();
  if (opts.preserveView) { Object.assign(view, prevView); draw(); } else fitView();
  if (!opts.quiet) log(`hydrated ${snap.ops.length} ops from ${snap.network}`);
}
function bumpNextId() {
  let max = 0;
  nodes.forEach((n) => { const m = /(\d+)$/.exec(n.id); if (m) max = Math.max(max, +m[1]); });
  nextId = max + 1;
}
function pushGraphToEngine() {
  let k = 0;
  nodes.forEach((n) => { cmd({ op: 'createOp', type: n.type, id: n.id, x: n.x, y: n.y, pars: n.pars }); k++; });
  edges.forEach((e) => cmd({ op: 'connect', from: e.from, to: e.to, inlet: e.inlet }));
  if (k) log(`pushed ${k} local ops to TD`);
}

// ===========================================================================
//  Save / load / new
// ===========================================================================
function serialize() {
  return { version: 1, network,
    nodes: [...nodes.values()].map((n) => ({ id: n.id, type: n.type, family: n.family, x: n.x, y: n.y, pars: n.pars, inlets: n.inlets })),
    edges };
}
function saveGraph() {
  const blob = new Blob([JSON.stringify(serialize(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'graph.tdide.json'; a.click();
  URL.revokeObjectURL(a.href); log('saved graph.tdide.json');
}
function loadGraph(obj) {
  nodes.clear(); edges = []; selected.clear(); undoStack.length = 0; redoStack.length = 0;
  (obj.nodes || []).forEach((n) => mCreate(n, false));
  (obj.edges || []).forEach((e) => mConnect(e, false));
  bumpNextId(); refreshInspector(); fitView();
  log(`loaded ${(obj.nodes || []).length} nodes`);
  if (wsConnected) pushGraphToEngine();
}
function newGraph() {
  nodes.clear(); edges = []; selected.clear(); undoStack.length = 0; redoStack.length = 0; nextId = 1;
  refreshInspector(); draw(); log('new graph');
}
document.getElementById('fileInput').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  const r = new FileReader();
  r.onload = () => { try { loadGraph(JSON.parse(r.result)); } catch (err) { log('load failed: ' + err.message, true); } };
  r.readAsText(f); e.target.value = '';
});
function fitGraph() { fitView(selected.size ? [...selected].map((id) => nodes.get(id)) : null, { animate: true }); }

// File / View actions come from the native macOS menu.
if (window.appMenu) window.appMenu.onAction((action) => {
  if (action === 'new') newGraph();
  else if (action === 'open') document.getElementById('fileInput').click();
  else if (action === 'save') saveGraph();
  else if (action === 'fit') fitGraph();
  else if (action === 'pull') dslPull();
  else if (action === 'prune') dslApply(true);
});

// ===========================================================================
//  Settings (host / port / target)
// ===========================================================================
const cfg = { host: '127.0.0.1', port: 9980, target: '/project1' };
const settingsOverlay = document.getElementById('settingsOverlay');
function openSettings() {
  document.getElementById('cfgHost').value = cfg.host;
  document.getElementById('cfgPort').value = cfg.port;
  document.getElementById('cfgTarget').value = cfg.target;
  settingsOverlay.classList.remove('hidden');
}
document.getElementById('cfgCancel').addEventListener('click', () => settingsOverlay.classList.add('hidden'));
document.getElementById('cfgSave').addEventListener('click', () => {
  cfg.host = document.getElementById('cfgHost').value.trim() || '127.0.0.1';
  cfg.port = +document.getElementById('cfgPort').value || 9980;
  cfg.target = document.getElementById('cfgTarget').value.trim() || '/project1';
  network = cfg.target; renderBreadcrumb();
  settingsOverlay.classList.add('hidden');
  log(`settings: ${cfg.host}:${cfg.port} ${cfg.target}`);
});

// ===========================================================================
//  Engine connection
// ===========================================================================
const statusEl = document.getElementById('status');
const statusText = document.getElementById('statusText');
const latencyEl = document.getElementById('latency');
let wsConnected = false;

// The status pill IS the connection control: click to connect / disconnect.
async function connectEngine() {
  statusText.textContent = 'connecting…';
  const res = await window.td.connect({ transport: 'ws', host: cfg.host, port: cfg.port });
  if (res && res.ok) log(`connected → ${res.url || res.transport}`);
  else log(`connect failed → ${res && res.error} (retrying…)`, true);
}
async function disconnectEngine() { await window.td.disconnect(); log('disconnected'); }

// The status badge opens a small engine menu: Reload / Settings / Disconnect.
const statusMenu = document.getElementById('statusMenu');
function closeStatusMenu() { statusMenu.classList.add('hidden'); }
statusEl.addEventListener('click', (e) => {
  e.stopPropagation();
  if (statusMenu.classList.contains('hidden')) {
    document.getElementById('menuToggle').textContent = wsConnected ? 'Disconnect' : 'Connect';
    statusMenu.classList.remove('hidden');
  } else closeStatusMenu();
});
statusMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  closeStatusMenu();
  const act = b.dataset.act;
  if (act === 'reload') refreshFromTD();
  else if (act === 'settings') openSettings();
  else if (act === 'toggle') (wsConnected ? disconnectEngine() : connectEngine());
});
document.addEventListener('click', (e) => { if (!statusMenu.contains(e.target) && !statusEl.contains(e.target)) closeStatusMenu(); });

window.td.onStatus((s) => {
  const was = wsConnected;
  wsConnected = !!s.connected && s.transport === 'ws';
  statusEl.classList.toggle('connected', !!s.connected);
  statusText.textContent = s.connected ? `${s.transport} · ${s.host}:${s.port} · live`
    : (s.error ? `disconnected (${s.error})` : 'disconnected');
  latencyEl.textContent = (wsConnected && s.latencyMs != null) ? `${s.latencyMs}ms` : '';
  statusEl.title = wsConnected ? 'Click to disconnect the engine' : 'Click to connect the engine';
  if (wsConnected && !was) onConnected();
});

async function onConnected() {
  network = cfg.target; renderBreadcrumb();
  const cat = await cmd({ op: 'listOpTypes' });
  if (cat && cat.ok && cat.catalog) buildPalette(cat.catalog);
  const snap = await cmd({ op: 'snapshot' });
  if (snap && snap.ok && snap.ops && snap.ops.length) hydrate(snap);
  else { log('TD network empty — pushing local graph'); pushGraphToEngine(); }
}

window.td.onEvent((evt) => {
  switch (evt.kind) {
    case 'ack':     if (evt.transport === 'stub') break; log(`ack ${evt.command?.op || ''}`.trim()); break;
    case 'info':    log(evt.message); break;
    case 'error':   log(evt.message, true); break;
    case 'cook':    break;
    case 'latency': latencyEl.textContent = `${evt.ms}ms`; break;
    case 'external-change': scheduleAutoRefresh(); break;
    default:        if (evt.message) log(evt.message);
  }
});

// ===========================================================================
//  Live TOP thumbnails (push-dirty when available, else poll all)
// ===========================================================================
// Live thumbnails stream automatically whenever the engine is connected.
let liveOn = false, liveTimer = null;
const THUMB_MS = 400;
function setLive(on) {
  liveOn = on;
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  if (on) { tickThumbs(); liveTimer = setInterval(tickThumbs, THUMB_MS); }
}
async function tickThumbs() {
  if (!wsConnected) return;
  const dirtyRes = await cmd({ op: 'pollDirty' });
  let ids;
  if (dirtyRes && dirtyRes.ok && Array.isArray(dirtyRes.dirty)) ids = dirtyRes.dirty;   // push mode
  else ids = [...nodes.values()].filter(previewable).map((n) => n.id);     // poll all previewable
  // always keep the viewer's node fresh
  if (viewerNodeId && !ids.includes(viewerNodeId)) ids = [...ids, viewerNodeId];
  for (const id of ids) fetchThumb(id);
}
function fetchThumb(id) {
  const n = nodes.get(id); if (!n || !previewable(n) || n._thumbPending) return;
  n._thumbPending = true;
  cmd({ op: 'thumbnail', id }).then((res) => {
    n._thumbPending = false;
    if (res && res.ok && res.data) {
      const img = new Image();
      img.onload = () => { n.thumb = img; n._thumbErr = false; draw(); if (id === viewerNodeId) paintViewer(); };
      img.onerror = () => { if (!n._thumbErr) { n._thumbErr = true; log(`thumbnail ${id} failed to decode`, true); } };
      img.src = res.data;
    } else if (res && res.error && !n._thumbErr) { n._thumbErr = true; log(`thumbnail ${id}: ${res.error}`, true); }
  }).catch(() => { n._thumbPending = false; });
}

// ===========================================================================
//  Refresh from TD (pick up changes Claude made to the live patch)
// ===========================================================================
async function refreshFromTD(opts = {}) {
  if (!wsConnected) { if (!opts.quiet) log('not connected to TD', true); return; }
  const snap = await cmd({ op: 'snapshot' });
  if (snap && snap.ok) { hydrate(snap, opts); if (liveOn) tickThumbs(); }
  else if (!opts.quiet) log('refresh failed: ' + (snap && snap.error), true);
}

// Auto-refresh when Claude's MCP tools mutate the live patch (debounced so a
// burst of tool calls collapses into one refresh; keeps view + selection).
let extRefreshTimer = null;
function scheduleAutoRefresh() {
  if (!wsConnected) return;
  clearTimeout(extRefreshTimer);
  extRefreshTimer = setTimeout(() => {
    log('patch changed by Claude — refreshed');
    refreshFromTD({ preserveView: true, preserveSelection: true, quiet: true });
  }, 400);
}

// ===========================================================================
//  DSL apply / pull  (source ⇄ graph handled by the Monaco panel below)
// ===========================================================================
async function applyDSLGraph(graph, opts = {}) {
  if (!graph) return;
  if (!wsConnected) { applyDSLLocal(graph); return; }
  const snap = await cmd({ op: 'snapshot' });
  const existing = new Map((((snap && snap.ops) || [])).map((o) => [o.id, o]));
  const wanted = new Set(graph.nodes.map((n) => n.id));
  for (const n of graph.nodes) {
    if (existing.has(n.id)) await cmd({ op: 'moveOp', id: n.id, x: n.x, y: n.y });
    else await cmd({ op: 'createOp', type: n.type, id: n.id, x: n.x, y: n.y });
    for (const [par, val] of Object.entries(n.pars || {})) {
      if (val && val.__expr !== undefined) await cmd({ op: 'setPar', id: n.id, par, value: val.__expr, mode: 'expr' });
      else await cmd({ op: 'setPar', id: n.id, par, value: val });
    }
  }
  for (const e of graph.edges) await cmd({ op: 'connect', from: e.from, to: e.to, inlet: e.inlet });
  if (opts.prune) for (const id of existing.keys()) if (!wanted.has(id)) await cmd({ op: 'deleteOp', id });
  await refreshFromTD({ preserveView: true, quiet: true });
  log(`applied DSL → TD: ${graph.nodes.length} ops, ${graph.edges.length} wires${opts.prune ? ' (pruned)' : ''}`);
}

function applyDSLLocal(graph) {
  nodes.clear(); edges = []; selected.clear(); undoStack.length = 0; redoStack.length = 0;
  for (const n of graph.nodes) {
    const pars = {};
    for (const [k, v] of Object.entries(n.pars || {})) pars[k] = (v && v.__expr !== undefined) ? ('=' + v.__expr) : v;
    mCreate({ id: n.id, type: n.type, family: n.family, x: n.x, y: n.y, inlets: n.inlets, pars }, false);
  }
  for (const e of graph.edges) mConnect(e, false);
  bumpNextId(); refreshInspector(); fitView();
  log(`applied DSL locally: ${graph.nodes.length} ops (offline — connect to push to TD)`);
}

function localPars(pars) {
  const o = {};
  for (const [k, v] of Object.entries(pars || {})) o[k] = (typeof v === 'string' && v.startsWith('=')) ? { __expr: v.slice(1) } : v;
  return o;
}
function graphFromEditor() {
  return { network,
    nodes: [...nodes.values()].map((n) => ({ id: n.id, type: n.type, family: n.family, x: Math.round(n.x), y: Math.round(n.y), pars: localPars(n.pars) })),
    edges: edges.map((e) => ({ ...e })) };
}
// withParams: fetch each op's schema and keep only non-default / expression params.
async function graphFromTD(withParams) {
  const snap = await cmd({ op: 'snapshot' });
  if (!snap || !snap.ok) return null;
  const nodes = snap.ops.map((o) => ({ id: o.id, type: o.type, family: o.family, x: Math.round(o.x), y: Math.round(o.y), pars: {} }));
  if (withParams) {
    for (const n of nodes) {
      const d = await cmd({ op: 'describeOp', id: n.id });
      if (d && d.ok && Array.isArray(d.pages)) n.pars = window.TDDSL.parsFromSchema(d.pages);
    }
  }
  return { network: snap.network, nodes,
    edges: snap.ops.flatMap((o) => (o.inputs || []).map((inp) => ({ from: inp.from, to: o.id, inlet: inp.inlet }))) };
}

// ===========================================================================
//  Embedded Claude Code terminal
// ===========================================================================
const dock = document.getElementById('claude-dock');
const workspace = document.getElementById('workspace');
const claudeBtn = document.getElementById('claudeBtn');
let xterm = null, fitAddon = null, termStarted = false, claudeOpen = false;

function claudeAvailable() { return typeof Terminal !== 'undefined' && !!window.term; }

function setClaudeStatus(s) {
  const el = document.getElementById('claudeStatus');
  const map = { running: ['● running', '#3fb950'], exited: ['○ exited', '#888888'], error: ['● error', '#d1493f'], launching: ['◐ launching…', '#e0a92b'] };
  const [t, c] = map[s] || ['', ''];
  el.textContent = t; el.style.color = c;
}
function initTerm() {
  if (xterm || !claudeAvailable()) return;
  xterm = new Terminal({
    fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12, cursorBlink: true,
    theme: { background: '#141414', foreground: '#dddddd', cursor: '#ffffff', selectionBackground: '#333333' },
  });
  fitAddon = new FitAddon.FitAddon();
  xterm.loadAddon(fitAddon);
  xterm.open(document.getElementById('term'));
  fitAddon.fit();
  xterm.onData((d) => window.term.input(d));
  window.term.onData((d) => xterm.write(d));
  window.term.onExit((code) => { xterm.write(`\r\n\x1b[33m[claude exited: ${code}]\x1b[0m\r\n`); termStarted = false; setClaudeStatus('exited'); });
}
function sendTermResize() { if (xterm && window.term) window.term.resize(xterm.cols, xterm.rows); }
async function startTerm() {
  if (termStarted || !claudeAvailable()) return;
  setClaudeStatus('launching');
  const res = await window.term.start({ host: cfg.host, port: cfg.port, network: cfg.target, cols: xterm.cols, rows: xterm.rows });
  if (res && res.ok) { termStarted = true; setClaudeStatus('running'); log(`Claude Code launched — MCP td-node-ide → ${cfg.host}:${cfg.port} ${cfg.target}`); }
  else { setClaudeStatus('error'); xterm.write(`\r\n\x1b[31m${(res && res.error) || 'failed to launch'}\x1b[0m\r\n`); log('claude launch failed: ' + (res && res.error), true); }
}
function toggleClaude(force) {
  claudeOpen = force !== undefined ? force : !claudeOpen;
  // Claude is a right sidebar that sits ALONGSIDE the DSL editor (which stays
  // open); the DSL overlay shrinks to make room.
  dock.classList.toggle('hidden', !claudeOpen);
  workspace.classList.toggle('claude-open', claudeOpen);
  claudeBtn.textContent = claudeOpen ? 'Claude ◂' : 'Claude ▸';
  claudeBtn.classList.toggle('on', claudeOpen);
  resize();
  if (dslEditor) requestAnimationFrame(() => dslEditor.layout());
  if (claudeOpen) {
    if (!claudeAvailable()) { log('embedded terminal unavailable (node-pty / xterm not loaded)', true); return; }
    initTerm();
    requestAnimationFrame(() => { fitAddon.fit(); sendTermResize(); startTerm(); xterm.focus(); });
  }
}
claudeBtn.addEventListener('click', () => toggleClaude());
document.getElementById('claudeClose').addEventListener('click', () => toggleClaude(false));
document.getElementById('claudeRefresh').addEventListener('click', () => refreshFromTD());
window.addEventListener('resize', () => { if (claudeOpen && fitAddon) { fitAddon.fit(); sendTermResize(); } });

// ===========================================================================
//  Graph DSL panel (Monaco)
// ===========================================================================
const dslDock = document.getElementById('dsl-dock');
let dslOpen = false, dslEditor = null, monacoLoading = null;

// The DSL editor is the primary surface — open by default, with the node editor
// behind it as a passive background (code mode). Opening Claude swaps it out.
function enterCodeMode() {
  if (dslOpen) return;
  dslOpen = true;
  dslDock.classList.remove('hidden');
  workspace.classList.add('code-mode');
  resize();
  openDSLEditor();
}
function exitCodeMode() {
  dslOpen = false;
  dslDock.classList.add('hidden');
  workspace.classList.remove('code-mode');
  resize();
}

function loadMonaco() {
  if (window.monaco) return Promise.resolve(window.monaco);
  if (monacoLoading) return monacoLoading;
  monacoLoading = new Promise((resolve, reject) => {
    window.MonacoEnvironment = { getWorkerUrl: () => 'vendor/monaco/vs/base/worker/workerMain.js' };
    const s = document.createElement('script');
    s.src = 'vendor/monaco/vs/loader.js';
    s.onload = () => {
      window.require.config({ paths: { vs: 'vendor/monaco/vs' } });
      window.require(['vs/editor/editor.main'], () => resolve(window.monaco));
    };
    s.onerror = () => reject(new Error('monaco loader failed to load'));
    document.head.appendChild(s);
  });
  return monacoLoading;
}

function allDSLTypes() {
  const cat = window.TDDSL.mergeCatalog(catalog);
  return [...new Set(Object.values(cat).flat())];
}

function registerDSLLanguage(monaco) {
  if (monaco.languages.getLanguages().some((l) => l.id === 'tddsl')) return;
  monaco.languages.register({ id: 'tddsl' });
  monaco.languages.setMonarchTokensProvider('tddsl', {
    tokenizer: { root: [
      [/\/\/.*$/, 'comment'],
      [/\b(const|let|var|expr)\b/, 'keyword'],
      [/\b[a-zA-Z_]\w*TOP\b/, 'op.top'],
      [/\b[a-zA-Z_]\w*CHOP\b/, 'op.chop'],
      [/\b[a-zA-Z_]\w*SOP\b/, 'op.sop'],
      [/\b[a-zA-Z_]\w*POP\b/, 'op.pop'],
      [/\b[a-zA-Z_]\w*DAT\b/, 'op.dat'],
      [/\b[a-zA-Z_]\w*MAT\b/, 'op.mat'],
      [/\b[a-zA-Z_]\w*COMP\b/, 'op.comp'],
      [/\.(at|set)\b/, 'function'],
      [/'[^']*'|"[^"]*"/, 'string'],
      [/\b\d+(\.\d+)?\b/, 'number'],
      [/[{}()[\]]/, 'delimiter'],
    ] },
  });
  monaco.editor.defineTheme('tddsl-dark', { base: 'vs-dark', inherit: true, rules: [
    { token: 'op.top', foreground: '9D4EDD', fontStyle: 'bold' },
    { token: 'op.chop', foreground: '06D6A0', fontStyle: 'bold' },
    { token: 'op.sop', foreground: '00BBF9', fontStyle: 'bold' },
    { token: 'op.pop', foreground: '3A0CA3', fontStyle: 'bold' },
    { token: 'op.dat', foreground: 'FF006E', fontStyle: 'bold' },
    { token: 'op.mat', foreground: 'FEE440', fontStyle: 'bold' },
    { token: 'op.comp', foreground: 'C9A227', fontStyle: 'bold' },
    { token: 'keyword', foreground: 'ffffff' },
    { token: 'function', foreground: '06d6a0' },
    { token: 'string', foreground: '00bbf9' },
    { token: 'number', foreground: '9ecbff' },
    { token: 'comment', foreground: '6b6b6b', fontStyle: 'italic' },
  ], colors: {
    'editor.background': '#00000000', 'minimap.background': '#00000000',
    'editor.lineHighlightBackground': '#00000000', 'editor.lineHighlightBorder': '#00000000',
    'focusBorder': '#00000000', 'editorWidget.border': '#00000000', 'contrastBorder': '#00000000',
  } });
  monaco.languages.registerCompletionItemProvider('tddsl', {
    provideCompletionItems() {
      const K = monaco.languages.CompletionItemKind;
      const rule = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
      const suggestions = [];
      for (const t of allDSLTypes())
        suggestions.push({ label: t, kind: K.Function, insertText: `${t}({ $1 })`, insertTextRules: rule, detail: window.TDDSL.familyOf(t) });
      ['at', 'set'].forEach((m) => suggestions.push({ label: m, kind: K.Method, insertText: m }));
      suggestions.push({ label: 'expr', kind: K.Keyword, insertText: 'expr' });
      return { suggestions };
    },
  });
}

function defaultDSL() {
  return [
    '// Describe the patch as code, then Apply ▸ (⌥⏎ / ⌘⏎) to push it to TD.',
    '// Just name it — no "const" needed. Chain with "." to add ops downstream,',
    '// and use [a, b].TYPE() for multi-input operators.',
    'bg = noiseTOP({ period: 4, mono: true }).blurTOP({ size: 8 }).levelTOP({ gamma: 1.4 })',
    '',
    'base = constantTOP({ color: [0.1, 0.1, 0.15] })',
    'comp = [base, bg].compositeTOP()',
    '',
  ].join('\n');
}

async function openDSLEditor() {
  setDslStatus('loading…');
  let monaco;
  try { monaco = await loadMonaco(); } catch (e) { setDslStatus('monaco failed', '#d1493f'); log('monaco: ' + e.message, true); return; }
  registerDSLLanguage(monaco);
  if (!dslEditor) {
    dslEditor = monaco.editor.create(document.getElementById('dsl-editor'), {
      value: defaultDSL(), language: 'tddsl', theme: 'tddsl-dark',
      fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12, minimap: { enabled: false },
      automaticLayout: true, scrollBeyondLastLine: false, tabSize: 2,
    });
    dslEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => dslApply(false));
    dslEditor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Enter, () => dslApply(false));
    // Cursor / selection in the DSL drives selection + framing on the canvas.
    dslEditor.onDidChangeCursorSelection(() => syncSelectionFromDSL());
    dslEditor.onDidChangeModelContent(() => scheduleSiteRebuild());
    setupInlineScrub(monaco, dslEditor);   // Strudel-style drag-on-number sliders
  }
  setDslStatus('');
  rebuildDSLSites();
  requestAnimationFrame(() => dslEditor.layout());
}

// The number token covering a 1-based column in a line, or null.
function numberAt(lineText, column) {
  const re = /-?\d+(?:\.\d+)?/g; let m;
  while ((m = re.exec(lineText))) {
    const s = m.index, e = m.index + m[0].length;
    if (column - 1 >= s && column - 1 <= e) return { start: s + 1, end: e + 1, text: m[0] };
  }
  return null;
}
// Drag horizontally on any number to scrub it (Strudel-style), live-applying to
// TD. A plain click still places the cursor; selection elsewhere is unaffected.
let scrubApplyTimer = null;
function scheduleScrubApply() { clearTimeout(scrubApplyTimer); scrubApplyTimer = setTimeout(() => dslApply(false), 120); }
function setupInlineScrub(monaco, editor) {
  const dom = editor.getDomNode(); if (!dom) return;
  let cand = null, scrubbing = false;
  dom.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const t = editor.getTargetAtClientPoint(e.clientX, e.clientY);
    if (!t || !t.position) return;
    const model = editor.getModel();
    const num = numberAt(model.getLineContent(t.position.lineNumber), t.position.column);
    if (!num) return;                 // not on a number → let Monaco handle it
    e.preventDefault(); e.stopPropagation();
    const decimals = (num.text.split('.')[1] || '').length;
    cand = { line: t.position.lineNumber, start: num.start, end: num.end, downX: e.clientX,
      value: parseFloat(num.text), step: decimals > 0 ? Math.pow(10, -decimals) : 1, decimals, pos: t.position };
    scrubbing = false;
  }, true);
  window.addEventListener('mousemove', (e) => {
    if (!cand) return;
    const dx = e.clientX - cand.downX;
    if (!scrubbing && Math.abs(dx) < 3) return;
    scrubbing = true; document.body.style.cursor = 'ew-resize';
    const per = e.shiftKey ? 12 : 3;   // pixels per step (shift = fine)
    const v = cand.value + (dx / per) * cand.step;
    const str = cand.decimals > 0 ? v.toFixed(cand.decimals) : String(Math.round(v));
    editor.executeEdits('scrub', [{ range: new monaco.Range(cand.line, cand.start, cand.line, cand.end), text: str, forceMoveMarkers: true }]);
    cand.end = cand.start + str.length;
    scheduleScrubApply();
    e.preventDefault();
  });
  window.addEventListener('mouseup', () => {
    if (!cand) return;
    if (!scrubbing) editor.setPosition(cand.pos);   // was a click → place cursor
    else { document.body.style.cursor = ''; dslApply(false); }
    cand = null; scrubbing = false;
  });
}

function setDslStatus(s, color) {
  const el = document.getElementById('dslStatus');
  el.textContent = s || ''; el.style.color = color || '#888888';
}
function showDslError(msg) {
  const el = document.getElementById('dsl-error');
  el.textContent = msg || 'error'; el.classList.remove('hidden');
  if (dslEditor) requestAnimationFrame(() => dslEditor.layout());
}
function clearDslError() { document.getElementById('dsl-error').classList.add('hidden'); }

async function dslApply(prune) {
  if (!dslEditor) return;
  setDslStatus('evaluating…', '#e0a92b');
  const res = await window.dsl.eval(dslEditor.getValue(), catalog);
  if (!res || !res.ok) { showDslError(res && res.error); setDslStatus('error', '#d1493f'); return; }
  clearDslError();
  await applyDSLGraph(res.graph, { prune });
  rebuildDSLSites();
  setDslStatus(prune ? 'applied + pruned' : 'applied', '#3fb950');
}
async function dslPull() {
  setDslStatus('pulling…', '#e0a92b');
  const graph = wsConnected ? await graphFromTD(true) : graphFromEditor();
  if (!graph) { log('pull failed', true); setDslStatus('pull failed', '#d1493f'); return; }
  const src = window.TDDSL.codegen(graph);
  if (dslEditor) dslEditor.setValue(src);
  else await openDSLEditor().then(() => dslEditor && dslEditor.setValue(src));
  rebuildDSLSites();
  clearDslError(); setDslStatus(`pulled ${graph.nodes.length} ops`, '#3fb950');
}
document.getElementById('updateBtn').addEventListener('click', () => dslApply(false));

// Map declared variables → op ids so the cursor can resolve either one.
function buildDSLVarMap(text) {
  const map = {};
  const re = /(?:^|[;{\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:TOP|CHOP|SOP|POP|DAT|MAT|COMP)\s*\(\s*(?:'([^']*)'|"([^"]*)")?/g;
  let m; while ((m = re.exec(text))) map[m[1]] = m[2] || m[3] || m[1];
  return map;
}
// Every op id referenced (by variable or name) anywhere in a chunk of DSL text.
function idsInText(text, map) {
  const ids = [];
  for (const w of text.match(/[A-Za-z_$][\w$]*/g) || []) {
    const id = map[w] || w;
    if (nodes.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
// Map each op's TYPE-token source range → the op id it creates. Rebuilt on edit
// (debounced) so a click on "noiseTOP" resolves to the exact op — even in chains.
let dslSiteMap = [];   // [{ start, end, id }] over the model text (char offsets)
let siteTimer = null;
function scheduleSiteRebuild() { clearTimeout(siteTimer); siteTimer = setTimeout(rebuildDSLSites, 300); }
async function rebuildDSLSites() {
  if (!dslEditor || !window.TDDSL) { dslSiteMap = []; return; }
  const text = dslEditor.getModel().getValue();
  const sites = window.TDDSL.opSites(text);
  const res = await window.dsl.eval(text, catalog);
  const ids = (res && res.ok) ? res.graph.nodes.map((n) => n.id) : [];
  dslSiteMap = sites.map((s, i) => ({ start: s.start, end: s.end, id: ids[i] })).filter((s) => s.id);
}
function siteIdAtOffset(off) {
  for (const s of dslSiteMap) if (off >= s.start && off <= s.end) return s.id;
  return null;
}

let lastDslFocus = null;
function syncSelectionFromDSL() {
  if (!dslEditor) return;
  const model = dslEditor.getModel();
  const sel = dslEditor.getSelection();
  const map = buildDSLVarMap(model.getValue());

  // Range selection → select every op whose type token or reference is inside it.
  if (sel && !sel.isEmpty()) {
    const a = model.getOffsetAt(sel.getStartPosition());
    const b = model.getOffsetAt(sel.getEndPosition());
    const ids = new Set();
    for (const s of dslSiteMap) if (s.start < b && s.end > a && nodes.has(s.id)) ids.add(s.id);
    for (const id of idsInText(model.getValueInRange(sel), map)) ids.add(id);
    const arr = [...ids];
    if (arr.length) {
      selected.clear(); arr.forEach((id) => selected.add(id));
      refreshInspector();
      fitView(arr.map((id) => nodes.get(id)), { animate: true });
      lastDslFocus = arr.length === 1 ? arr[0] : null;
    }
    return;
  }

  // Bare cursor → the op whose type token it's on, else the word it resolves to.
  const pos = dslEditor.getPosition();
  const off = model.getOffsetAt(pos);
  let id = siteIdAtOffset(off);
  if (!id) { const w = model.getWordAtPosition(pos); id = w ? (map[w.word] || w.word) : null; }
  if (!id || !nodes.has(id)) { lastDslFocus = null; return; }
  if (id === lastDslFocus) return;                 // already focused; don't fight the view
  lastDslFocus = id;
  selectOnly(id);
  focusNode(id);
}

// ===========================================================================
//  Log
// ===========================================================================
function log(msg, err) {
  const el = document.getElementById('log');
  const line = document.createElement('div');
  line.className = 'l' + (err ? ' err' : '');
  line.innerHTML = `<span class="t">${new Date().toLocaleTimeString()}</span> ${msg}`;
  el.appendChild(line); el.scrollTop = el.scrollHeight;
}

// ===========================================================================
//  Boot
// ===========================================================================
function sizeViewer() { viewerCanvas.width = viewerEl.clientWidth - 20 || 220; viewerCanvas.height = 150; }
resize(); renderBreadcrumb();
buildPalette(buildCatalogFromDefs());
sizeViewer();
log('editor ready — offline (stub). Connect engine to hydrate from TouchDesigner.');

// seed a tiny example graph so the canvas isn't empty offline
(function seed() {
  const a = mCreate({ id: 'noise1', type: 'noiseTOP', x: 220, y: 150, pars: { period: 4 } }, false);
  const b = mCreate({ id: 'blur1', type: 'blurTOP', x: 220, y: 300, pars: { size: 8 } }, false);
  mConnect({ from: 'noise1', to: 'blur1', inlet: 0 }, false);
  nextId = 2; fitView();
})();

// The DSL editor is the default view; the node graph shows behind it.
enterCodeMode();
// Connected + live by default.
setLive(true);
connectEngine();
