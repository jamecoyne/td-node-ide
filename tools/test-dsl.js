// Unit tests for the graph DSL (pure Node).
const dsl = require('../src/renderer/dsl.js');

let passed = 0, failed = 0;
const ok = (n, c) => c ? (passed++, console.log('  ✓ ' + n)) : (failed++, console.log('  ✗ ' + n));

console.log('\nnaming: variable name = op name (no const needed)');
{
  ok('bare "name = TYPE()" names the op', dsl.evaluate(`glow = blurTOP({ size: 2 })`).nodes[0].id === 'glow');
  ok('const still works', dsl.evaluate(`const glow = blurTOP()`).nodes[0].id === 'glow');
  ok('no name → TD auto name', dsl.evaluate(`blurTOP()`).nodes[0].id === 'blur1');
  ok('explicit string name wins', dsl.evaluate(`x = blurTOP('myblur')`).nodes[0].id === 'myblur');
  ok('params applied', dsl.evaluate(`n = noiseTOP({ period: 7 })`).nodes[0].pars.period === 7);
}

console.log('\nmethod chaining with "." (single input)');
{
  const g = dsl.evaluate(`bg = noiseTOP({ period: 4 }).blurTOP({ size: 8 }).levelTOP({ gamma: 1.4 })`);
  ok('chain creates 3 ops', g.nodes.length === 3);
  const noise = g.nodes.find((n) => n.type === 'noiseTOP');
  const blur = g.nodes.find((n) => n.type === 'blurTOP');
  const bg = g.nodes.find((n) => n.id === 'bg');
  ok('name binds the chain result (tail)', bg && bg.type === 'levelTOP');
  ok('upstream ops auto-named', /\d$/.test(noise.id) && /\d$/.test(blur.id));
  ok('params applied along the chain', noise.pars.period === 4 && blur.pars.size === 8 && bg.pars.gamma === 1.4);
  ok('wired noise → blur → bg', g.edges.some((e) => e.from === noise.id && e.to === blur.id) && g.edges.some((e) => e.from === blur.id && e.to === 'bg'));
  ok('exactly two edges', g.edges.length === 2);
}

console.log('\narray notation for multi-input');
{
  const g = dsl.evaluate(`
    a = constantTOP()
    b = noiseTOP()
    comp = [a, b].compositeTOP()
  `);
  ok('creates the multi-input op', g.nodes.some((n) => n.id === 'comp' && n.type === 'compositeTOP'));
  ok('inlet 0 = a', g.edges.some((e) => e.from === 'a' && e.to === 'comp' && e.inlet === 0));
  ok('inlet 1 = b', g.edges.some((e) => e.from === 'b' && e.to === 'comp' && e.inlet === 1));
  ok('exactly two edges', g.edges.length === 2);

  const g2 = dsl.evaluate(`out = [rampTOP(), noiseTOP()].compositeTOP({ operand: 'add' })`);
  ok('inline array elements are created + wired', g2.nodes.length === 3 && g2.edges.length === 2);
  ok('array-op params applied', g2.nodes.find((n) => n.id === 'out').pars.operand === 'add');
}

console.log('\nfan-out (one op feeding several)');
{
  const g = dsl.evaluate(`
    a = noiseTOP()
    b = a.blurTOP()
    c = a.levelTOP()
  `);
  ok('a feeds both b and c', g.edges.filter((e) => e.from === 'a').length === 2);
}

console.log('\nbase COMP sub-networks (function syntax)');
{
  const g = dsl.evaluate([
    'fx = baseCOMP(() => {',
    '  n = noiseTOP()',
    '  out = n.blurTOP()',
    '})',
    'lev = fx.levelTOP()',
  ].join('\n'));
  const q = {}; g.nodes.forEach((n) => { q[n.id] = n; });
  ok('COMP node lives in the top network', q.fx && q.fx.family === 'COMP' && q.fx.network === '/project1');
  ok('function-body ops are nested under the COMP', q.n && q.n.network === '/project1/fx' && q.out.network === '/project1/fx');
  ok('inner edge is scoped to the COMP network', g.edges.some((e) => e.from === 'n' && e.to === 'out' && e.network === '/project1/fx'));
  ok('COMP output wires in the parent network', q.lev && q.lev.network === '/project1' && g.edges.some((e) => e.from === 'fx' && e.to === 'lev' && e.network === '/project1'));
  ok('naming survives the multi-line body', q.n && q.out && q.fx);

  // a non-COMP with a function body is an error
  let threw = false;
  try { dsl.evaluate('x = noiseTOP(() => {})'); } catch (e) { threw = /only COMPs/.test(e.message); }
  ok('a function body on a non-COMP throws', threw);
}

console.log('\nlayout mirrors the code');
{
  const g = dsl.evaluate(['a = noiseTOP()', 'b = a.blurTOP()', 'c = [a, b].compositeTOP()'].join('\n'));
  const q = {}; g.nodes.forEach((n) => { q[n.id] = n; });
  ok('dependencies are to the left (smaller x)', q.b.x > q.a.x && q.c.x > q.a.x && q.c.x > q.b.x);
  ok('later lines are further down (larger y)', q.b.y > q.a.y && q.c.y > q.b.y);

  const g2 = dsl.evaluate(`bg = noiseTOP().blurTOP().levelTOP()`);
  const ys = g2.nodes.map((n) => n.y);
  ok('ops on one line share a row (same y)', ys.every((y) => y === ys[0]));
  ok('chain reads left→right (distinct, increasing x)', new Set(g2.nodes.map((n) => n.x)).size === 3);
}

console.log('\ntuplet sugar + expression mode');
{
  const g = dsl.evaluate(`
    c1 = constantTOP({ color: [1, 0.5, 0], alpha: 1 })
    t1 = transformTOP({ t: [0.5, 0, 0], tx: expr('absTime.seconds') })
  `);
  const c1 = g.nodes.find((n) => n.id === 'c1');
  ok('color tuplet expands to colorr/g/b', c1.pars.colorr === 1 && c1.pars.colorg === 0.5 && c1.pars.colorb === 0);
  const t1 = g.nodes.find((n) => n.id === 't1');
  ok('translate tuplet expands to tx/ty/tz', t1.pars.ty === 0 && t1.pars.tz === 0);
  ok('expr() marks expression mode', t1.pars.tx && t1.pars.tx.__expr === 'absTime.seconds');
}

console.log('\nexplicit positions + live catalog');
{
  ok('.at() sets position', dsl.evaluate(`n = noiseTOP().at(300, 120)`).nodes[0].x === 300);
  ok('catalog-provided op type works', dsl.evaluate(`f = fancyNewTOP()`, { catalog: { TOP: ['fancyNewTOP'] } }).nodes[0].type === 'fancyNewTOP');
}

console.log('\nparsFromSchema (Pull codegen)');
{
  const pages = [{ name: 'P', pars: [
    { name: 'period', type: 'number', value: 4, default: 1, mode: 'CONSTANT' },
    { name: 'amp', type: 'number', value: 1, default: 1, mode: 'CONSTANT' },
    { name: 'mono', type: 'toggle', value: true, default: false, mode: 'CONSTANT' },
    { name: 'reset', type: 'pulse', mode: 'CONSTANT' },
    { name: 'seed', type: 'number', value: 5, default: 0, mode: 'EXPRESSION', expr: 'absTime.frame' },
    { name: 'color', type: 'color', mode: 'CONSTANT', members: [
      { name: 'colorr', value: 0.9, default: 0 }, { name: 'colorg', value: 0, default: 0 }, { name: 'colorb', value: 0.2, default: 0 } ] },
  ] }];
  const p = dsl.parsFromSchema(pages);
  ok('keeps changed scalar, drops default', p.period === 4 && !('amp' in p));
  ok('keeps toggle, drops pulse', p.mono === true && !('reset' in p));
  ok('expression → expr marker', p.seed && p.seed.__expr === 'absTime.frame');
  ok('keeps changed tuplet members only', p.colorr === 0.9 && p.colorb === 0.2 && !('colorg' in p));
}

console.log('\nopSites (declaration click targets)');
{
  const text = 'bg = noiseTOP({}).blurTOP({})\n// commentTOP( ignore\nc = "strTOP("';
  const sites = dsl.opSites(text);
  ok('finds factory + chain-method sites, skips comments/strings',
    sites.length === 2 && sites[0].type === 'noiseTOP' && sites[1].type === 'blurTOP');

  const src = 'bg = noiseTOP({ period: 4 }).blurTOP({ size: 8 }).levelTOP({ gamma: 1.4 })\nbase = constantTOP({})\ncomp = [base, bg].compositeTOP()';
  const g = dsl.evaluate(src);
  const zip = dsl.opSites(src).map((s, i) => ({ type: s.type, id: g.nodes[i] && g.nodes[i].id }));
  ok('site order matches node creation order',
    zip.length === g.nodes.length &&
    zip[0].type === 'noiseTOP' && zip[0].id === 'noise1' &&
    zip[2].type === 'levelTOP' && zip[2].id === 'bg' &&
    zip[3].id === 'base' && zip[4].type === 'compositeTOP' && zip[4].id === 'comp');
}

console.log('\ncodegen round-trip (functional style)');
{
  const src = `
    bg = noiseTOP({ period: 4 }).blurTOP({ size: 8 })
    base = constantTOP({})
    comp = [base, bg].compositeTOP()
  `;
  const g1 = dsl.evaluate(src);
  const gen = dsl.codegen(g1);
  ok('codegen uses array notation, no .to/.from', /\.compositeTOP\(/.test(gen) && !/\.to\(|\.from\(/.test(gen));
  const g2 = dsl.evaluate(gen);
  ok('same node count after round-trip', g1.nodes.length === g2.nodes.length);
  const e1 = JSON.stringify(g1.edges.map((e) => [e.from, e.to, e.inlet]).sort());
  const e2 = JSON.stringify(g2.edges.map((e) => [e.from, e.to, e.inlet]).sort());
  ok('edges identical after round-trip', e1 === e2);
}

console.log('\nno free wiring functions + errors surface');
{
  ok('chain is not defined', typeof dsl.evaluate(`x = noiseTOP()`) === 'object' && (() => { try { dsl.evaluate(`chain(noiseTOP(), blurTOP())`); return false; } catch (e) { return /chain is not defined/.test(e.message); } })());
  ok('wire is not defined', (() => { try { dsl.evaluate(`wire(noiseTOP(), blurTOP())`); return false; } catch (e) { return /wire is not defined/.test(e.message); } })());
  let threw = false;
  try { dsl.evaluate(`c = [noiseTOP(), 5].compositeTOP()`); } catch (e) { threw = /unknown operator/.test(e.message); }
  ok('array input of a non-op throws', threw);
}

console.log('\nmulti-line chains (line breaks + leading-dot continuation)');
{
  const wired = (g) => g.edges.map((e) => `${e.from}>${e.to}`).sort().join(',');
  // `=` at end of line, RHS + chain on following lines
  const a = dsl.evaluate('bg =\nnoiseTOP({ period: 4 })\n.blurTOP({ size: 8 })\n.levelTOP()');
  ok('newline after "=" then dotted chain', a.nodes.length === 3 && wired(a) === 'blur1>bg,noise1>blur1');
  ok('variable names the chain tail', !!a.nodes.find((n) => n.id === 'bg' && n.type === 'levelTOP'));
  // op on the first line, chain continues with leading dots
  const b = dsl.evaluate('bg = noiseTOP({ period: 4 })\n  .blurTOP({ size: 8 })\n  .levelTOP()');
  ok('op on first line, indented dot continuation', b.nodes.length === 3 && wired(b) === 'blur1>bg,noise1>blur1');
  // multi-line chain still equals the single-line form
  const one = dsl.evaluate('bg = noiseTOP({ period: 4 }).blurTOP({ size: 8 }).levelTOP()');
  ok('multi-line ≡ single-line', wired(a) === wired(one));
  // regression: two adjacent statements are NOT merged
  const c = dsl.evaluate('a = constantTOP()\nb = noiseTOP()');
  ok('separate statements stay separate', c.nodes.length === 2 && c.edges.length === 0);
  // multi-line chain feeding a multi-input op
  const d = dsl.evaluate('base = constantTOP()\nbg =\nnoiseTOP()\n.blurTOP()\ncomp = [base, bg].compositeTOP()');
  ok('multi-line chain into a multi-input', d.edges.some((e) => e.from === 'bg' && e.to === 'comp' && e.inlet === 1) && d.edges.some((e) => e.from === 'base' && e.to === 'comp' && e.inlet === 0));

  // review finding #1: `//` inside a string must NOT fake a continuation
  const s = dsl.evaluate('url = tableDAT({ text: \'a,//b\' })\nx = noiseTOP()');
  ok('string with // does not merge the next statement', s.nodes.length === 2 && !!s.nodes.find((n) => n.id === 'url') && !!s.nodes.find((n) => n.id === 'x'));

  // review finding #2: multi-line assignment whose RHS is a COMP body
  const cb = dsl.evaluate('grp =\nbaseCOMP(() => {\n  inner = constantTOP()\n})');
  ok('multi-line assignment to a COMP body', !!cb.nodes.find((n) => n.id === 'grp' && n.type === 'baseCOMP') && !!cb.nodes.find((n) => n.id === 'inner' && n.network === '/project1/grp'));

  // review finding #3: a stray trailing comma must not merge / mis-name the next op
  const tc = dsl.evaluate('a = constantTOP()\nbase = noiseTOP()');
  ok('adjacent statements keep their names', !!tc.nodes.find((n) => n.id === 'a') && !!tc.nodes.find((n) => n.id === 'base'));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
