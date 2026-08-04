# TD Node IDE — Roadmap

Status today: Electron editor with a canvas node graph, a WebSocket bridge to a
TouchDesigner WebServer DAT (ack correlation, auto-reconnect, resync, stub
fallback), live parameters (`describeOp`) and live TOP thumbnails (`thumbnail`).
Verbs: `createOp`, `setPar`, `moveOp`, `connect`, `disconnect`, `deleteOp`,
`describeOp`, `thumbnail` (+ `listOps` reserved in the bridge, not implemented).

The list below is roughly in the order I'd build it.

## Tier 1 — Make it a real editor (read, not just write)

1. **Read the existing TD network on connect** (`snapshot` verb).
   Today the editor only *pushes*; it can't open a project that already has ops.
   Add a query that returns every op under `TARGET` — `{id, type, x, y, inputs}` —
   and have the renderer build nodes/edges from it on connect.
   *Files:* `webserver_callbacks.py` (walk `root.children`), `renderer.js` (hydrate).

2. **Adopt TD's real op name after create.**
   `root.create()` auto-renames on collision (`noise1` → `noise2`), which silently
   breaks the id→op mapping (thumbnails/params then fail). `createOp` already
   returns `path`; use the returned name as the node id instead of the requested one.
   *Files:* `renderer.js` `addNode()`, `td-bridge.js` mirror rekey.

3. **Multiple inlets.**
   Many ops take >1 input (`composite`, `math`, `switch`). The node model, drawing,
   hit-testing, and wiring assume a single inlet. Add per-inlet connectors and use
   the `inlet` field that `connect` already carries.
   *Files:* `renderer.js` (node geometry + wire hit-testing).

4. **Idempotent resync / reconnect reconciliation.**
   `_resync()` blindly re-creates every op — on a *reconnect* that collides with
   what TD already has. Make it diff against a `snapshot` (create missing, skip
   existing) or run a clean-and-rebuild under a flag.
   *Files:* `td-bridge.js` `_resync()`.

## Tier 2 — Palette & parameter fidelity

5. **Populate the palette from TD** (`listOpTypes`).
   Kills the two-file hand-edit for every operator. Return TD's operator families
   and types; render the palette (and a Tab/search menu) from that.
   *Files:* `webserver_callbacks.py`, `index.html`/`renderer.js`, `td-bridge.js` (`listOps` is already whitelisted).

6. **Group multi-value parameters.**
   `describeOp` returns `colorr/g/b` as three rows; TD groups them as one `Color`
   parGroup. Emit `parGroup` info and render tuplets as one row (RGB → swatch,
   XYZ → 3 compact fields).
   *Files:* `webserver_callbacks.py` (`o.parGroups`), `renderer.js` `parRow()`.

7. **Parameter expression mode.**
   Support expression/export modes, not just constant values (TD par `.mode`,
   `.expr`). Show a toggle per par and send the mode with `setPar`.

## Tier 3 — Workflow essentials

8. **Save / load graphs.** Persist the in-memory mirror to JSON; optionally trigger
   a TD `.toe` save. Load rehydrates the editor and resyncs.
9. **Undo / redo.** Mutations are already discrete, invertible verbs — keep a command
   stack and emit the inverse (`createOp`↔`deleteOp`, `connect`↔`disconnect`, `setPar`
   with prior value).
10. **Selection UX:** box-select, multi-drag, copy/paste, duplicate.
11. **In-app connection config:** host/port/`TARGET` editable in the UI instead of
    hardcoded `127.0.0.1:9980` / `/project1`.

## Tier 4 — Engine feedback & performance

12. **Push-based cook updates.** Instead of polling all TOPs at 2 fps, have TD push a
    `dirty` event when an op cooks (per-op `cook` callback / a monitored DAT), and
    only refresh those thumbnails. Big win as graphs grow.
13. **Binary thumbnail frames.** Send frames via `webSocketSendBinary` with a tiny
    header instead of base64 (~33% smaller), or downsize server-side to a fixed thumb
    resolution before encoding.
14. **Full-res viewer pane.** Click a TOP to see it large in a dedicated viewer
    (higher-res, higher-fps stream than the node thumbnails).
15. **Cook error/warning surfacing.** Pull `op.errors`/`warnings` and badge nodes in
    red/yellow; stream new errors into the Engine log.

## Tier 5 — Robustness & infra

16. **Automated integration tests** against `tools/mock-td-server.js` (headless) —
    verb round-trips, resync, reconnect, query/mirror isolation.
17. **Sub-network navigation.** Enter/exit COMPs, breadcrumb path, per-network view.
18. **Latency/health indicator.** Show ack round-trip time and reconnect state.

## Known issues to clean up along the way

- `_resync()` is not reconnect-safe (see #4).
- Created-op id mismatch on TD auto-rename (see #2).
- Node positions are one-way (editor→TD, `*0.5` + Y flip); reading them back (#1)
  should round-trip through the same transform.
