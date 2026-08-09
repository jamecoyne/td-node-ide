# TD Node IDE

A custom node-editor IDE that **replaces the TouchDesigner network editor UI**
while using **TouchDesigner as the underlying engine**. This is a stub scaffold:
the editor is fully interactive and mirrors every change to a `TDBridge` that is
currently faked in-memory, so you can run it with no TouchDesigner installed.

## Run

```bash
cd td-node-ide
npm install
npm start
```

The editor **auto-connects** to TouchDesigner (or the mock server below) on
`ws://127.0.0.1:9980` at launch and streams live thumbnails by default. The
connection **status pill** in the top-right is the control: click it to
disconnect, click again to reconnect. If nothing is listening it retries
automatically and the editor keeps working against its in-memory mirror.

### Try the real transport without TouchDesigner

A mock engine speaks the exact same protocol as the TD-side handler:

```bash
npm run mock-td      # terminal 1 — ws://127.0.0.1:9980
npm start            # terminal 2 — then click "Connect engine"
```

Commands round-trip: the mock acks each verb and streams back `cook` events.

## What works today

Editing & canvas
- Pannable / zoomable canvas node editor (Electron + Canvas2D).
- Palette built from TD's operator catalog (`listOpTypes`), or a built-in set offline.
- **Tab** opens a fuzzy operator search menu at the cursor.
- **Multi-input operators** — nodes render N inlets; wire to a specific inlet.
- Multi-select (shift-click / box-select), multi-drag, **copy/paste/duplicate**.
- **Undo/redo** (`⌘Z` / `⌘⇧Z`) — every action is a reversible transaction.
- **Save/load** graphs to JSON (`⌘S` / Load); **New** clears.
- **Sub-network navigation** — double-click a COMP to enter it; breadcrumb to go back.
- Cook **error/warning badges** on nodes.

Graph DSL (code editor)
- **Code-first by default** — the Monaco DSL editor opens on launch and is the
  primary surface; the node graph renders behind it as a live, non-interactive
  background (palette/inspector hidden, canvas input disabled). Opening **Claude**
  swaps the editor aside; closing Claude returns to the DSL.
- JavaScript-flavoured code with syntax highlighting + operator autocomplete.
- **Apply ▸** evaluates the DSL (in the main process) and pushes it to TD
  (create / move / set params / wire); **+Prune** also deletes ops not in the code.
- **Pull** generates DSL from the current patch (round-trips through the engine).
- **Click an operator** (its variable, name, or **type token** — even a specific
  op inside a `.` chain) to select it and smoothly zoom to it on the canvas;
  select a block of code to frame that whole group.
- Works offline against the canvas, and live against TD when connected.

Claude Code
- **Embedded Claude Code panel** — the **Claude ▸** button opens a real `claude`
  session (xterm.js + node-pty) as a right **sidebar** alongside the DSL editor
  (it doesn't hide the code).
- **Live-patch tools via MCP** — the panel auto-registers an MCP server
  (`tools/td-mcp-server.js`) that connects to the same WebServer DAT and exposes
  `td_snapshot / td_create_op / td_set_par / td_connect / td_disconnect /
  td_delete_op / td_describe_op / td_list_op_types`. Ask Claude to change the
  patch and it modifies the **running** network.
- **Auto-refresh** — the MCP server pings the app after each mutating tool, so
  Claude's live edits appear on the canvas automatically (⟳ TD forces it too).

Engine bridge
- **Real WebSocket transport** with ack correlation (`reqId`), auto-reconnect,
  round-trip **latency** readout, and a **stub** fallback so it runs with no TD.
- **Hydrate on connect** — reads TD's existing network (`snapshot`) and rebuilds
  the graph; if TD is empty it pushes the local graph instead. Reconnect-safe
  (never double-creates), and it **adopts TD's real op name** on auto-rename.
- **Live parameters** — real TD schema (`describeOp`), grouped by page, with
  typed widgets: number+slider, **RGB swatch**, **vector**, menu, toggle, pulse,
  string, and an **ƒ expression-mode** toggle per parameter.
- **Live TOP thumbnails** — stream automatically while connected, painting each
  TOP's frame into its node and the **Viewer** pane; refreshes only cooked TOPs
  when the optional cook monitor is installed (`pollDirty`), else polls.
- **WebRTC live viewer** — the *selected* node streams as a real-time video
  track (Video Stream Out TOP + WebRTC DAT) instead of polled JPEGs, signalled
  over the same WebSocket. Sub-100 ms, hardware-decoded; falls back to JPEG when
  the WebRTC DAT isn't set up. Setup + design: [docs/THUMBNAIL-STREAMING.md](docs/THUMBNAIL-STREAMING.md).
- **Live CHOP visualizer** — CHOP nodes plot their channel data on the node,
  time-slice aware like TD: a **time-sliced** CHOP (LFO, audio) rolls its current
  value into a scope (value moving over time); a **non-time-sliced** CHOP plots
  its sample buffer as a waveform. Auto-scaled, per-channel colors (batched
  `chopData` poll, ~10fps).
- **Status badge menu** — auto-connects at launch; click the badge for
  **Reload from TD / Settings… / Disconnect**. File actions (**New / Open / Save**)
  live in the native macOS menu bar.

## Architecture

```
renderer (node editor UI)
   │  window.td.command({ op, ... })      preload.js (contextBridge)
   ▼
main process  ── ipcMain ──▶  TDBridge  ──▶  TouchDesigner engine
                                (stub)        (WebServer DAT / OSC / TCP)
```

- `src/renderer/*` — the UI that replaces TD's node editor.
- `src/main/main.js` — Electron main, wires IPC ⇄ bridge.
- `src/main/preload.js` — the `window.td` API surface.
- `src/bridge/td-bridge.js` — **the seam to TouchDesigner.** Stubbed today.

## Command protocol

The editor speaks a small JSON verb set to the engine. **Mutations** change the
graph (and update the in-memory mirror); **queries** only read (they never touch
the mirror and have no stub answer):

```js
// mutations
{ op: 'createOp', type: 'noiseTOP', id: 'noise1', x, y, pars }
{ op: 'setPar',   id: 'noise1', par: 'period', value: 4 }   // pulse pars auto-.pulse()
{ op: 'moveOp',   id: 'noise1', x, y }
{ op: 'connect',  from: 'noise1', to: 'blur1', inlet: 0 }
{ op: 'disconnect', from, to, inlet }
{ op: 'deleteOp', id: 'noise1' }

// queries (ack carries the payload; never touch the mirror)
{ op: 'describeOp',  id: 'noise1' }       // -> { pages:[{name, pars:[{name,label,type,mode,members,...}]}] }
{ op: 'thumbnail',   id: 'noise1', w, h } // -> { data: 'data:image/jpeg;base64,…', w, h }
{ op: 'snapshot' }                        // -> { network, ops:[{id,type,family,x,y,inputs,error,...}] }
{ op: 'listOpTypes' }                     // -> { catalog: { TOP:[...], CHOP:[...], ... } }
{ op: 'pollDirty' }                       // -> { dirty: ['noiseTOP1', ...] | null }

// WebRTC viewer signaling (forwarded to TD, never touch the mirror; TD is the
// offerer, so its offer + ICE arrive asynchronously as { kind:'rtc', sub:'offer'|'ice' } events)
{ op: 'rtcStart',  id: 'noise1' }          // ask TD to open a connection + offer -> { conn }
{ op: 'rtcAnswer', id: 'noise1', sdp }     // browser SDP answer
{ op: 'rtcIce',    id: 'noise1', candidate }// trickle ICE candidate
{ op: 'rtcStop',   id: 'noise1' }          // release the TD-side track
```

Every command may carry `network: '/project1/geo1'` to operate inside a COMP;
`setPar` may carry `mode: 'expr'` to set an expression instead of a constant.

## Connecting to real TouchDesigner

The bridge (`src/bridge/td-bridge.js`) already implements the WebSocket client.
On the TD side you just need a **WebServer DAT** running the supplied handler:

1. In TouchDesigner, add a **WebServer DAT**.
2. Set **Port** to `9980`.
3. Put the contents of [`touchdesigner/webserver_callbacks.py`](touchdesigner/webserver_callbacks.py)
   into the DAT's callbacks (or a Text DAT it points at).
4. Turn **Active** on. Edit `TARGET` in the handler to pick where ops are created
   (defaults to `/project1`).
5. In the editor, click **Connect engine**.

The handler maps each verb onto the TD API (`root.create`, `n.par`,
`inputConnectors[i].connect`, `.destroy`) and echoes an ack with the same
`reqId`. Bridge internals you don't have to touch:

- **ack correlation** — `send()` resolves when TD acks the matching `reqId`.
- **auto-reconnect** — drops are retried every 2.5 s while "connected" is desired.
- **snapshot-driven sync** — the renderer hydrates from / pushes to TD on connect.
- **stub fallback** — with no socket, commands ack locally so the editor runs.

### Optional: push-based thumbnail refresh

Add an **Execute DAT** running [`touchdesigner/cook_monitor.py`](touchdesigner/cook_monitor.py)
(turn on its **Frame End** callback). The editor then refreshes only TOPs that
actually cooked (`pollDirty`) instead of polling all of them. Without it, the
editor falls back to polling — no error either way.

### Optional: WebRTC live viewer

Create a **WebRTC DAT** at `/project1/webrtc1` and point its **Callbacks DAT** at
a Text DAT holding [`touchdesigner/webrtc_callbacks.py`](touchdesigner/webrtc_callbacks.py)
(leave STUN/TURN empty for localhost). The selected node then streams as a
real-time video track instead of polled JPEGs. Without it, the viewer keeps
using JPEG thumbnails — no error either way. Design notes:
[docs/THUMBNAIL-STREAMING.md](docs/THUMBNAIL-STREAMING.md).

> **Updating a running TD:** paste `webserver_callbacks.py` into the callbacks
> DAT **once**, then use the status-badge menu → **Push callbacks to TD** to ship
> later edits: the editor reads the current file, writes it into the Callbacks
> DAT, and restarts the WebServer DAT (it auto-reconnects). The push is
> syntax-checked before install, so a typo can't brick the server. Manual
> fallback: re-paste, or pulse the WebServer DAT's **Restart**. A TD on an older
> handler (no `reloadCallbacks` verb) replies `unknown op`; paste once, then the
> button works.

## Claude Code integration

Click **Claude ▸**. The app:

1. Writes a project-local `.mcp.json` registering the **td-node-ide** MCP server
   (run as Electron-as-Node, with your current host/port/target in its env).
2. Spawns `claude` in an embedded terminal (node-pty) in the project directory.

The **first** launch, Claude asks you to approve the project MCP server (a normal
one-time trust prompt) — approve it and the `td_*` tools connect to live TD.
Then, e.g.:

> *"add a feedback loop: create a feedbackTOP, wire blur1 into it, and set its
> opacity to 0.9"*

Claude calls `td_create_op` / `td_connect` / `td_set_par` and the ops appear in
TouchDesigner immediately. The editor **auto-refreshes**: the MCP server pings a
local notify channel after each mutating tool, and the canvas re-reads TD
(debounced, keeping your view + selection). **⟳ TD** does the same on demand.

The MCP server is standalone — you can point any MCP client at it:

```bash
TD_HOST=127.0.0.1 TD_PORT=9980 TD_NETWORK=/project1 npm run mcp
```

> **node-pty** is a native module rebuilt for Electron on install. If the panel
> reports it's unavailable, run:
> `npx @electron/rebuild -f -w node-pty` (needs Python with `setuptools`).

## Graph DSL

A small JavaScript-flavoured language ([`src/renderer/dsl.js`](src/renderer/dsl.js))
for describing a TouchDesigner network. Every op type in the engine's catalog is
a factory function; the DSL evaluates to `{ nodes, edges }` which the editor
diffs onto the live patch.

```js
// Just name it — no `const` needed. The variable name becomes the op's TD name.
bg   = noiseTOP({ period: 4, mono: true })         // op named "bg"
blur = blurTOP({ size: 8 })                        // op named "blur"
blurTOP({ size: 2 })                               // no name → TD auto-name (blur1)
x = noiseTOP('override')                           // explicit string still wins

// wiring is implicit in creation — no .to / .from:
blur = bg.blurTOP({ size: 8 })                     // single input: bg → blur
comp = [bg, blur].compositeTOP()                   // multi-input: inlet0=bg, inlet1=blur

// method chaining — each .TYPE() adds the next op downstream and returns it
out = noiseTOP({ period: 4 }).blurTOP({ size: 8 }).levelTOP({ gamma: 1.4 })
// creates noise→blur→level wired in sequence; the name binds the chain result
// (the tail); upstream ops are auto-named.
//
// Wiring is expressed ONLY through construction (a.TYPE() and [a, b].TYPE()) —
// there are no .to/.from methods and no wire()/chain() helpers.

// base COMPs — a JS function body declares the sub-network inside the COMP:
fx = baseCOMP(() => {
  n   = noiseTOP()
  out = n.blurTOP()          // these live INSIDE fx, at /project1/fx
})
lev = fx.levelTOP()          // wired in the PARENT network: fx → lev
// Ops created in the body are nested under the COMP; wiring the COMP itself
// (fx.levelTOP(), [fx, bg].compositeTOP()) happens in the parent network.
// Only COMPs accept a function body — any other family throws. Offline the
// canvas shows one network at a time; nested ops appear on Pull / apply to TD.

// tuplet sugar → real TD params
constantTOP({ color: [1, 0.5, 0] })    // → colorr/colorg/colorb
transformTOP({ t: [0.5, 0, 0] })       // → tx/ty/tz

// expression mode (Python), and explicit layout
const cam = transformTOP({ tx: expr('absTime.seconds') }).at(300, 120)
```

Names resolve in order: an explicit string argument → the declared variable name
→ TouchDesigner's default. Helpers: `chain(...ops)`, `wire(from, to, inlet)`,
`inputs(target, [srcs])`, `expr(code)`, `.to()/.from()/.at()/.set()`. Positions
auto-layout topologically when omitted. Evaluation happens in the **main
process**, so the renderer needs no `unsafe-eval`.

## Testing

```bash
npm test          # bridge + MCP-server + DSL tests (45 assertions)
npm run mock-td   # run the mock engine to click around the editor without TD
```

## Status vs. ROADMAP

Tiers 1–5 of [ROADMAP.md](ROADMAP.md) are implemented. Deliberately deferred:
binary thumbnail frames (JPEG frames are ~2 KB, so base64 is fine for now) and a
truly dynamic op catalog (TD has no clean full enumeration, so the catalog is a
curated list the engine serves — editable in `webserver_callbacks.py`).
