// Faithful in-memory model of a TouchDesigner network, matching the real
// WebServer DAT handler semantics (touchdesigner/webserver_callbacks.py):
//   - an input inlet holds AT MOST ONE connection (connect replaces it),
//   - disconnect clears an inlet by (to, inlet) [from is optional],
//   - deleteOp removes an op and every wire touching it,
//   - createOp auto-renames on name collision (net.create behaviour).
// Used by the handoff tests so the DSL → TD sync is verified end to end without
// a live engine. Kept deliberately close to the mock server's model.

function createModel() {
  const ops = {};        // `${net}|${id}` -> { id, net, type, family, x, y, pars }
  const conns = [];      // { net, from, to, inlet }
  const family = (t) => (String(t).match(/(TOP|CHOP|SOP|POP|DAT|MAT|COMP)$/) || [, 'TOP'])[1];
  const key = (net, id) => net + '|' + id;
  const uniqueId = (net, id) => {
    if (!ops[key(net, id)]) return id;
    let i = 1; const base = String(id).replace(/\d+$/, '');
    while (ops[key(net, base + i)]) i++;
    return base + i;
  };

  function apply(cmd) {
    const net = cmd.network || '/project1';
    switch (cmd.op) {
      case 'createOp': {
        const id = uniqueId(net, cmd.id);
        ops[key(net, id)] = { id, net, type: cmd.type, family: family(cmd.type), x: cmd.x, y: cmd.y, pars: { ...(cmd.pars || {}) } };
        return { ok: true, id };
      }
      case 'setPar': {
        const o = ops[key(net, cmd.id)];
        if (!o) return { ok: false, error: 'no op ' + cmd.id };
        o.pars[cmd.par] = cmd.mode === 'expr' ? '=' + cmd.value : cmd.value;
        return { ok: true };
      }
      case 'moveOp': {
        const o = ops[key(net, cmd.id)];
        if (o) { o.x = cmd.x; o.y = cmd.y; }
        return { ok: true };
      }
      case 'connect': {
        const inlet = cmd.inlet || 0;
        for (let i = conns.length - 1; i >= 0; i--)
          if (conns[i].net === net && conns[i].to === cmd.to && conns[i].inlet === inlet) conns.splice(i, 1);
        conns.push({ net, from: cmd.from, to: cmd.to, inlet });
        return { ok: true };
      }
      case 'disconnect': {
        const inlet = cmd.inlet || 0;
        for (let i = conns.length - 1; i >= 0; i--)
          if (conns[i].net === net && conns[i].to === cmd.to && conns[i].inlet === inlet
              && (cmd.from === undefined || conns[i].from === cmd.from)) conns.splice(i, 1);
        return { ok: true };
      }
      case 'deleteOp': {
        delete ops[key(net, cmd.id)];
        for (let i = conns.length - 1; i >= 0; i--)
          if (conns[i].net === net && (conns[i].from === cmd.id || conns[i].to === cmd.id)) conns.splice(i, 1);
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown op ' + cmd.op };
    }
  }

  function snapshot(net) {
    net = net || '/project1';
    const list = Object.values(ops).filter((o) => o.net === net).map((o) => ({
      id: o.id, type: o.type, family: o.family, x: o.x, y: o.y,
      inputs: conns.filter((c) => c.net === net && c.to === o.id).map((c) => ({ from: c.from, inlet: c.inlet })),
    }));
    return { network: net, ops: list };
  }

  // Params aren't part of snapshot() (matching the real handler); expose them
  // separately so tests can assert parameter values after a handoff.
  function paramsOf(net, id) { const o = ops[key(net || '/project1', id)]; return o ? o.pars : null; }

  return { apply, snapshot, paramsOf };
}

module.exports = { createModel };
