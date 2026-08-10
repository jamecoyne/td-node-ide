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
let paramRefs = [];        // { from, to } — one node references another in a param expression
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
    errText: spec.errText || '', warnText: spec.warnText || '',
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
  // parameter-reference links (dashed) — one node driving another's param
  for (const r of paramRefs) {
    const a = nodes.get(r.from), b = nodes.get(r.to);
    if (!a || !b) continue;
    if (edges.some((e) => e.from === r.from && e.to === r.to)) continue;   // already a data wire
    drawRefLink(a, b);
  }
  for (const n of nodes.values()) drawNode(n);
  // connection labels (in{n}: source / → target) — hidden only when very zoomed out
  if (view.scale > 0.4) for (const e of edges) {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (a && b) drawEdgeLabels(a, b, e.inlet);
  }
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

// Dashed link for a parameter reference (a node's expression driving another's
// param). Deliberately distinct from solid, family-colored data wires: a thin
// dashed lavender line with a small arrowhead into the referencing node.
function drawRefLink(a, b) {
  const ac = { x: a.x + NODE_W / 2, y: a.y + NODE_H / 2 };
  const bc = { x: b.x + NODE_W / 2, y: b.y + NODE_H / 2 };
  const p = borderPoint(a, bc.x, bc.y);
  const q = borderPoint(b, ac.x, ac.y);
  ctx.save();
  ctx.strokeStyle = '#c792ea'; ctx.fillStyle = '#c792ea'; ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
  ctx.setLineDash([]);
  const ang = Math.atan2(q.y - p.y, q.x - p.x), L = 9, spread = 0.5;
  ctx.beginPath();
  ctx.moveTo(q.x, q.y);
  ctx.lineTo(q.x - L * Math.cos(ang - spread), q.y - L * Math.sin(ang - spread));
  ctx.lineTo(q.x - L * Math.cos(ang + spread), q.y - L * Math.sin(ang + spread));
  ctx.closePath(); ctx.fill();
  if (view.scale > 0.5) {   // small ƒ badge at the midpoint so it reads as a param link
    const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    ctx.font = 'italic 10px "SF Mono", Menlo, monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(8,8,8,0.86)'; ctx.fillRect(mx - 6, my - 6, 12, 12);
    ctx.fillStyle = '#c792ea'; ctx.fillText('ƒ', mx, my + 0.5);
    ctx.textAlign = 'left';
  }
  ctx.restore();
}

// Labels at each end of a connection: input "in{inlet}: {source}" at the
// target, output "→ {target}" at the source, colored by the source op.
function drawEdgeLabels(a, b, inlet) {
  const ac = { x: a.x + NODE_W / 2, y: a.y + NODE_H / 2 };
  const bc = { x: b.x + NODE_W / 2, y: b.y + NODE_H / 2 };
  const p = borderPoint(a, bc.x, bc.y);   // leaves source
  const q = borderPoint(b, ac.x, ac.y);   // enters target
  const color = FAMILY_COLOR[a.family] || '#888888';
  const lerp = (u, v, t) => ({ x: u.x + (v.x - u.x) * t, y: u.y + (v.y - u.y) * t });
  drawLabel(`in${inlet}: ${a.id}`, lerp(q, p, 0.16), color);   // near the target's input
  drawLabel(`→ ${b.id}`, lerp(p, q, 0.16), color);             // near the source's output
}
function drawLabel(text, at, color) {
  ctx.font = '9px "SF Mono", Menlo, monospace';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width, padX = 3, h = 12;
  ctx.fillStyle = 'rgba(8,8,8,0.86)';
  ctx.fillRect(at.x - w / 2 - padX, at.y - h / 2, w + padX * 2, h);
  ctx.fillStyle = color;
  ctx.fillText(text, at.x, at.y);
  ctx.textAlign = 'left';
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
  const cell = (previewable(n) && atlasReady(n.id)) ? atlasCellRect(n.id) : null;
  if (cell) {
    ctx.fillStyle = '#0d0d0d'; ctx.fillRect(px, py, pw, ph);       // letterbox bg
    drawImageFitRect(atlasVideo, cell, px, py, pw, ph);           // fit whole texture, no crop
  } else if (previewable(n) && n.thumb && n.thumb.complete) {
    ctx.fillStyle = '#0d0d0d'; ctx.fillRect(px, py, pw, ph);
    drawImageFitRect(n.thumb, { sx: 0, sy: 0, sw: n.thumb.width, sh: n.thumb.height }, px, py, pw, ph);
  } else if (isChop(n)) drawChopViz(n, px, py, pw, ph);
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

// Fit a source sub-rect (e.g. an atlas cell) INSIDE the dest box, preserving
// aspect (letterboxed) so the whole texture shows without cropping.
// Pass the whole image as the rect for a full image.
function drawImageFitRect(src, r, x, y, w, h) {
  const sr = r.sw / r.sh, dr = w / h;
  let dw, dh;
  if (sr > dr) { dw = w; dh = w / sr; } else { dh = h; dw = h * sr; }
  const dx = x + (w - dw) / 2, dy = y + (h - dh) / 2;
  if (r.flipX) {
    // mirror horizontally about the destination center so mirrored source reads upright
    ctx.save();
    ctx.translate(dx + dw / 2, 0); ctx.scale(-1, 1); ctx.translate(-(dx + dw / 2), 0);
    ctx.drawImage(src, r.sx, r.sy, r.sw, r.sh, dx, dy, dw, dh);
    ctx.restore();
  } else {
    ctx.drawImage(src, r.sx, r.sy, r.sw, r.sh, dx, dy, dw, dh);
  }
}

const isChop = (n) => n && n.family === 'CHOP';
const CHOP_COLORS = ['#06D6A0', '#00BBF9', '#FEE440', '#FF006E', '#9D4EDD', '#ffffff', '#f5844d', '#3A0CA3'];

// Live CHOP waveform: each channel's history (rolling for value CHOPs, or the
// current sample buffer for multi-sample CHOPs) plotted, auto-scaled together.
function drawChopViz(n, x, y, w, h) {
  ctx.fillStyle = '#0d0d0d'; ctx.fillRect(x, y, w, h);
  const chans = (n.chop && n.chop.channels) || [];
  let mn = Infinity, mx = -Infinity;
  for (const c of chans) for (const v of c.hist) { if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!isFinite(mn)) {
    ctx.fillStyle = '#333333'; ctx.font = '10px -apple-system, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('CHOP', x + w / 2, y + h / 2); ctx.textAlign = 'left'; return;
  }
  if (mn === mx) { mn -= 1; mx += 1; }
  const pad = (mx - mn) * 0.1; mn -= pad; mx += pad;
  const yOf = (v) => y + h - ((v - mn) / (mx - mn)) * h;
  if (mn < 0 && mx > 0) {   // zero line
    ctx.strokeStyle = '#242424'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, yOf(0)); ctx.lineTo(x + w, yOf(0)); ctx.stroke();
  }
  chans.forEach((c, ci) => {
    const hist = c.hist; if (!hist || !hist.length) return;
    ctx.strokeStyle = CHOP_COLORS[ci % CHOP_COLORS.length]; ctx.lineWidth = 1;
    ctx.beginPath();
    if (hist.length === 1) { const hy = yOf(hist[0]); ctx.moveTo(x, hy); ctx.lineTo(x + w, hy); }  // single value → flat line
    else for (let i = 0; i < hist.length; i++) {
      const hx = x + (i / (hist.length - 1)) * w, hy = yOf(hist[i]);
      i ? ctx.lineTo(hx, hy) : ctx.moveTo(hx, hy);
    }
    ctx.stroke();
  });
  // Mode badge: 'signal' = time-sliced moving value, 'buffer' = sample waveform.
  ctx.fillStyle = n.chop.rolling ? '#06D6A0' : '#888888';
  ctx.font = '8px "SF Mono", monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillText(n.chop.rolling ? 'signal' : 'buffer', x + 3, y + 3);
  ctx.textBaseline = 'alphabetic';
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
    n.errText = res.errorText || ''; n.warnText = res.warningText || '';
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
  if (viewerNodeId) rtcStart(viewerNodeId); else rtcStop();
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
//  WebRTC live viewer — the selected node streams as a real-time video track
//  from TouchDesigner (Video Stream Out TOP + WebRTC DAT), negotiated over the
//  same WebSocket we use for commands. This replaces the ~2.5fps JPEG poll for
//  the focused node with a sub-100ms hardware-decoded stream. Any failure
//  (no WebRTC DAT, timeout, ICE failure) falls back cleanly to the JPEG viewer.
//
//  Signaling (TD is the offerer so its sendonly track is in the SDP):
//    renderer → TD  cmd rtcStart  { id }             (ask TD to open + offer)
//    TD → renderer  event rtc:offer { id, sdp }      (TD SDP offer, async)
//    renderer → TD  cmd rtcAnswer { id, sdp }        (browser SDP answer)
//    renderer ⇄ TD  rtcIce / rtc:ice { candidate }   (trickle ICE, both ways)
//    renderer → TD  cmd rtcStop   { id }             (release the TD-side track)
// ===========================================================================
const viewerVideo = document.getElementById('viewer-video');
const viewerBadge = document.getElementById('viewer-badge');
const previewFloat = document.getElementById('preview-float');
const previewTitle = document.getElementById('preview-title');
const RTC_ANSWER_TIMEOUT_MS = 3500;

const rtc = {
  pc: null,               // active RTCPeerConnection
  id: null,               // node id currently being streamed
  pendingIce: [],         // remote candidates queued until the answer is applied
  haveRemote: false,      // remote (answer) description applied?
  supported: (typeof RTCPeerConnection === 'function'),
  disabled: false,        // latched true after a hard failure → stop trying
  seq: 0,                 // bumps on every start/stop to void in-flight async
};

function rtcAvailable() { return rtc.supported && !rtc.disabled && wsConnected; }

// Optional signaling trace to the Engine log (set rtc.debug = true to diagnose a
// stuck negotiation). Off by default.
rtc.debug = false;
function rlog(msg) { if (rtc.debug) log(`[rtc] ${msg}`); }

// The direction attribute of the first video m-section in an SDP. TD's answer
// MUST be sendonly/sendrecv for the browser to receive frames; recvonly or
// inactive means TD attached no outbound track (the usual "connects but black").
function sdpVideoDirection(sdp) {
  let inVideo = false;
  for (const l of (sdp || '').split(/\r?\n/)) {
    if (l.startsWith('m=')) inVideo = l.startsWith('m=video');
    else if (inVideo) { const m = l.match(/^a=(sendrecv|sendonly|recvonly|inactive)/); if (m) return m[1]; }
  }
  return '(none)';
}

// Report inbound video stats — the decisive test of whether TD is actually
// sending frames. framesDecoded>0 → TD sends, issue (if any) is display-side;
// framesDecoded==0 with bytes==0 → TD isn't sending pixels (VSO/track binding).
async function rtcDiagStats(pc, seq) {
  if (seq !== rtc.seq || !pc || pc.connectionState === 'closed') return;
  try {
    let inbound = null;
    (await pc.getStats()).forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
    });
    if (inbound) {
      rlog(`inbound video: frames=${inbound.framesReceived || 0} decoded=${inbound.framesDecoded || 0} `
         + `bytes=${inbound.bytesReceived || 0} ${inbound.frameWidth || 0}x${inbound.frameHeight || 0}`);
    } else rlog('no inbound-rtp video stats (TD is not sending)');
    rlog(`video el: ${viewerVideo.videoWidth}x${viewerVideo.videoHeight} `
       + `paused=${viewerVideo.paused} ready=${viewerVideo.readyState}`);
    const vr = viewerVideo.getBoundingClientRect(), cs = getComputedStyle(viewerVideo);
    rlog(`video box: ${Math.round(vr.width)}x${Math.round(vr.height)} display=${cs.display} `
       + `floatHidden=${previewFloat.classList.contains('hidden')}`);
  } catch (e) { rlog(`getStats failed: ${e.message}`); }
}

// Show/hide the floating live-preview panel (visible in every mode).
function rtcShowVideo(on) {
  if (on && rtc.id) previewTitle.textContent = rtc.id;
  previewFloat.classList.toggle('hidden', !on);
}

// Tear down the current peer connection and revert the viewer to JPEG.
function rtcStop(reason) {
  const wasId = rtc.id;
  rtc.seq++;                                     // invalidate any in-flight negotiation
  if (rtc.pc) { try { rtc.pc.close(); } catch (_) {} }
  rtc.pc = null; rtc.id = null; rtc.haveRemote = false; rtc.pendingIce = [];
  try { viewerVideo.srcObject = null; } catch (_) {}
  rtcShowVideo(false);
  if (wasId && wsConnected) cmd({ op: 'rtcStop', id: wasId });   // free TD-side connection + TOP
  if (reason && wasId) log(`viewer stream (${wasId}) stopped: ${reason}`);
}

// Begin streaming node `id` over WebRTC. No-op (keeps JPEG) when unavailable.
//
// TD is the OFFERER: its Video Stream Out TOP puts a sendonly video track in the
// offer SDP, so the browser (answerer) reliably receives it. (Browser-offers-
// recvonly connects but yields no track — TD can't add its outbound track to an
// SDP answer.) So we just ask TD to start, then answer the offer it pushes back.
async function rtcStart(id) {
  if (!rtcAvailable()) return;
  if (rtc.id === id && rtc.pc) return;           // already streaming this node
  rtcStop();                                     // drop any previous stream
  const seq = ++rtc.seq;
  rtc.id = id;
  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: [] });   // loopback: host candidates suffice
  } catch (e) { rtc.disabled = true; rtc.id = null; log(`WebRTC unavailable: ${e.message}`, true); return; }
  rtc.pc = pc;

  pc.onicecandidate = (e) => {
    if (seq !== rtc.seq) return;
    if (e.candidate) cmd({ op: 'rtcIce', id, candidate: e.candidate.toJSON() });
    else rlog('local ICE gathering complete');
  };
  pc.ontrack = (e) => {
    if (seq !== rtc.seq) return;
    rlog(`ontrack: kind=${e.track.kind} streams=${e.streams.length} muted=${e.track.muted}`);
    viewerVideo.srcObject = e.streams[0] || new MediaStream([e.track]);
    viewerVideo.play?.().catch((err) => rlog(`video.play rejected: ${err.message}`));
    rtcShowVideo(true);
    // Decisive check ~2s in: are frames actually arriving/decoding?
    setTimeout(() => rtcDiagStats(pc, seq), 2000);
  };
  pc.oniceconnectionstatechange = () => { if (seq === rtc.seq) rlog(`ice: ${pc.iceConnectionState}`); };
  pc.onconnectionstatechange = () => {
    if (seq !== rtc.seq || rtc.pc !== pc) return;
    const s = pc.connectionState;
    rlog(`conn: ${s}`);
    if (s === 'failed' || s === 'closed') rtcStop(s);   // 'disconnected' can recover

  };
  viewerVideo.onloadedmetadata = () => {
    rlog(`video metadata: ${viewerVideo.videoWidth}x${viewerVideo.videoHeight}`);
    // Pin the box to the stream's aspect so width:100% yields a real height.
    if (viewerVideo.videoWidth) viewerVideo.style.aspectRatio = `${viewerVideo.videoWidth} / ${viewerVideo.videoHeight}`;
  };

  // Ask TD to open a connection and offer. Its offer arrives async as rtc:offer.
  const res = await cmd({ op: 'rtcStart', id });
  if (seq !== rtc.seq) return;
  rlog(`rtcStart ack: ${res && res.ok ? 'conn=' + (res.conn || '?') : 'FAILED ' + (res && res.error)}`);
  if (!res || res.ok === false) {
    const err = (res && res.error) || 'no offer';
    if (/webrtc dat|unknown op|unsupported/i.test(err)) {
      rtc.disabled = true;
      log(`WebRTC viewer unavailable (${err}); using JPEG previews`);
    }
    rtcStop();
    return;
  }
  // Bound the wait for TD's offer; fall back to JPEG if it never comes.
  setTimeout(() => {
    if (seq === rtc.seq && rtc.pc === pc && !rtc.haveRemote) rtcStop('offer timeout');
  }, RTC_ANSWER_TIMEOUT_MS);
}

// Answer the SDP offer pushed by TD, then flush any buffered ICE.
async function rtcOnOffer(id, sdp) {
  rlog(`offer received for ${id}; TD video direction=${sdpVideoDirection(sdp)}`);
  if (!rtc.pc || rtc.id !== id || rtc.haveRemote) { rlog('offer ignored (stale/dup)'); return; }
  const seq = rtc.seq;
  try {
    await rtc.pc.setRemoteDescription({ type: 'offer', sdp });
    if (seq !== rtc.seq) return;
    const answer = await rtc.pc.createAnswer();
    if (seq !== rtc.seq) return;
    await rtc.pc.setLocalDescription(answer);
    rtc.haveRemote = true;                        // remote (offer) applied → ICE can flow
    cmd({ op: 'rtcAnswer', id, sdp: answer.sdp });
    rlog(`answer sent; flushing ${rtc.pendingIce.length} buffered ICE`);
    for (const c of rtc.pendingIce.splice(0)) { try { await rtc.pc.addIceCandidate(c); } catch (_) {} }
  } catch (e) { if (seq === rtc.seq) rtcStop(`bad offer: ${e.message}`); }
}

// Apply a remote ICE candidate pushed by TD (buffer until the offer is applied).
async function rtcOnIce(id, candidate) {
  if (!rtc.pc || rtc.id !== id || !candidate) return;
  if (!rtc.haveRemote) { rtc.pendingIce.push(candidate); return; }
  try { await rtc.pc.addIceCandidate(candidate); } catch (_) {}
}

// ===========================================================================
//  Node-graph atlas — ONE WebRTC stream carrying every node's preview as a grid
//  (Layout TOP in TD). Each node draws its cell from the atlas video onto the
//  canvas, so N previews cost one encoder + one connection. Signaling reuses the
//  rtc:offer / rtc:ice / rtcAnswer / rtcIce plumbing, keyed by ATLAS_ID.
// ===========================================================================
const ATLAS_ID = '__atlas__';
const atlasVideo = document.getElementById('atlas-video');
const atlas = {
  pc: null, haveRemote: false, pendingIce: [], seq: 0,
  live: false,               // frames arriving?
  cells: null,               // node id -> [x,y,w,h] as fractions of the packed atlas
  arW: 1, arH: 1,            // packed atlas aspect (to correct WebRTC's off-aspect frames)
  cell: 192,
  ids: [],                   // ordered ids TD placed
  reqKey: '',                // last requested id set (change detection)
  timer: 0,                  // redraw loop handle
  flipY: false,
  flipX: true,               // TD's Video Stream Out emits the frame horizontally mirrored
};
// Toggle from DevTools if the previews are in the wrong vertical/horizontal order:
window.atlasFlip = () => { atlas.flipY = !atlas.flipY; draw(); return atlas.flipY; };
window.atlasFlipX = () => { atlas.flipX = !atlas.flipX; draw(); return atlas.flipX; };

// WebRTC can renegotiate the frame size mid-stream; log it and redraw so cells
// track the new size. If the grid ever looks wrong right after one of these, the
// logged dimensions tell us whether the aspect stayed cols:rows.
atlasVideo.addEventListener('resize', () => {
  if (!atlas.live) return;
  const vw = atlasVideo.videoWidth, vh = atlasVideo.videoHeight;
  const atlasAspect = (atlas.arW / atlas.arH).toFixed(3);
  const vidAspect = vh ? (vw / vh).toFixed(3) : '?';
  log(`atlas video resized → ${vw}×${vh} (video aspect ${vidAspect}, atlas aspect ${atlasAspect})`);
  draw();
});

function previewableIds() { return [...nodes.values()].filter(previewable).map((n) => n.id); }

function atlasStop(reason) {
  atlas.seq++;
  if (atlas.pc) { try { atlas.pc.close(); } catch (_) {} }
  atlas.pc = null; atlas.haveRemote = false; atlas.pendingIce = []; atlas.live = false;
  atlas.connecting = false; atlas.cells = null; atlas.ids = [];
  try { atlasVideo.srcObject = null; } catch (_) {}
  if (atlas.timer) { clearTimeout(atlas.timer); atlas.timer = 0; }
  removeAtlasDebug();
  atlas.reqKey = '';
  if (reason && wsConnected) cmd({ op: 'rtcStop', id: ATLAS_ID });
  if (reason) log(`atlas stopped: ${reason}`);
  draw();
}

// Create the peer + handlers before asking TD to offer.
function atlasBeginPeer() {
  const seq = ++atlas.seq;
  let pc;
  try { pc = new RTCPeerConnection({ iceServers: [] }); }
  catch (e) { rtc.disabled = true; log(`WebRTC unavailable: ${e.message}`, true); return false; }
  atlas.pc = pc; atlas.haveRemote = false; atlas.pendingIce = [];
  pc.onicecandidate = (e) => { if (seq === atlas.seq && e.candidate) cmd({ op: 'rtcIce', id: ATLAS_ID, candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => {
    if (seq !== atlas.seq) return;
    atlasVideo.srcObject = e.streams[0] || new MediaStream([e.track]);
    atlasVideo.play?.().catch(() => {});
    // Minimize the receiver's buffering so previews track edits in near-real-time
    // instead of trailing ~1 edit behind. Without this the jitter buffer holds
    // several frames, so every preview (they share this one stream) lags together.
    try {
      const r = e.receiver;
      if (r) {
        if ('playoutDelayHint' in r) r.playoutDelayHint = 0;
        if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0;   // ms; newer Chromium
      }
    } catch (_) {}
    atlas.live = true; atlasLoop();
    // Frames confirmed? The single atlasWatchdog (started in atlasSync) decides;
    // if they arrive early, clear the "connecting" gate so re-tiles can resume.
    if (atlasVideo.readyState >= 2 && atlasVideo.videoWidth) { atlas.connecting = false; atlas.stallRetries = 0; }
  };
  pc.onconnectionstatechange = () => {
    if (seq !== atlas.seq || atlas.pc !== pc) return;
    const s = pc.connectionState;
    // 'disconnected' is transient and often recovers — only tear down on terminal states.
    if (s === 'failed' || s === 'closed') atlasStop(s);
  };
  return true;
}

// Send the desired id set; first call negotiates, later calls just re-tile.
async function atlasSync() {
  if (!rtcAvailable()) return;
  const ids = previewableIds();
  if (!ids.length) { if (atlas.pc) atlasStop('no previewable nodes'); return; }
  atlas.reqKey = ids.join('|');           // remember what we asked for (avoids per-tick rebuilds)
  const starting = !atlas.pc;
  if (starting && !atlasBeginPeer()) return;
  const seq = atlas.seq;
  const prevW = atlas.arW, prevH = atlas.arH, wasLive = atlas.live;
  const res = await cmd({ op: 'atlasSet', ids, cell: atlas.cell });
  if (seq !== atlas.seq) return;
  if (!res || res.ok === false) {
    const err = (res && res.error) || 'atlas failed';
    if (/webrtc dat|unknown op|unsupported/i.test(err)) { rtc.disabled = true; log(`atlas unavailable (${err}); using JPEG previews`); }
    atlasStop();
    return;
  }
  const newW = res.atlasW || 1, newH = res.atlasH || 1;
  // Adding/removing nodes changes the grid, hence the atlas encode resolution.
  // The WebRTC track was negotiated for the old size and TD can't switch it
  // mid-stream, so the browser would keep decoding the old frame while we crop
  // against the new dimensions — the "broken after add/remove" bug. Renegotiate
  // the stream from scratch whenever the resolution changes on a live atlas.
  if (!starting && wasLive && (newW !== prevW || newH !== prevH)) {
    log(`atlas resized ${prevW}×${prevH} → ${newW}×${newH}; renegotiating stream`);
    atlasStop('resized');   // tears down the peer + rtcStop (TD drops the old session)
    atlasSync();            // fresh negotiation at the new resolution
    return;
  }
  atlas.cell = res.cell || atlas.cell;
  atlas.ids = res.ids || ids;
  atlas.cells = res.cells || null;             // {id: [x,y,w,h] fractions}
  atlas.arW = newW; atlas.arH = newH;
  log(`atlas: ${atlas.ids.length} previews, packed ${res.atlasW}×${res.atlasH}`
    + (res.handlerVersion ? ` [TD v${res.handlerVersion}]` : ' [TD: OLD handler — Push callbacks to TD]'));
  // One patient watchdog owns retries: the cold-start offer often stalls and the
  // encoder needs a moment for the first frame. `connecting` gates atlasMaintain
  // so per-tick re-syncs don't pile on and churn the stream mid-negotiation.
  if (starting) { atlas.connecting = true; setTimeout(() => atlasWatchdog(seq), 6000); }
  draw();
}

// Sole atlas retry driver: a few seconds after a (re)start, if frames aren't
// flowing yet, restart once more; after a few tries fall back to JPEG previews.
function atlasWatchdog(seq) {
  if (seq !== atlas.seq || !atlas.pc) return;              // superseded / torn down
  if (atlasVideo.readyState >= 2 && atlasVideo.videoWidth) {
    atlas.connecting = false; atlas.stallRetries = 0;       // frames flowing → done
    return;
  }
  if ((atlas.stallRetries = (atlas.stallRetries || 0) + 1) <= 3) {
    log(`atlas stream not ready; retrying (${atlas.stallRetries})`);
    atlasStop('retry'); atlasSync();
  } else {
    log('atlas stream unavailable; using JPEG previews', true);
    rtc.disabled = true; atlas.connecting = false; atlasStop('gave up');
  }
}

// Re-sync only when the previewable id set actually changes (called from the
// existing thumbnail tick, so we don't hook every mutation path).
function atlasMaintain() {
  if (!rtcAvailable() || atlas.connecting) return;   // don't pile on mid-negotiation
  if (previewableIds().join('|') !== atlas.reqKey) atlasSync();   // only on a real change
}

async function atlasOnOffer(sdp) {
  if (!atlas.pc || atlas.haveRemote) return;
  const seq = atlas.seq;
  try {
    await atlas.pc.setRemoteDescription({ type: 'offer', sdp });
    if (seq !== atlas.seq) return;
    const ans = await atlas.pc.createAnswer();
    if (seq !== atlas.seq) return;
    await atlas.pc.setLocalDescription(ans);
    atlas.haveRemote = true;
    cmd({ op: 'rtcAnswer', id: ATLAS_ID, sdp: ans.sdp });
    for (const c of atlas.pendingIce.splice(0)) { try { await atlas.pc.addIceCandidate(c); } catch (_) {} }
  } catch (e) { if (seq === atlas.seq) atlasStop(`bad offer: ${e.message}`); }
}

async function atlasOnIce(candidate) {
  if (!atlas.pc || !candidate) return;
  if (!atlas.haveRemote) { atlas.pendingIce.push(candidate); return; }
  try { await atlas.pc.addIceCandidate(candidate); } catch (_) {}
}

// Repaint the graph while the atlas is live so video frames land on the nodes.
function atlasLoop() {
  if (!atlas.live) return;
  draw();
  updateAtlasDebug();
  atlas.timer = setTimeout(atlasLoop, 42);   // ~24fps
}

// ---- Atlas debug view: the raw packed atlas frame + the crop region + reported
// cell rects, drawn live into the dedicated "Atlas" console tab. Shows exactly
// what TD is streaming and where each tile lands, for diagnosing packing/aspect
// (esp. add/remove re-tiles). The pane is always present; it renders when the
// atlas is live and shows an "not active" note otherwise.
function removeAtlasDebug() { updateAtlasDebug(); }   // stop → falls back to the empty state
function updateAtlasDebug() {
  const canvas = document.getElementById('atlas-debug-canvas');
  const empty = document.getElementById('atlas-pane-empty');
  if (!canvas) return;
  const vw = atlasVideo.videoWidth, vh = atlasVideo.videoHeight;
  const live = atlas.live && atlasVideo.readyState >= 2 && !!vw && !!vh;
  canvas.style.display = live ? 'block' : 'none';
  if (empty) empty.style.display = live ? 'none' : 'block';
  if (!live) return;
  // Backing store = native encoded frame; CSS scales it to the pane height, so
  // overlays can be drawn in plain video-pixel coordinates.
  if (canvas.width !== vw) canvas.width = vw;
  if (canvas.height !== vh) canvas.height = vh;
  const g = canvas.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, vw, vh);
  try { g.drawImage(atlasVideo, 0, 0, vw, vh); } catch (_) { return; }
  // grid region within the (possibly off-aspect) video frame
  const atlasAR = atlas.arW / atlas.arH, ar = vw / vh;
  let gw = vw, gh = vh, gx = 0, gy = 0;
  if (ar > atlasAR) { gw = vh * atlasAR; gx = (vw - gw) / 2; }
  else if (ar < atlasAR) { gh = vw / atlasAR; gy = (vh - gh) / 2; }
  const lw = Math.max(1, Math.round(vw / 320));
  g.strokeStyle = '#555'; g.lineWidth = lw; g.strokeRect(gx, gy, gw, gh);
  g.font = `${Math.max(10, Math.round(vw / 30))}px monospace`; g.textBaseline = 'top';
  if (atlas.cells) for (const [id, f] of Object.entries(atlas.cells)) {
    const fx = atlas.flipX ? (1 - f[0] - f[2]) : f[0];
    const rx = gx + fx * gw, ry = gy + f[1] * gh, rw = f[2] * gw, rh = f[3] * gh;
    g.strokeStyle = '#06D6A0'; g.lineWidth = lw; g.strokeRect(rx, ry, rw, rh);
    g.fillStyle = 'rgba(0,0,0,.6)'; g.fillRect(rx + lw, ry + lw, g.measureText(id).width + 6, 16);
    g.fillStyle = '#06D6A0'; g.fillText(id, rx + lw + 3, ry + lw + 2);
  }
}

// Console tabs (Engine log / Atlas). Switching to Atlas repaints immediately.
document.getElementById('console-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.console-tab'); if (!btn) return;
  const tab = btn.dataset.tab;
  document.querySelectorAll('.console-tab').forEach((t) => t.classList.toggle('active', t === btn));
  document.getElementById('log').classList.toggle('active', tab === 'log');
  document.getElementById('atlas-pane').classList.toggle('active', tab === 'atlas');
  if (tab === 'atlas') updateAtlasDebug();
});

// Source sub-rect in the atlas video for a node, from TD's reported packing.
// Each tile can be a different size; TD sends [x,y,w,h] as fractions of the
// packed atlas. We center-crop the video to the atlas aspect first, so the
// fractions stay valid even when WebRTC hands back an off-aspect frame.
function atlasCellRect(id) {
  const frac = atlas.cells && atlas.cells[id];
  const vw = atlasVideo.videoWidth, vh = atlasVideo.videoHeight;
  if (!frac || !vw || !vh) return null;
  const atlasAR = atlas.arW / atlas.arH, vidAR = vw / vh;
  let gw = vw, gh = vh, gx = 0, gy = 0;
  if (vidAR > atlasAR) { gw = vh * atlasAR; gx = (vw - gw) / 2; }
  else if (vidAR < atlasAR) { gh = vw / atlasAR; gy = (vh - gh) / 2; }
  // The video is horizontally mirrored, so a node's content sits at the mirror of
  // its cell x. Select that region (drawImageFitRect flips it back so the content
  // reads upright). flipX carries into the rect so downstream draws match.
  const fx = atlas.flipX ? (1 - frac[0] - frac[2]) : frac[0];
  return { sx: gx + fx * gw, sy: gy + frac[1] * gh, sw: frac[2] * gw, sh: frac[3] * gh, flipX: atlas.flipX };
}

// True if a node's live atlas cell is ready to draw.
function atlasReady(id) {
  return atlas.live && atlasVideo.readyState >= 2 && !!(atlas.cells && atlas.cells[id]);
}

// ===========================================================================
//  Mouse / keyboard
// ===========================================================================
canvas.addEventListener('mousedown', (ev) => {
  cancelViewAnim();   // manual interaction wins over an in-flight camera tween
  hideNodeTooltip();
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
// Hover is detected on `window`, not the canvas: in code mode the canvas is
// pointer-events:none, so it never sees mousemove. Window always does, and we
// gate to the graph area via elementFromPoint.
window.addEventListener('mousemove', updateNodeHover);

// Hover tooltip showing an op's error/warning text (from TD's errors()/warnings()).
let nodeTip = null;
function ensureNodeTip() {
  if (nodeTip) return nodeTip;
  nodeTip = document.createElement('div');
  nodeTip.id = 'node-tooltip';
  nodeTip.style.cssText = 'position:fixed; z-index:2147483646; max-width:360px; padding:6px 8px;'
    + ' font:11px/1.45 "SF Mono", Menlo, monospace; white-space:pre-wrap; border-radius:4px;'
    + ' pointer-events:none; box-shadow:0 4px 14px rgba(0,0,0,.5); display:none;';
  document.body.appendChild(nodeTip);
  return nodeTip;
}
function showNodeTooltip(text, isError, clientX, clientY) {
  const t = ensureNodeTip();
  t.textContent = text;
  t.style.background = isError ? '#2a1210' : '#2a2410';
  t.style.color = isError ? '#ffb3ab' : '#ffdf9e';
  t.style.border = `1px solid ${isError ? '#d1493f' : '#e0a92b'}`;
  t.style.display = 'block';
  // place below-right of the cursor, flipping to stay on-screen
  const pad = 14, r = t.getBoundingClientRect();
  let x = clientX + pad, y = clientY + pad;
  if (x + r.width > window.innerWidth - 6) x = clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 6) y = clientY - r.height - pad;
  t.style.left = Math.max(6, x) + 'px';
  t.style.top = Math.max(6, y) + 'px';
}
function hideNodeTooltip() { if (nodeTip) nodeTip.style.display = 'none'; }
function updateNodeHover(ev) {
  if (drag || spaceDown || escPan) { hideNodeTooltip(); return; }   // only while actively panning/dragging
  // Over the graph = over canvas-wrap OR the pan-overlay (which covers it while Esc held).
  // In code mode the canvas is pointer-events:none, so hover is detected on window.
  const el = document.elementFromPoint(ev.clientX, ev.clientY);
  if (!el || !(el.closest('#canvas-wrap') || el.id === 'pan-overlay')) { hideNodeTooltip(); return; }
  const rect = canvas.getBoundingClientRect();
  const n = hitNode(toWorldX(ev.clientX - rect.left), toWorldY(ev.clientY - rect.top));
  const text = n && [n.errText, n.warnText].filter(Boolean).map((s) => s.trim()).join('\n\n');
  if (text) showNodeTooltip(text, !!(n && n.errText), ev.clientX, ev.clientY);
  else hideNodeTooltip();
}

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

// ---- Engine log panel: drag the top edge to resize, ⌘J to show/hide ----
(function setupConsole() {
  const root = document.documentElement;
  const handle = document.getElementById('console-resize');
  const MIN = 28, MAX = () => Math.round(window.innerHeight * 0.8);
  let lastH = 150, resize = null;

  const setH = (px) => {
    const h = Math.max(MIN, Math.min(MAX(), Math.round(px)));
    root.style.setProperty('--console-h', h + 'px');
    lastH = h;
    if (typeof resize === 'function') resize();   // keep the graph canvas sized
  };
  const hidden = () => document.body.classList.contains('console-hidden');
  const toggleConsole = () => {
    document.body.classList.toggle('console-hidden');
    if (!hidden()) setH(lastH);
    if (typeof resize === 'function') resize();
  };

  handle.addEventListener('mousedown', (e) => {
    if (hidden()) return;
    resize = true; e.preventDefault();
    document.body.style.cursor = 'ns-resize';
  });
  window.addEventListener('mousemove', (e) => {
    if (!resize) return;
    setH(window.innerHeight - e.clientY);   // height = distance from cursor to viewport bottom
  });
  window.addEventListener('mouseup', () => { if (resize) { resize = null; document.body.style.cursor = ''; } });

  // ⌘J / Ctrl+J — works everywhere, including code mode and while typing.
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') { e.preventDefault(); toggleConsole(); }
  }, true);
})();

// ---- Floating live-preview panel: drag by header, ✕ stops the stream ----
(function setupPreviewFloat() {
  const head = document.getElementById('preview-head');
  const closeBtn = document.getElementById('preview-close');
  let drag = null;
  head.addEventListener('mousedown', (e) => {
    if (e.target === closeBtn) return;
    const r = previewFloat.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    // Switch from right/bottom anchoring to explicit left/top for dragging.
    previewFloat.style.right = 'auto'; previewFloat.style.bottom = 'auto';
    previewFloat.style.left = r.left + 'px'; previewFloat.style.top = r.top + 'px';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const w = previewFloat.offsetWidth, h = previewFloat.offsetHeight;
    const x = Math.max(4, Math.min(window.innerWidth - w - 4, e.clientX - drag.dx));
    const y = Math.max(4, Math.min(window.innerHeight - h - 4, e.clientY - drag.dy));
    previewFloat.style.left = x + 'px'; previewFloat.style.top = y + 'px';
  });
  window.addEventListener('mouseup', () => { drag = null; });
  closeBtn.addEventListener('click', () => rtcStop('closed by user'));
})();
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
  // Defensive: never surface the editor's own WebRTC helper ops as graph nodes
  // (they're also filtered TD-side; this covers an older handler).
  snap = { ...snap, ops: snap.ops.filter((o) => !o.id.startsWith('tdide_')) };
  for (const o of snap.ops) {
    const inlets = Math.max(MULTI_IN[o.type] || 1, ...(o.inputs || []).map((i) => i.inlet + 1), 1);
    mCreate({ id: o.id, type: o.type, family: o.family, x: o.x, y: o.y,
      inlets, error: o.error, warning: o.warning, errText: o.errorText, warnText: o.warningText }, false);
  }
  for (const o of snap.ops) for (const inp of (o.inputs || [])) mConnect({ from: inp.from, to: o.id, inlet: inp.inlet }, false);
  paramRefs = (snap.refs || []).filter((r) => nodes.has(r.from) && nodes.has(r.to));
  if (dslEditor && window.monaco) updateDslMarkers();   // refresh TD-error squiggles in the editor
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
  paramRefs = computeLocalRefs();
  bumpNextId(); refreshInspector(); fitView();
  log(`loaded ${(obj.nodes || []).length} nodes`);
  if (wsConnected) pushGraphToEngine();
}
function newGraph() {
  nodes.clear(); edges = []; paramRefs = []; selected.clear(); undoStack.length = 0; redoStack.length = 0; nextId = 1;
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
  else if (action === 'prune') dslApply();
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

// Ship the current webserver_callbacks.py into TD and restart its server. TD
// drops the socket on restart; the bridge auto-reconnects and re-hydrates.
async function pushCallbacks() {
  if (!wsConnected) { log('not connected to TD', true); return; }
  log('pushing callbacks to TD…');
  const res = await window.td.reloadCallbacks();
  if (res && res.ok) {
    log(`callbacks pushed (${res.bytes || '?'} bytes → ${res.callbacksDAT || 'TD'}); restarting server, reconnecting…`);
  } else {
    const err = (res && res.error) || 'unknown error';
    log(`push callbacks failed: ${err}`, true);
    if (/unknown op/.test(err)) log('TD is running an older handler — paste webserver_callbacks.py once, then this button works.', true);
  }
}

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
  else if (act === 'pushcb') pushCallbacks();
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
  if (!wsConnected && was) { rtcStop('engine disconnected'); atlasStop('engine disconnected'); rtc.disabled = false; }  // drop streams; re-arm
});

let didInitialPull = false;   // Pull TD → editor once on load, so it starts in sync
async function onConnected() {
  network = cfg.target; renderBreadcrumb();
  const cat = await cmd({ op: 'listOpTypes' });
  if (cat && cat.ok && cat.catalog) buildPalette(cat.catalog);
  const snap = await cmd({ op: 'snapshot' });
  if (snap && snap.ok && snap.ops && snap.ops.length) {
    hydrate(snap);
    // On the first connect of the session, mirror TD into the DSL editor so the
    // code always starts in sync with the live network (not the placeholder).
    // Gated to the initial load so a later reconnect never clobbers edits.
    if (!didInitialPull) { didInitialPull = true; try { await dslPull(); } catch (e) { log('initial pull failed: ' + e.message, true); } }
  } else { log('TD network empty — pushing local graph'); pushGraphToEngine(); }
}

window.td.onEvent((evt) => {
  switch (evt.kind) {
    case 'ack':     if (evt.transport === 'stub') break; log(`ack ${evt.command?.op || ''}`.trim()); break;
    case 'info':    log(evt.message); break;
    case 'error':   log(evt.message, true); break;
    case 'cook':    break;
    case 'latency': latencyEl.textContent = `${evt.ms}ms`; break;
    case 'external-change': scheduleAutoRefresh(); break;
    case 'rtc':
      if (evt.id === ATLAS_ID) {
        if (evt.sub === 'offer') atlasOnOffer(evt.sdp);
        else if (evt.sub === 'ice') atlasOnIce(evt.candidate);
        else if (evt.sub === 'error') atlasStop(evt.message || 'TD signaling error');
      } else if (evt.sub === 'offer') rtcOnOffer(evt.id, evt.sdp);
      else if (evt.sub === 'ice') rtcOnIce(evt.id, evt.candidate);
      else if (evt.sub === 'error') rtcStop(evt.message || 'TD signaling error');
      break;
    default:        if (evt.message) log(evt.message);
  }
});

// ===========================================================================
//  Live TOP thumbnails (push-dirty when available, else poll all)
// ===========================================================================
// Live thumbnails stream automatically whenever the engine is connected.
let liveOn = false, liveTimer = null, chopTimer = null;
const THUMB_MS = 400;
const CHOP_MS = 100;   // CHOP waveforms poll faster for smooth motion
function setLive(on) {
  liveOn = on;
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  if (chopTimer) { clearInterval(chopTimer); chopTimer = null; }
  if (on) {
    tickThumbs(); liveTimer = setInterval(tickThumbs, THUMB_MS);
    tickChops(); chopTimer = setInterval(tickChops, CHOP_MS);
  }
}
async function tickThumbs() {
  if (!wsConnected) return;
  atlasMaintain();                 // keep the all-nodes atlas in sync with the graph
  if (atlas.live) return;          // atlas provides every node's preview → skip JPEG
  const dirtyRes = await cmd({ op: 'pollDirty' });
  let ids;
  if (dirtyRes && dirtyRes.ok && Array.isArray(dirtyRes.dirty)) ids = dirtyRes.dirty;   // push mode
  else ids = [...nodes.values()].filter(previewable).map((n) => n.id);     // poll all previewable
  // keep the viewer's node fresh — unless it's already live over WebRTC
  const liveViewer = rtc.pc && rtc.id === viewerNodeId && rtc.haveRemote;
  if (viewerNodeId && !liveViewer && !ids.includes(viewerNodeId)) ids = [...ids, viewerNodeId];
  for (const id of ids) fetchThumb(id);
}
const CHOP_HIST = 120;   // rolling-history length for value CHOPs

// Fold one chopData response into a node's plotting model, TouchDesigner-style:
//  - time-sliced CHOP (LFO, audio, noise-in-time): the buffer is just this
//    frame's slice, so roll the current value(s) into a scope → value moving.
//  - non-time-sliced CHOP: the buffer IS a waveform → plot it across its length.
function ingestChop(n, res) {
  const rolling = !!res.timeSlice;
  if (!n.chop || n.chop.rolling !== rolling || n.chop.channels.length !== res.channels.length) {
    n.chop = { rolling, channels: res.channels.map((c) => ({ name: c.name, hist: [] })) };
  }
  res.channels.forEach((c, i) => {
    const ch = n.chop.channels[i]; if (!ch) return;
    if (rolling) {
      ch.hist.push(c.vals[c.vals.length - 1]);            // current value → scope
      if (ch.hist.length > CHOP_HIST) ch.hist.shift();
    } else {
      ch.hist = c.vals.slice();                           // buffer → waveform
    }
  });
}

// One batched poll of every CHOP node's channel data → live waveforms.
let chopInFlight = false;
async function tickChops() {
  if (!wsConnected || chopInFlight) return;
  const ids = [...nodes.values()].filter(isChop).map((n) => n.id);
  if (!ids.length) return;
  chopInFlight = true;
  try {
    const res = await cmd({ op: 'chopData', ids });
    if (!res || res.ok === false || !res.data) return;
    let any = false;
    for (const id of ids) { const n = nodes.get(id); if (n && res.data[id]) { ingestChop(n, res.data[id]); any = true; } }
    if (any) draw();
  } finally { chopInFlight = false; }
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
async function applyDSLGraph(graph) {
  if (!graph) return;
  if (!wsConnected) { applyDSLLocal(graph); return; }
  const top = graph.network || network;
  const netOf = (n) => n.network || top;
  // The DSL is the single source of truth. Snapshot every network the graph
  // touches PLUS the top network (so an emptied top still prunes), then let the
  // pure planner (tested in tools/test-handoff.js) produce the exact command
  // sequence that makes TD match the graph — create/update, wire, delete, unwire.
  const nets = [...new Set([top, ...graph.nodes.map(netOf)])];
  const existingByNet = {};
  for (const net of nets) {
    const snap = await cmd({ op: 'snapshot', network: net });
    existingByNet[net] = (snap && snap.ops) || [];
  }
  for (const c of window.TDDSL.planApply(graph, existingByNet, { network: top })) await cmd(c);
  await refreshFromTD({ preserveView: true, quiet: true });
  const comps = new Set(nets).size - 1;
  log(`applied DSL → TD: ${graph.nodes.length} ops, ${graph.edges.length} wires${comps > 0 ? `, ${comps} sub-network(s)` : ''}`);
}

function applyDSLLocal(graph) {
  nodes.clear(); edges = []; selected.clear(); undoStack.length = 0; redoStack.length = 0;
  const top = graph.network || network;
  // Offline the canvas shows one network — the top level. Nested COMP contents
  // appear when connected (enter the COMP) or via Pull.
  const topNodes = graph.nodes.filter((n) => (n.network || top) === top);
  const topIds = new Set(topNodes.map((n) => n.id));
  for (const n of topNodes) {
    const pars = {};
    for (const [k, v] of Object.entries(n.pars || {})) pars[k] = (v && v.__expr !== undefined) ? ('=' + v.__expr) : v;
    mCreate({ id: n.id, type: n.type, family: n.family, x: n.x, y: n.y, inlets: n.inlets, pars }, false);
  }
  for (const e of graph.edges) if ((e.network || top) === top && topIds.has(e.from) && topIds.has(e.to)) mConnect(e, false);
  paramRefs = computeLocalRefs();
  bumpNextId(); refreshInspector(); fitView();
  log(`applied DSL locally: ${graph.nodes.length} ops (offline — connect to push to TD)`);
}

// Offline reference links: scan local param values for op('X') expressions
// (TD computes the same list into snapshot.refs when connected).
function computeLocalRefs() {
  const out = [], seen = new Set(), re = /op\((['"])(.+?)\1\)/g;
  for (const n of nodes.values()) {
    for (const v of Object.values(n.pars || {})) {
      if (typeof v !== 'string') continue;
      let m; re.lastIndex = 0;
      while ((m = re.exec(v))) {
        const src = m[2].split('/').pop();
        const key = src + '>' + n.id;
        if (nodes.has(src) && src !== n.id && !seen.has(key)) { seen.add(key); out.push({ from: src, to: n.id }); }
      }
    }
  }
  return out;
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

// ---- DSL parameter autocomplete -------------------------------------------
// Per-type parameter lists, fetched once from TD (which introspects a temp op)
// and cached. DSL tuplet aliases (color→rgb, t→translate, …) are added so the
// sugar names complete too.
const typeParCache = {};   // type -> [{name, detail, doc, label}] | null
const TUPLET_ALIAS = { color: ['rgb'], t: ['translate'], r: ['rotate'], s: ['scale'], resolution: ['res'], resolutionw: ['res', 'resolution'] };
async function fetchTypePars(type) {
  if (typeParCache[type]) return typeParCache[type];
  if (!wsConnected) return null;
  const res = await cmd({ op: 'describeType', type });
  if (!res || res.ok === false || !Array.isArray(res.pages)) return null;   // don't cache failures
  const items = [], seen = new Set();
  const add = (name, detail, doc, label) => { if (name && !seen.has(name)) { seen.add(name); items.push({ name, detail, doc, label }); } };
  for (const pg of res.pages) for (const p of (pg.pars || [])) {
    const doc = (p.menu && p.menu.length) ? ('options: ' + p.menu.join(', ')) : (p.label || '');
    add(p.name, `${pg.name}${p.type ? ' · ' + p.type : ''}`, doc, p.label);
    (TUPLET_ALIAS[p.name] || []).forEach((al) => add(al, `${pg.name} · alias of ${p.name}`, doc, p.label));
    if (Array.isArray(p.members) && p.members.length > 1)
      for (const m of p.members) add(typeof m === 'string' ? m : m.name, `${pg.name} · ${p.name} member`, '', '');
  }
  typeParCache[type] = items;
  return items;
}

// What is the cursor sitting in: an op's params object, a value slot, or free
// (statement) position? Returns { kind:'params'|'value'|'top', type }.
function dslCompletionContext(text, offset) {
  let d = 0, braceIdx = -1;
  for (let i = offset - 1; i >= 0; i--) { const c = text[i]; if (c === '}') d++; else if (c === '{') { if (d === 0) { braceIdx = i; break; } d--; } }
  if (braceIdx < 0) return { kind: 'top', type: null };
  // owner type = identifier before the '(' that encloses this '{'
  let pd = 0, parenIdx = -1;
  for (let i = braceIdx - 1; i >= 0; i--) { const c = text[i]; if (c === ')') pd++; else if (c === '(') { if (pd === 0) { parenIdx = i; break; } pd--; } }
  let type = null;
  if (parenIdx >= 0) { let j = parenIdx - 1; while (j >= 0 && /\s/.test(text[j])) j--; let e = j + 1; while (j >= 0 && /[\w$]/.test(text[j])) j--; type = text.slice(j + 1, e) || null; }
  // inside an array/paren within the braces → value position; after ':' → value
  let inBracket = 0;
  for (let i = braceIdx + 1; i < offset; i++) { const c = text[i]; if (c === '[' || c === '(') inBracket++; else if (c === ']' || c === ')') inBracket--; }
  let j = offset - 1; while (j > braceIdx && /\s/.test(text[j])) j--;
  const valueCtx = inBracket > 0 || text[j] === ':';
  return { kind: valueCtx ? 'value' : 'params', type };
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
    triggerCharacters: ['{', ',', ' ', '.', '[', ':'],
    async provideCompletionItems(model, position) {
      const K = monaco.languages.CompletionItemKind;
      const rule = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
      const text = model.getValue();
      const ctx = dslCompletionContext(text, model.getOffsetAt(position));
      const suggestions = [];
      const vars = () => Object.keys(buildDSLVarMap(text));

      if (ctx.kind === 'params') {
        const pars = ctx.type ? await fetchTypePars(ctx.type) : null;
        if (pars) for (const p of pars)
          suggestions.push({ label: p.name, kind: K.Property, insertText: `${p.name}: `,
            detail: p.detail, documentation: p.doc, sortText: '0' + p.name });
        else if (ctx.type && !wsConnected)
          suggestions.push({ label: '(connect to TD for parameters)', kind: K.Text, insertText: '' });
      }
      if (ctx.kind === 'value' || ctx.kind === 'params') {
        // op refs (for CHOP→param expressions like ramp[0]) and expr()
        for (const v of vars()) suggestions.push({ label: v, kind: K.Variable, insertText: v, sortText: '1' + v });
        suggestions.push({ label: 'expr', kind: K.Keyword, insertText: 'expr($1)', insertTextRules: rule, sortText: '2expr' });
      }
      if (ctx.kind === 'top') {
        for (const t of allDSLTypes())
          suggestions.push({ label: t, kind: K.Function, insertText: `${t}({ $1 })`, insertTextRules: rule, detail: window.TDDSL.familyOf(t) });
        for (const v of vars()) suggestions.push({ label: v, kind: K.Variable, insertText: v, sortText: '1' + v });
        ['at', 'set'].forEach((m) => suggestions.push({ label: m, kind: K.Method, insertText: m }));
        suggestions.push({ label: 'expr', kind: K.Keyword, insertText: 'expr' });
      }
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
    dslEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => dslApply());
    dslEditor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Enter, () => dslApply());
    // Cursor / selection in the DSL drives selection + framing on the canvas.
    dslEditor.onDidChangeCursorSelection(() => syncSelectionFromDSL());
    dslEditor.onDidChangeModelContent(() => scheduleSiteRebuild());
    setupInlineScrub(monaco, dslEditor);   // Strudel-style drag-on-number sliders
  }
  setDslStatus('');
  rebuildDSLSites();
  requestAnimationFrame(() => dslEditor.layout());
}

// The number / boolean token covering a 1-based column in a line, or null.
function tokenAt(lineText, column, re) {
  let m; re.lastIndex = 0;
  while ((m = re.exec(lineText))) {
    const s = m.index, e = m.index + m[0].length;
    if (column - 1 >= s && column - 1 <= e) return { start: s + 1, end: e + 1, text: m[0] };
  }
  return null;
}
// Drag horizontally on a number to scrub it, or on true/false to toggle it
// (Strudel-style), live-applying to TD. A plain click still places the cursor.
let scrubApplyTimer = null;
function scheduleScrubApply() { clearTimeout(scrubApplyTimer); scrubApplyTimer = setTimeout(() => dslApply(), 120); }
function setupInlineScrub(monaco, editor) {
  const dom = editor.getDomNode(); if (!dom) return;
  let cand = null, scrubbing = false;
  const replace = (c, str) => {
    editor.executeEdits('scrub', [{ range: new monaco.Range(c.line, c.start, c.line, c.end), text: str, forceMoveMarkers: true }]);
    c.end = c.start + str.length;
  };
  dom.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const t = editor.getTargetAtClientPoint(e.clientX, e.clientY);
    if (!t || !t.position) return;
    const line = editor.getModel().getLineContent(t.position.lineNumber);
    const num = tokenAt(line, t.position.column, /-?\d+(?:\.\d+)?/g);
    const bool = num ? null : tokenAt(line, t.position.column, /\b(?:true|false)\b/g);
    if (!num && !bool) return;        // not a number/boolean → let Monaco handle it
    e.preventDefault(); e.stopPropagation();
    if (num) {
      const decimals = (num.text.split('.')[1] || '').length;
      cand = { kind: 'num', line: t.position.lineNumber, start: num.start, end: num.end, downX: e.clientX,
        value: parseFloat(num.text), step: decimals > 0 ? Math.pow(10, -decimals) : 1, decimals, pos: t.position };
    } else {
      cand = { kind: 'bool', line: t.position.lineNumber, start: bool.start, end: bool.end, downX: e.clientX, pos: t.position };
    }
    scrubbing = false;
  }, true);
  window.addEventListener('mousemove', (e) => {
    if (!cand) return;
    const dx = e.clientX - cand.downX;
    if (!scrubbing && Math.abs(dx) < 3) return;
    scrubbing = true; document.body.style.cursor = 'ew-resize';
    if (cand.kind === 'bool') {
      const str = dx > 0 ? 'true' : 'false';   // slide right = true, left = false
      const cur = editor.getModel().getValueInRange(new monaco.Range(cand.line, cand.start, cand.line, cand.end));
      if (cur !== str) { replace(cand, str); scheduleScrubApply(); }
    } else {
      const per = e.shiftKey ? 12 : 3;   // pixels per step (shift = fine)
      const v = cand.value + (dx / per) * cand.step;
      replace(cand, cand.decimals > 0 ? v.toFixed(cand.decimals) : String(Math.round(v)));
      scheduleScrubApply();
    }
    e.preventDefault();
  });
  window.addEventListener('mouseup', () => {
    if (!cand) return;
    if (!scrubbing) editor.setPosition(cand.pos);   // was a click → place cursor
    else { document.body.style.cursor = ''; dslApply(); }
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

// Apply the DSL as the authoritative graph: TD is made to match it exactly
// (creates, updates, and removes ops/wires the DSL no longer has).
async function dslApply() {
  if (!dslEditor) return;
  setDslStatus('evaluating…', '#e0a92b');
  const res = await window.dsl.eval(dslEditor.getValue(), catalog);
  if (!res || !res.ok) { showDslError(res && res.error); setDslStatus('error', '#d1493f'); return; }
  clearDslError();
  await applyDSLGraph(res.graph);
  rebuildDSLSites();
  setDslStatus('applied', '#3fb950');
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
document.getElementById('updateBtn').addEventListener('click', () => dslApply());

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
  updateDslMarkers(res);
}

// Render errors in the editor as native Monaco markers (squiggle + hover):
//  - a DSL typo / eval failure (e.g. `constnatTOP(...)` → "constnatTOP is not
//    defined"), located at the offending token; and
//  - each operator's live TD error/warning, mapped onto the op's source site.
function updateDslMarkers(res) {
  if (!dslEditor || !window.monaco) return;
  const monaco = window.monaco, model = dslEditor.getModel();
  if (!model) return;
  const text = model.getValue(), markers = [];
  const rangeAt = (start, end) => {
    const a = model.getPositionAt(start), b = model.getPositionAt(end);
    return { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column };
  };
  if (res && res.ok === false && res.error) {   // typo / syntax / undefined name
    const und = /(\w[\w$]*) is not defined/.exec(res.error);
    let range = null;
    if (und) { const idx = text.indexOf(und[1]); if (idx >= 0) range = rangeAt(idx, idx + und[1].length); }
    if (!range) range = rangeAt(0, Math.min(text.length, 1));
    markers.push({ severity: monaco.MarkerSeverity.Error, message: res.error, ...range });
  }
  for (const s of dslSiteMap) {   // live TD op errors on their sites
    const n = nodes.get(s.id);
    if (!n || !(n.errText || n.warnText)) continue;
    markers.push({ severity: n.errText ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
      message: (n.errText || n.warnText).trim(), ...rangeAt(s.start, s.end) });
  }
  monaco.editor.setModelMarkers(model, 'tddsl', markers);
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
