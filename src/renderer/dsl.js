// ---------------------------------------------------------------------------
// TD Node IDE — graph DSL
// A small JavaScript-flavoured DSL for describing a TouchDesigner network.
// Runs in Node (tests / main-process eval) and the renderer. No DOM deps.
//
//   const noise = noiseTOP('bg', { period: 4, mono: true })
//   const blur  = blurTOP({ size: 8 })
//   noise.to(blur)                         // wire bg -> blur (inlet 0)
//   chain(rampTOP(), levelTOP({ gamma: 1.4 }))   // ramp1 -> level1
//   const comp = compositeTOP('comp1')
//   comp.from([noise, blur])               // multi-input: inlet0=bg, inlet1=blur1
//   transformTOP({ t: [0.5, 0, 0], tx: expr('absTime.seconds') })  // tuplet + expression
//
// evaluate(source, {catalog, network}) -> { network, nodes:[{id,type,x,y,pars}], edges:[{from,to,inlet}] }
//   pars values are primitives, or { __expr: '...' } for expression mode.
// codegen(graph) -> source string (structure + positions + params).
// ---------------------------------------------------------------------------

(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.TDDSL = mod;
})(this, function () {
  'use strict';

  const FAMILIES = ['TOP', 'CHOP', 'SOP', 'POP', 'DAT', 'MAT', 'COMP'];
  const FAMILY_RE = new RegExp('(' + FAMILIES.join('|') + ')$');
  const familyOf = (type) => (String(type).match(FAMILY_RE) || [, 'TOP'])[1];
  const labelOf = (type) => String(type).replace(FAMILY_RE, '') || type;

  // A small built-in catalog so the DSL works with no engine connected. When a
  // live catalog is provided it is merged in, so any TD op type is usable.
  const BUILTIN_CATALOG = {
    TOP: ['constantTOP', 'moviefileinTOP', 'noiseTOP', 'rampTOP', 'circleTOP', 'blurTOP',
      'levelTOP', 'transformTOP', 'compositeTOP', 'overTOP', 'feedbackTOP', 'displaceTOP',
      'edgeTOP', 'hsvadjustTOP', 'glslTOP', 'renderTOP', 'switchTOP', 'nullTOP', 'outTOP'],
    CHOP: ['constantCHOP', 'lfoCHOP', 'noiseCHOP', 'mathCHOP', 'filterCHOP', 'patternCHOP',
      'mergeCHOP', 'selectCHOP', 'timerCHOP', 'switchCHOP', 'nullCHOP'],
    SOP: ['circleSOP', 'sphereSOP', 'boxSOP', 'gridSOP', 'noiseSOP', 'transformSOP',
      'copySOP', 'mergeSOP', 'nullSOP'],
    POP: ['pointPOP', 'noisePOP', 'transformPOP', 'nullPOP'],
    DAT: ['textDAT', 'tableDAT', 'executeDAT', 'chopexecuteDAT', 'nullDAT'],
    MAT: ['constantMAT', 'phongMAT', 'pbrMAT', 'wireframeMAT'],
    COMP: ['containerCOMP', 'baseCOMP', 'geometryCOMP', 'cameraCOMP', 'lightCOMP'],
  };

  // Multi-input operators → inlet count (fallback 1).
  const MULTI_IN = { compositeTOP: 4, overTOP: 2, addTOP: 2, multiplyTOP: 2, crossTOP: 3,
    switchTOP: 8, mathCHOP: 2, mergeCHOP: 40, mergeSOP: 40, mergeDAT: 40, switchCHOP: 40 };

  // Tuplet sugar: DSL key -> real TD parameter names.
  const TUPLETS = {
    color: ['colorr', 'colorg', 'colorb'], rgb: ['colorr', 'colorg', 'colorb'],
    t: ['tx', 'ty', 'tz'], translate: ['tx', 'ty', 'tz'],
    r: ['rx', 'ry', 'rz'], rotate: ['rx', 'ry', 'rz'],
    s: ['sx', 'sy', 'sz'], scale: ['sx', 'sy', 'sz'],
    res: ['resolutionw', 'resolutionh'], resolution: ['resolutionw', 'resolutionh'],
  };

  function expr(code) { return { __expr: String(code) }; }

  // Expand tuplet sugar and normalise param values.
  function expandPars(pars) {
    const out = {};
    for (const [k, v] of Object.entries(pars || {})) {
      if (TUPLETS[k] && Array.isArray(v)) {
        TUPLETS[k].forEach((real, i) => { if (v[i] !== undefined) out[real] = v[i]; });
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  // ---- Builder: collects nodes/edges as the DSL runs ----------------------
  function makeBuilder(catalog) {
    const nodes = new Map();   // id -> node
    const edges = [];          // { from, to, inlet }
    const counters = {};
    let placed = false;

    function uniqueName(type) {
      const base = labelOf(type);
      let i = (counters[base] = (counters[base] || 0) + 1);
      let name = `${base}${i}`;
      while (nodes.has(name)) { i++; name = `${base}${i}`; counters[base] = i; }
      return name;
    }

    class Op {
      constructor(type, name, pars) {
        this.type = type;
        this.family = familyOf(type);
        this.id = name || uniqueName(type);
        this._explicit = !!name;   // a string name was given
        this._named = false;       // result-named via __rename
        this.pars = expandPars(pars);
        this.x = null; this.y = null;
        this.inlets = MULTI_IN[type] || 1;
        nodes.set(this.id, this);
      }
      set(pars) { Object.assign(this.pars, expandPars(pars)); return this; }
      at(x, y) { this.x = x; this.y = y; placed = true; return this; }
    }

    function resolve(x) { return x instanceof Op ? x : nodes.get(x); }
    function addEdge(from, to, inlet) {
      const a = resolve(from), b = resolve(to);
      if (!a || !b) throw new Error(`connect: unknown operator (${from} -> ${to})`);
      if (!edges.some((e) => e.from === a.id && e.to === b.id && e.inlet === inlet))
        edges.push({ from: a.id, to: b.id, inlet });
    }
    // Rename an op (and fix edges) so the assigned variable name becomes the op
    // name. Skips ops that were explicitly named or already result-named.
    function renameOp(op, name) {
      if (!(op instanceof Op) || op._explicit || op._named || op.id === name) return op;
      let target = name;
      if (nodes.has(target) && nodes.get(target) !== op) { let i = 2; while (nodes.has(target + i)) i++; target = target + i; }
      const old = op.id;
      nodes.delete(old); op.id = target; nodes.set(target, op); op._named = true;
      for (const e of edges) { if (e.from === old) e.from = target; if (e.to === old) e.to = target; }
      return op;
    }

    // op factory: TYPE('name', pars) for an explicit name, else TYPE(pars).
    function factory(type) {
      return function (a, b) {
        if (typeof a === 'string') return new Op(type, a, b);
        return new Op(type, null, a);
      };
    }
    // [a, b].TYPE(pars) — create a TYPE fed by each array element (inlets 0..n).
    function arrayInto(arr, type, a, b) {
      const child = factory(type)(a, b);
      arr.forEach((src, i) => addEdge(src, child, i));
      return child;
    }

    // Wiring is expressed only through construction: a.TYPE() (single input) and
    // [a, b].TYPE() (multi input). There are no free wiring functions.
    const api = { expr, __rename: (name, op) => renameOp(op, name) };

    // Every catalog type is a factory AND a method on Op, so a.blurTOP() creates
    // a blur fed by a and returns it. (Array.prototype gets the same methods
    // during evaluate() so [a, b].compositeTOP() works — see evaluate.)
    const cat = mergeCatalog(catalog);
    const opTypes = [...new Set(Object.values(cat).flat())];
    for (const t of opTypes) {
      if (!api[t]) api[t] = factory(t);
      if (!Op.prototype[t]) {
        Op.prototype[t] = function (a, b) { const child = factory(t)(a, b); addEdge(this, child, 0); return child; };
      }
    }
    api.op = (type, name, pars) => new Op(type, name, pars);

    return { api, nodes, edges, opTypes, arrayInto, wasPlaced: () => placed };
  }

  function mergeCatalog(catalog) {
    const out = {};
    for (const fam of FAMILIES) out[fam] = [...new Set([...(BUILTIN_CATALOG[fam] || []), ...((catalog && catalog[fam]) || [])])];
    return out;
  }

  // ---- Layout: mirror the code ---------------------------------------------
  // Row (y) = the source line the op is written on, so ops on one line sit in a
  // row and later lines drop lower. Column (x) = dependency depth (longest path
  // from a source), so an op's inputs are always to its left.
  function lineLayout(opList, edges, minLine) {
    const byId = {}; opList.forEach((o) => { byId[o.id] = o; });
    const depth = {}; opList.forEach((o) => { depth[o.id] = 0; });
    let changed = true, guard = 0;
    while (changed && guard++ < 10000) {
      changed = false;
      for (const e of edges) {
        if (byId[e.from] && byId[e.to] && depth[e.to] < depth[e.from] + 1) { depth[e.to] = depth[e.from] + 1; changed = true; }
      }
    }
    const COLW = 200, ROWH = 130, X0 = 80, Y0 = 80;
    const used = new Set();
    for (const o of opList) {
      const row = (o._line != null ? o._line - minLine : 0);
      let col = depth[o.id];
      while (used.has(col + ',' + row)) col++;   // same line + same depth → nudge right
      used.add(col + ',' + row);
      o.x = X0 + col * COLW; o.y = Y0 + row * ROWH;
    }
  }

  // For each assignment `NAME = <expr>` (one per line), declare it (adding `var`
  // if bare) and, on the next line, `__rename("NAME", NAME)` so the variable
  // name becomes the operator's name — whatever the RHS is (a factory call, a
  // chain, or an array-input like `[a, b].compositeTOP()`). The RHS is never
  // rewritten, so comments/parens are untouched.
  function injectNames(src) {
    const out = [];
    for (const line of src.split('\n')) {
      const m = line.match(/^(\s*)(?:(const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?!=)/);
      if (!m) { out.push(line); continue; }
      const indent = m[1], name = m[3];
      const declared = m[2] ? line : `${indent}var ${line.slice(indent.length)}`;
      out.push(declared);
      out.push(`${indent}__rename(${JSON.stringify(name)}, ${name});`);
    }
    return out.join('\n');
  }

  // ---- Evaluate DSL source -> graph ---------------------------------------
  function evaluate(source, opts = {}) {
    const b = makeBuilder(opts.catalog);
    const names = Object.keys(b.api);
    // Install `[a, b].TYPE()` array-input methods for the duration of the eval.
    const installed = [];
    for (const t of b.opTypes) {
      if (!Object.prototype.hasOwnProperty.call(Array.prototype, t)) {
        Object.defineProperty(Array.prototype, t, {
          value: function (a, bb) { return b.arrayInto(this, t, a, bb); },
          configurable: true, enumerable: false, writable: true,
        });
        installed.push(t);
      }
    }
    try {
      const fn = new Function(...names, `"use strict";\n${injectNames(source)}\n`);
      fn(...names.map((n) => b.api[n]));
    } finally {
      for (const t of installed) delete Array.prototype[t];
    }
    const opList = [...b.nodes.values()];
    if (!b.wasPlaced()) {
      // The Nth op-producing TYPE( in the source is the Nth op created, so map
      // each op to the line it's written on.
      const sites = opSites(source);
      const lineOf = (off) => { let l = 0; for (let i = 0; i < off; i++) if (source.charCodeAt(i) === 10) l++; return l; };
      let minLine = Infinity;
      sites.forEach((s, i) => { if (opList[i]) { opList[i]._line = lineOf(s.start); if (opList[i]._line < minLine) minLine = opList[i]._line; } });
      lineLayout(opList, b.edges, isFinite(minLine) ? minLine : 0);
    } else {
      for (const n of opList) if (n.x == null) { n.x = 80; n.y = 80; }
    }
    const nodes = opList.map((n) => ({ id: n.id, type: n.type, family: n.family, x: Math.round(n.x), y: Math.round(n.y), pars: n.pars, inlets: n.inlets }));
    return { network: opts.network || '/project1', nodes, edges: b.edges };
  }

  // ---- Codegen: graph -> DSL source ---------------------------------------
  const RESERVED = new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for',
    'while', 'class', 'new', 'this', 'null', 'true', 'false', 'expr']);

  function codegen(graph) {
    const varName = {}, needsNameArg = {};
    const used = new Set();
    for (const n of graph.nodes) {
      if (/^[A-Za-z_$][\w$]*$/.test(n.id) && !used.has(n.id) && !RESERVED.has(n.id)) {
        varName[n.id] = n.id; needsNameArg[n.id] = false;   // name round-trips as the variable
      } else {
        let v = jsIdent(n.id); while (used.has(v) || RESERVED.has(v)) v += '_';
        varName[n.id] = v; needsNameArg[n.id] = true;       // var != id → explicit name arg
      }
      used.add(varName[n.id]);
    }
    // inputs per node (sorted by inlet), and a topological order.
    const inputs = {};
    for (const n of graph.nodes) inputs[n.id] = [];
    for (const e of graph.edges) if (inputs[e.to]) inputs[e.to].push(e);
    for (const id in inputs) inputs[id].sort((a, b) => a.inlet - b.inlet);
    const order = topoOrder(graph.nodes, graph.edges);

    const lines = [`// ${graph.network || '/project1'} — ${graph.nodes.length} operators`];
    const deferred = [];
    const emitted = new Set();
    for (const id of order) {
      const n = graph.nodes.find((x) => x.id === id);
      const ins = inputs[id];
      const ready = ins.every((e) => emitted.has(e.from));
      const parStr = parsToObject(n.pars);
      const args = [needsNameArg[id] ? `'${id}'` : '', parStr].filter(Boolean).join(', ');
      let rhs;
      if (ins.length && ready) {
        const srcVars = ins.map((e) => varName[e.from]);
        rhs = ins.length === 1
          ? `${srcVars[0]}.${n.type}(${args})`
          : `[${srcVars.join(', ')}].${n.type}(${args})`;
      } else {
        rhs = `${n.type}(${args})`;
        ins.forEach((e) => deferred.push(e));   // cyclic edges can't be expressed functionally
      }
      lines.push(`${varName[id]} = ${rhs}.at(${Math.round(n.x)}, ${Math.round(n.y)})`);
      emitted.add(id);
    }
    if (deferred.length) {
      lines.push('');
      lines.push('// feedback edges below are not expressible in the functional syntax:');
      for (const e of deferred) lines.push(`//   ${varName[e.from]} -> ${varName[e.to]} (inlet ${e.inlet})`);
    }
    return lines.join('\n') + '\n';
  }

  // Kahn topological order; cyclic nodes are appended in their original order.
  function topoOrder(nodes, edges) {
    const indeg = {}, adj = {};
    nodes.forEach((n) => { indeg[n.id] = 0; adj[n.id] = []; });
    edges.forEach((e) => { if (indeg[e.to] !== undefined) { indeg[e.to]++; adj[e.from].push(e.to); } });
    const q = nodes.filter((n) => indeg[n.id] === 0).map((n) => n.id);
    const order = [];
    while (q.length) { const id = q.shift(); order.push(id); for (const t of adj[id]) if (--indeg[t] === 0) q.push(t); }
    const seen = new Set(order);
    for (const n of nodes) if (!seen.has(n.id)) order.push(n.id);
    return order;
  }

  function parsToObject(pars) {
    const keys = Object.keys(pars || {});
    if (!keys.length) return '';
    const parts = keys.map((k) => {
      const v = pars[k];
      if (v && v.__expr) return `${jsKey(k)}: expr(${JSON.stringify(v.__expr)})`;
      return `${jsKey(k)}: ${JSON.stringify(v)}`;
    });
    return `{ ${parts.join(', ')} }`;
  }
  const jsIdent = (s) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) ? s : '_' + String(s).replace(/[^A-Za-z0-9_$]/g, '_'));
  const jsKey = (s) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) ? s : JSON.stringify(s));

  // ---- Locate every op-producing `TYPE(` in source (skipping comments and
  // strings). Returned in source order, which matches op creation order, so the
  // Nth site corresponds to the Nth node in evaluate().nodes — lets the editor
  // map a click on an operator's type token to the op it creates.
  function opSites(text) {
    const sites = [];
    const n = text.length; let i = 0;
    const idStart = (c) => c && /[A-Za-z_$]/.test(c);
    const idPart = (c) => c && /[\w$]/.test(c);
    while (i < n) {
      const c = text[i];
      if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
      if (c === '/' && text[i + 1] === '*') { i += 2; while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < n && text[i] !== q) { if (text[i] === '\\') i++; i++; } i++; continue; }
      if (idStart(c)) {
        let j = i + 1; while (idPart(text[j])) j++;
        const word = text.slice(i, j);
        let k = j; while (k < n && /\s/.test(text[k])) k++;
        if (text[k] === '(' && /(?:TOP|CHOP|SOP|POP|DAT|MAT|COMP)$/.test(word)) sites.push({ start: i, end: j, type: word });
        i = j; continue;
      }
      i++;
    }
    return sites;
  }

  // ---- Extract non-default params from a describeOp schema ----------------
  // Used by "Pull" so generated DSL carries only the params that were changed
  // (plus expression-mode params), keeping the code concise and faithful.
  function parsFromSchema(pages) {
    const pars = {};
    const near = (a, b) => (typeof a === 'number' && typeof b === 'number') ? Math.abs(a - b) < 1e-6 : a === b;
    const keep = (name, value, def) => { if (def === undefined || !near(value, def)) pars[name] = value; };
    for (const pg of pages || []) {
      for (const p of pg.pars || []) {
        if (p.mode === 'EXPRESSION') { if (p.expr) pars[p.name] = { __expr: p.expr }; continue; }
        if (p.type === 'pulse') continue;
        if (p.type === 'color' || p.type === 'vector') {
          for (const m of p.members || []) if (m.value !== undefined) keep(m.name, m.value, m.default);
        } else if (p.value !== undefined) {
          keep(p.name, p.value, p.default);
        }
      }
    }
    return pars;
  }

  return { evaluate, codegen, expr, familyOf, labelOf, BUILTIN_CATALOG, MULTI_IN, mergeCatalog, parsFromSchema, opSites };
});
