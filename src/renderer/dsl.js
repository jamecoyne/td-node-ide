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

  // A live reference to one channel of a CHOP (or any op), produced by indexing
  // an op in the DSL — `ramp[0]` or `ramp.chan('tx')`. It carries the target op
  // so its final (post-rename) name resolves at the end of evaluate().
  function chanRef(target, key) { return { __chanRef: target, __key: key }; }
  function refToExpr(ref) {
    const id = ref.__chanRef.id;
    const k = ref.__key;
    const idx = typeof k === 'number' ? `[${k}]` : `[${JSON.stringify(k)}]`;
    return { __expr: `op(${JSON.stringify(id)})${idx}` };
  }
  // A parameter value → its concrete form. Channel refs (`ramp[0]`) and inline/
  // bare ops (`lfoCHOP({...})`, `ramp`) become live expressions; an inline op
  // used as a value defaults to its first channel, op('name')[0].
  function valToExpr(v) {
    if (v && v.__chanRef) return refToExpr(v);
    if (v && v.__tdOp) return { __expr: `op(${JSON.stringify(v.id)})[0]` };
    return v;
  }
  // Replace any refs/ops left in a pars object with concrete expressions (done
  // after all renames so the op names are final).
  function resolveChanRefs(pars) {
    for (const k in pars) {
      const v = pars[k];
      pars[k] = Array.isArray(v) ? v.map(valToExpr) : valToExpr(v);
    }
  }
  // op('name')[0] / op("name")['tx'] → { id, idx } so codegen can round-trip it
  // back to the pretty `name[0]` form when `name` is a variable in the graph.
  function matchChanRef(s) {
    const m = /^op\((['"])([A-Za-z_$][\w$]*)\1\)(\[\d+\]|\[(['"]).*?\4\])$/.exec(String(s));
    return m ? { id: m[2], idx: m[3] } : null;
  }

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

  const joinNet = (base, id) => base.replace(/\/$/, '') + '/' + id;

  // ---- Builder: collects nodes/edges as the DSL runs ----------------------
  function makeBuilder(catalog, topNet) {
    const nodes = new Map();   // id -> node
    const edges = [];          // { from, to, inlet, network }
    const counters = {};
    let placed = false;
    const netStack = [topNet || '/project1'];   // current network while building
    const curNet = () => netStack[netStack.length - 1];

    function uniqueName(type) {
      const base = labelOf(type);
      let i = (counters[base] = (counters[base] || 0) + 1);
      let name = `${base}${i}`;
      while (nodes.has(name)) { i++; name = `${base}${i}`; counters[base] = i; }
      return name;
    }

    class Op {
      constructor(type, name, pars) {
        this.__tdOp = true;        // marker so module-scope helpers recognise an op value
        this.type = type;
        this.family = familyOf(type);
        this.id = name || uniqueName(type);
        this.network = curNet();   // the network this op lives in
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

    // Wrap an Op so numeric indexing (`op[0]`) and `op.chan(x)` yield a live
    // channel reference; every other access passes straight through, so methods,
    // chaining and `instanceof Op` are unaffected.
    function wrap(op) {
      return new Proxy(op, {
        get(target, key, recv) {
          if (typeof key === 'string') {
            if (/^\d+$/.test(key)) return chanRef(target, Number(key));
            if (key === 'chan') return (k) => chanRef(target, k);
          }
          return Reflect.get(target, key, recv);
        },
      });
    }

    function resolve(x) { return x instanceof Op ? x : nodes.get(x); }
    function addEdge(from, to, inlet) {
      const a = resolve(from), b = resolve(to);
      if (!a || !b) throw new Error(`connect: unknown operator (${from} -> ${to})`);
      if (!edges.some((e) => e.from === a.id && e.to === b.id && e.inlet === inlet))
        edges.push({ from: a.id, to: b.id, inlet, network: a.network });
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
      // If a COMP is renamed, re-path its nested children (built before the rename).
      if (op.family === 'COMP') {
        const oldInner = joinNet(op.network, old), newInner = joinNet(op.network, target);
        for (const child of nodes.values()) {
          if (child.network === oldInner || child.network.startsWith(oldInner + '/'))
            child.network = newInner + child.network.slice(oldInner.length);
        }
        for (const e of edges) if (e.network === oldInner || e.network.startsWith(oldInner + '/'))
          e.network = newInner + e.network.slice(oldInner.length);
      }
      return op;
    }

    // op factory: TYPE('name', pars), TYPE(pars), and for COMPs TYPE(fn) /
    // TYPE('name', fn) where fn builds the COMP's internal network.
    function factory(type) {
      return function (a, b) {
        let name = null, pars = null, fn = null;
        for (const arg of [a, b]) {
          if (typeof arg === 'function') fn = arg;
          else if (typeof arg === 'string') name = arg;
          else if (arg && typeof arg === 'object' && !Array.isArray(arg) && !(arg instanceof Op)) pars = arg;
        }
        const op = new Op(type, name, pars);
        if (fn) {
          if (op.family !== 'COMP') throw new Error(`${type} cannot take a function body (only COMPs define sub-networks)`);
          netStack.push(joinNet(op.network, op.id));
          try { fn(); } finally { netStack.pop(); }
        }
        return wrap(op);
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
    api.op = (type, name, pars) => wrap(new Op(type, name, pars));

    return { api, nodes, edges, opTypes, arrayInto, wasPlaced: () => placed };
  }

  function mergeCatalog(catalog) {
    const out = {};
    for (const fam of FAMILIES) out[fam] = [...new Set([...(BUILTIN_CATALOG[fam] || []), ...((catalog && catalog[fam]) || [])])];
    return out;
  }

  // Any family-suffixed operator CALLED in the source becomes a known type, even
  // if it's absent from the catalog (e.g. webrtcDAT, webserverDAT). This keeps the
  // DSL in sync with every op in a pulled network — no hardcoded list to maintain.
  const CALLED_OP_RE = new RegExp('([A-Za-z_$][\\w$]*(' + FAMILIES.join('|') + '))\\s*\\(', 'g');
  function catalogWithSourceOps(catalog, source) {
    const out = {};
    for (const fam of FAMILIES) out[fam] = [...((catalog && catalog[fam]) || [])];
    let m;
    while ((m = CALLED_OP_RE.exec(source))) {
      const name = m[1], fam = m[2];
      if (!out[fam].includes(name)) out[fam].push(name);
    }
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
  // Net bracket depth change on a line (ignoring strings and comments).
  function bracketDelta(s) {
    let d = 0, i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '/' && s[i + 1] === '/') break;
      if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; } i++; continue; }
      if (c === '(' || c === '[' || c === '{') d++;
      else if (c === ')' || c === ']' || c === '}') d--;
      i++;
    }
    return d;
  }
  // The code portion of a line with string literals collapsed to a placeholder
  // and any line comment removed — string/comment-aware like bracketDelta, so a
  // `//` or an operator inside a string can't fake a line continuation.
  function codeOnly(s) {
    let r = '', i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '/' && s[i + 1] === '/') break;                       // line comment
      if (c === "'" || c === '"' || c === '`') {                      // string → single placeholder token
        const q = c; i++;
        while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
        i++; r += 'S'; continue;
      }
      r += c; i++;
    }
    return r.replace(/\s+$/, '');
  }
  // A statement spills onto the next line when it ends with `=` / `.` / `&&` / `||`
  // / `=>`, or the next code line begins with `.` / `&&` / `||`. (Openers like `(`
  // `[` `{` are handled by bracket depth, so they stay out of this set.)
  const OPEN_END = /(?:[=.]|&&|\|\||=>)$/;
  const CONT_START = /^\s*(?:\.|&&|\|\|)/;
  function injectNames(src) {
    const lines = src.split('\n');
    const nextCont = (i) => {                            // does a following (non-blank) code line continue?
      for (let j = i + 1; j < lines.length; j++) { if (codeOnly(lines[j]) === '') continue; return CONT_START.test(lines[j]); }
      return false;
    };
    const out = [];
    let depth = 0;
    const stack = [];   // deferred renames: { name, indent, level } — fired when the statement completes
    const rename = (name, indent) => out.push(`${indent}__rename(${JSON.stringify(name)}, ${name});`);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const before = depth;
      depth = before + bracketDelta(line);
      // A leading-dot / bare continuation line never matches `NAME =`, so ordinary
      // assignment detection is safe here; nested-body assignments (a COMP fn) are
      // detected too and simply fire before the enclosing statement (LIFO).
      const m = line.match(/^(\s*)(?:(const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?!=)/);
      if (m) {
        out.push(m[2] ? line : `${m[1]}var ${line.slice(m[1].length)}`);
        stack.push({ name: m[3], indent: m[1], level: before });
      } else {
        out.push(line);
      }
      // Fire deferred renames whose statement is now complete: back to its start
      // depth AND this line doesn't end open AND the next line doesn't continue it.
      while (stack.length && depth <= stack[stack.length - 1].level
             && !OPEN_END.test(codeOnly(line)) && !nextCont(i)) {
        const p = stack.pop();
        rename(p.name, p.indent);
      }
    }
    while (stack.length) { const p = stack.pop(); rename(p.name, p.indent); }
    return out.join('\n');
  }

  // ---- Evaluate DSL source -> graph ---------------------------------------
  function evaluate(source, opts = {}) {
    const topNet = opts.network || '/project1';
    const b = makeBuilder(catalogWithSourceOps(opts.catalog, source), topNet);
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
    for (const n of opList) resolveChanRefs(n.pars);   // op names are final now
    const nodes = opList.map((n) => ({ id: n.id, type: n.type, family: n.family, x: Math.round(n.x), y: Math.round(n.y), pars: n.pars, inlets: n.inlets, network: n.network }));
    return { network: topNet, nodes, edges: b.edges };
  }

  // ---- Codegen: graph -> DSL source ---------------------------------------
  const RESERVED = new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for',
    'while', 'class', 'new', 'this', 'null', 'true', 'false', 'expr']);

  // Emit chained expressions rather than a variable per op. An op keeps its own
  // `name = …` variable ONLY when it has a custom name, is used in more than one
  // place (fed to several ops or referenced by a parameter), or sits in a
  // feedback loop; otherwise it's folded inline into the consumer's chain.
  function codegen(graph) {
    const nodes = graph.nodes, edges = graph.edges;
    const byId = {};
    nodes.forEach((n) => { byId[n.id] = n; });

    const inputs = {};
    nodes.forEach((n) => { inputs[n.id] = []; });
    for (const e of edges) if (inputs[e.to]) inputs[e.to].push(e);
    for (const id in inputs) inputs[id].sort((a, b) => a.inlet - b.inlet);

    const edgeConsumers = {};                       // how many ops take this op as input
    nodes.forEach((n) => { edgeConsumers[n.id] = 0; });
    for (const e of edges) if (byId[e.from] && byId[e.to]) edgeConsumers[e.from]++;

    const refCount = {}, paramRefsOf = {};          // op('X') references in parameters
    nodes.forEach((n) => { refCount[n.id] = 0; });
    const REF = /op\((['"])(.+?)\1\)/g;
    for (const n of nodes) {
      const refs = new Set();
      for (const v of Object.values(n.pars || {})) {
        if (v && v.__expr) { let m; REF.lastIndex = 0; while ((m = REF.exec(v.__expr))) { const id = m[2].split('/').pop(); if (byId[id] && id !== n.id) refs.add(id); } }
      }
      paramRefsOf[n.id] = [...refs];
      for (const id of refs) refCount[id]++;
    }

    // feedback detection: an input from a node later in topo order is a back-edge
    const topo = topoOrder(nodes, edges);
    const topoIndex = {}; topo.forEach((id, i) => { topoIndex[id] = i; });
    const inCycle = {};
    for (const n of nodes) inCycle[n.id] = inputs[n.id].some((e) => topoIndex[e.from] > topoIndex[n.id]);

    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isDefault = (n) => new RegExp('^' + esc(labelOf(n.type)) + '\\d+$').test(n.id);
    const hasVar = {}, inlinable = {};
    for (const n of nodes)
      hasVar[n.id] = !isDefault(n) || (edgeConsumers[n.id] + refCount[n.id]) > 1 || refCount[n.id] >= 1 || inCycle[n.id];
    for (const n of nodes)
      inlinable[n.id] = !hasVar[n.id] && edgeConsumers[n.id] === 1 && !inCycle[n.id];

    const idToVar = {}, needsNameArg = {}, used = new Set();
    for (const n of nodes) {
      if (!hasVar[n.id]) continue;
      if (/^[A-Za-z_$][\w$]*$/.test(n.id) && !used.has(n.id) && !RESERVED.has(n.id)) { idToVar[n.id] = n.id; needsNameArg[n.id] = false; }
      else { let v = jsIdent(n.id); while (used.has(v) || RESERVED.has(v)) v += '_'; idToVar[n.id] = v; needsNameArg[n.id] = true; }
      used.add(idToVar[n.id]);
    }

    const deferred = [];
    function buildExpr(n) {
      const args = [needsNameArg[n.id] ? `'${n.id}'` : '', parsToObject(n.pars, idToVar)].filter(Boolean).join(', ');
      const parts = [];
      for (const e of inputs[n.id]) {
        if (topoIndex[e.from] > topoIndex[n.id]) { deferred.push(e); continue; }   // back-edge → comment
        const src = byId[e.from];
        parts.push(inlinable[src.id] ? buildExpr(src) : idToVar[src.id]);
      }
      if (!parts.length) return `${n.type}(${args})`;
      if (parts.length === 1) return `${parts[0]}.${n.type}(${args})`;
      return `[${parts.join(', ')}].${n.type}(${args})`;
    }

    // Roots = ops not folded into someone else's chain. Order them so a root
    // comes after every variable op its expression references.
    const roots = nodes.filter((n) => !inlinable[n.id]);
    function subtreeDeps(n, acc) {
      for (const id of paramRefsOf[n.id]) if (hasVar[id]) acc.add(id);
      for (const e of inputs[n.id]) {
        if (topoIndex[e.from] > topoIndex[n.id]) continue;
        const src = byId[e.from];
        if (hasVar[src.id]) acc.add(src.id);
        else if (inlinable[src.id]) subtreeDeps(src, acc);
      }
    }
    const rootIds = roots.map((r) => r.id), rootSet = new Set(rootIds);
    const indeg = {}, adj = {};
    rootIds.forEach((id) => { indeg[id] = 0; adj[id] = []; });
    for (const rid of rootIds) { const acc = new Set(); subtreeDeps(byId[rid], acc); for (const d of acc) if (rootSet.has(d)) { adj[d].push(rid); indeg[rid]++; } }
    const q = rootIds.filter((id) => indeg[id] === 0);
    const ordered = [];
    while (q.length) { const id = q.shift(); ordered.push(id); for (const t of adj[id]) if (--indeg[t] === 0) q.push(t); }
    for (const id of rootIds) if (!ordered.includes(id)) ordered.push(id);   // cyclic-dep fallback

    const lines = [`// ${graph.network || '/project1'} — ${nodes.length} operators`];
    for (const id of ordered) {
      const expr = buildExpr(byId[id]);
      lines.push(hasVar[id] ? `${idToVar[id]} = ${expr}` : expr);
    }
    if (deferred.length) {
      lines.push('');
      lines.push('// feedback edges below are not expressible in the functional syntax:');
      for (const e of deferred) lines.push(`//   ${e.from} -> ${e.to} (inlet ${e.inlet})`);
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

  // Preferred sugar keys for collapsing a tuplet's members back to an array, so
  // Pull emits `color: [0, 0, 0]` rather than `colorr: 0, colorg: 0, colorb: 0`.
  const PREFERRED_TUPLETS = [
    ['color', ['colorr', 'colorg', 'colorb']],
    ['t', ['tx', 'ty', 'tz']],
    ['r', ['rx', 'ry', 'rz']],
    ['s', ['sx', 'sy', 'sz']],
    ['res', ['resolutionw', 'resolutionh']],
  ];
  function renderVal(v, idToVar) {
    if (v && v.__expr) {
      // Round-trip a plain channel reference back to the pretty `name[0]` form
      // when its target is a variable in this graph; else keep expr(...).
      const ref = idToVar && matchChanRef(v.__expr);
      if (ref && idToVar[ref.id]) return `${idToVar[ref.id]}${ref.idx}`;
      return `expr(${JSON.stringify(v.__expr)})`;
    }
    return JSON.stringify(v);
  }
  function parsToObject(pars, idToVar) {
    const keys = Object.keys(pars || {});
    if (!keys.length) return '';
    // Collapse any tuplet whose members are ALL present into its array sugar.
    const complete = {}, memberOf = {};
    for (const [name, members] of PREFERRED_TUPLETS) {
      if (members.every((m) => m in pars)) { complete[name] = members; members.forEach((m) => { memberOf[m] = name; }); }
    }
    const emitted = new Set(), parts = [];
    for (const k of keys) {
      const tname = memberOf[k];
      if (tname) {
        if (emitted.has(tname)) continue;              // members render once, at the first
        emitted.add(tname);
        parts.push(`${tname}: [${complete[tname].map((m) => renderVal(pars[m], idToVar)).join(', ')}]`);
      } else {
        parts.push(`${jsKey(k)}: ${renderVal(pars[k], idToVar)}`);
      }
    }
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
        if (text[k] === '(' && /(?:TOP|CHOP|SOP|POP|DAT|MAT|COMP)$/.test(word)) sites.push({ start: i, end: j, type: word, paren: k });
        i = j; continue;
      }
      i++;
    }
    // Ops are created in call-EXECUTION order (JS evaluates a call's arguments —
    // hence any inline `TYPE(...)` in them — before the outer call). A call
    // finishes at its matching ')', so sorting by that position yields creation
    // order, which is how sites pair with evaluate().nodes. For flat/chained code
    // this equals source order (a no-op); it only differs when ops are inlined.
    for (const s of sites) s.close = matchParen(text, s.paren);
    sites.sort((a, b) => a.close - b.close);
    return sites;
  }

  // Index of the ')' matching the '(' at `open`, skipping strings and comments.
  function matchParen(text, open) {
    let d = 0, i = open; const n = text.length;
    while (i < n) {
      const c = text[i];
      if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
      if (c === '/' && text[i + 1] === '*') { i += 2; while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < n && text[i] !== q) { if (text[i] === '\\') i++; i++; } i++; continue; }
      if (c === '(') d++;
      else if (c === ')') { d--; if (d === 0) return i; }
      i++;
    }
    return n;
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

  // ---- DSL → TD handoff: plan the commands that make TD match the graph -----
  // Pure and Node-testable. Given the evaluated graph and the current engine
  // state per network (`existingByNet[net] = snapshot.ops[]`), return the ordered
  // command list: create/update ops + params, wire edges, then delete ops and
  // disconnect inlets the graph no longer has. The graph is authoritative.
  function planApply(graph, existingByNet, opts) {
    opts = opts || {};
    const top = (graph && graph.network) || opts.network || '/project1';
    const netOf = (n) => n.network || top;
    const nodes = (graph && graph.nodes) || [];
    const edges = (graph && graph.edges) || [];
    const nets = [...new Set([top, ...nodes.map(netOf)])];
    const existIds = {}, existInlets = {};
    for (const net of nets) {
      const ops = (existingByNet && existingByNet[net]) || [];
      existIds[net] = new Set(ops.map((o) => o.id));
      existInlets[net] = [];
      for (const o of ops) for (const inp of (o.inputs || [])) existInlets[net].push(o.id + '|' + inp.inlet);
    }
    const wanted = {};
    for (const n of nodes) (wanted[netOf(n)] = wanted[netOf(n)] || new Set()).add(n.id);
    const cmds = [];
    for (const n of nodes) {
      const net = netOf(n);
      if (existIds[net] && existIds[net].has(n.id)) cmds.push({ op: 'moveOp', id: n.id, x: n.x, y: n.y, network: net });
      else cmds.push({ op: 'createOp', type: n.type, id: n.id, x: n.x, y: n.y, network: net });
      for (const [par, val] of Object.entries(n.pars || {})) {
        if (val && val.__expr !== undefined) cmds.push({ op: 'setPar', id: n.id, par, value: val.__expr, mode: 'expr', network: net });
        else cmds.push({ op: 'setPar', id: n.id, par, value: val, network: net });
      }
    }
    for (const e of edges) cmds.push({ op: 'connect', from: e.from, to: e.to, inlet: e.inlet, network: e.network || top });
    const wantedInlets = new Set(edges.map((e) => (e.network || top) + '|' + e.to + '|' + e.inlet));
    for (const net of nets) {
      for (const id of existIds[net]) if (!wanted[net] || !wanted[net].has(id)) cmds.push({ op: 'deleteOp', id, network: net });
      for (const k of existInlets[net]) {
        const i = k.indexOf('|'); const to = k.slice(0, i), inlet = k.slice(i + 1);
        if (wanted[net] && wanted[net].has(to) && !wantedInlets.has(net + '|' + to + '|' + inlet))
          cmds.push({ op: 'disconnect', to, inlet: Number(inlet), network: net });
      }
    }
    return cmds;
  }

  return { evaluate, codegen, planApply, expr, familyOf, labelOf, BUILTIN_CATALOG, MULTI_IN, mergeCatalog, parsFromSchema, opSites };
});
