const { EventEmitter } = require('events');
const WebSocket = require('ws');

// Verbs that only read from the engine — they must NOT touch the graph mirror
// and are meaningless without a live socket (no stub ack).
const QUERY_OPS = new Set(['describeOp', 'describeType', 'thumbnail', 'snapshot', 'listOpTypes', 'pollDirty', 'chopData']);

// Control/signaling verbs that forward to TD but never touch the graph mirror
// (WebRTC viewer negotiation). Like queries, they have no meaningful stub ack.
const PASSTHROUGH_OPS = new Set(['rtcStart', 'rtcAnswer', 'rtcIce', 'rtcStop', 'atlasSet', 'reloadCallbacks']);

/**
 * TDBridge — the seam between this custom editor and the TouchDesigner engine.
 *
 * Two transports:
 *   - 'ws'   : a real WebSocket client that talks to a WebServer DAT running
 *              inside TouchDesigner (see touchdesigner/webserver_callbacks.py).
 *   - 'stub' : an in-memory fake so the editor is fully usable with no TD.
 *
 * The bridge ALWAYS keeps an in-memory mirror of the graph. That mirror is the
 * source of truth for save/load and for re-syncing to TD after a (re)connect.
 * When a 'ws' transport is live, each command is also serialized to the socket
 * and correlated to a TD-side ack by `reqId`.
 *
 * Command verbs the editor emits:
 *   { op: 'createOp',  type: 'noiseTOP', id: 'noise1', x, y, pars }
 *   { op: 'setPar',    id: 'noise1', par: 'period', value: 4 }
 *   { op: 'moveOp',    id: 'noise1', x, y }
 *   { op: 'connect',   from: 'noise1', to: 'blur1', inlet: 0 }
 *   { op: 'disconnect',from, to, inlet }
 *   { op: 'deleteOp',  id: 'noise1' }
 */
class TDBridge extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.opts = { host: '127.0.0.1', port: 9980, path: '/', transport: 'stub' };
    this.state = { ops: {}, connections: [] };

    this.ws = null;
    this._reqId = 1;
    this._pending = new Map();   // reqId -> { resolve, timer }
    this._reconnectTimer = null;
    this._wantConnected = false; // whether the user asked to be connected
    this.ACK_TIMEOUT_MS = 4000;
    this.RECONNECT_MS = 2500;
    this.latencyMs = null;       // last ack round-trip
    this._lastLatencyEmit = 0;
  }

  // --- connection lifecycle ------------------------------------------------

  async connect(opts = {}) {
    this.opts = { ...this.opts, ...opts };

    // Explicit stub mode: no socket, just flip the flag.
    if (this.opts.transport === 'stub') {
      this._wantConnected = false;
      this._teardownSocket();
      this.connected = true;              // "connected" to the fake engine
      this._emitStatus();
      return { ok: true, transport: 'stub', opts: this.opts };
    }

    // Real WebSocket transport.
    this.opts.transport = 'ws';
    this._wantConnected = true;
    return this._openSocket();
  }

  disconnect() {
    this._wantConnected = false;
    this._clearReconnect();
    this._teardownSocket();
    this.connected = false;
    this._emitStatus();
    return { ok: true };
  }

  _openSocket() {
    return new Promise((resolve) => {
      this._teardownSocket();
      const url = `ws://${this.opts.host}:${this.opts.port}${this.opts.path || '/'}`;
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        this._emitStatus(err.message);
        this._scheduleReconnect();
        return resolve({ ok: false, error: err.message, url });
      }
      this.ws = ws;

      ws.on('open', () => {
        this.connected = true;
        this._clearReconnect();
        this._emitStatus();
        this.emit('event', { kind: 'info', message: `connected ${url}` });
        // NOTE: no blind resync here. The renderer reacts to the connected
        // status, pulls a `snapshot`, and decides hydrate-vs-push — which is
        // inherently reconnect-safe (it never double-creates existing ops).
        if (!settled) { settled = true; resolve({ ok: true, transport: 'ws', url }); }
      });

      ws.on('message', (data) => this._onMessage(data));

      ws.on('close', () => {
        this.connected = false;
        this._emitStatus();
        this._failAllPending('socket closed');
        if (this._wantConnected) this._scheduleReconnect();
        if (!settled) { settled = true; resolve({ ok: false, error: 'closed before open', url }); }
      });

      ws.on('error', (err) => {
        this._emitStatus(err.message);
        this.emit('event', { kind: 'error', message: err.message });
        // 'close' will follow and handle reconnect.
        if (!settled) { settled = true; resolve({ ok: false, error: err.message, url }); }
      });
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || !this._wantConnected) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._wantConnected) this._openSocket();
    }, this.RECONNECT_MS);
  }
  _clearReconnect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
  }

  _teardownSocket() {
    if (this.ws) {
      try { this.ws.removeAllListeners(); this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }

  // --- inbound messages from TD -------------------------------------------

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(data.toString()); }
    catch (_) { this.emit('event', { kind: 'raw', data: data.toString() }); return; }

    // Ack correlation.
    if (msg.reqId != null && this._pending.has(msg.reqId)) {
      const p = this._pending.get(msg.reqId);
      clearTimeout(p.timer);
      this._pending.delete(msg.reqId);
      // Round-trip latency for the health indicator (throttled emit).
      this.latencyMs = Date.now() - p.t0;
      const now = Date.now();
      if (now - this._lastLatencyEmit > 1000) {
        this._lastLatencyEmit = now;
        this.emit('event', { kind: 'latency', ms: this.latencyMs });
      }
      p.resolve({ ok: msg.ok !== false, ...msg });
      return;
    }
    // Unsolicited engine event (cook status, par change, error).
    this.emit('event', msg);
  }

  _failAllPending(reason) {
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: reason });
    }
    this._pending.clear();
  }

  // --- outbound commands ---------------------------------------------------

  getState() {
    return { connected: this.connected, transport: this.opts.transport, ...this.state };
  }

  async send(command) {
    if (!command || typeof command !== 'object') {
      return { ok: false, error: 'command must be an object' };
    }
    const isQuery = QUERY_OPS.has(command.op);
    const isPassthrough = PASSTHROUGH_OPS.has(command.op);

    // 1) mutations update the in-memory mirror (queries/signaling never do).
    if (!isQuery && !isPassthrough) {
      const applied = this._applyToMirror(command);
      if (applied.ok === false) return applied;
    }

    // 2) forward to TD if a live socket exists; otherwise ack locally (stub).
    if (this.ws && this.connected && this.ws.readyState === WebSocket.OPEN) {
      return this._sendOverSocket(command);
    }
    // Queries/signaling have no meaningful stub answer — caller falls back.
    if (isQuery || isPassthrough) return { ok: false, error: 'not connected', transport: 'stub' };
    this.emit('event', { kind: 'ack', command, transport: 'stub' });
    return { ok: true, command, transport: 'stub' };
  }

  _sendOverSocket(command) {
    return new Promise((resolve) => {
      const reqId = this._reqId++;
      const payload = JSON.stringify({ ...command, reqId });
      const timer = setTimeout(() => {
        this._pending.delete(reqId);
        // TD received it but didn't ack in time — don't block the UI.
        resolve({ ok: true, command, transport: 'ws', ack: 'timeout' });
      }, this.ACK_TIMEOUT_MS);
      this._pending.set(reqId, { resolve, timer, t0: Date.now() });
      try {
        this.ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(reqId);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  // --- the in-memory mirror ------------------------------------------------

  _applyToMirror(command) {
    switch (command.op) {
      case 'createOp':
        this.state.ops[command.id] = {
          id: command.id, type: command.type,
          x: command.x ?? 0, y: command.y ?? 0, pars: command.pars ?? {},
        };
        break;
      case 'setPar':
        if (this.state.ops[command.id]) this.state.ops[command.id].pars[command.par] = command.value;
        break;
      case 'moveOp':
        if (this.state.ops[command.id]) { this.state.ops[command.id].x = command.x; this.state.ops[command.id].y = command.y; }
        break;
      case 'connect':
        this.state.connections.push({ from: command.from, to: command.to, inlet: command.inlet ?? 0 });
        break;
      case 'disconnect':
        this.state.connections = this.state.connections.filter(
          (c) => !(c.from === command.from && c.to === command.to && c.inlet === (command.inlet ?? 0)));
        break;
      case 'deleteOp':
        delete this.state.ops[command.id];
        this.state.connections = this.state.connections.filter(
          (c) => c.from !== command.id && c.to !== command.id);
        break;
      default:
        return { ok: false, error: `unknown op: ${command.op}` };
    }
    return { ok: true };
  }

  _emitStatus(error) {
    this.emit('status', {
      connected: this.connected,
      transport: this.opts.transport,
      host: this.opts.host,
      port: this.opts.port,
      latencyMs: this.latencyMs,
      error: error || null,
    });
  }
}

module.exports = TDBridge;
