# Preview streaming: research + the WebRTC live viewer

How TD Node IDE gets preview imagery out of TouchDesigner and into the editor —
where it started, the options considered, and what's implemented now.

## Where it started (still the fallback)

The editor pulls **base64-encoded JPEG stills** of each previewable operator over
the WebServer DAT WebSocket:

- `renderer.js` runs `tickThumbs()` on a 400 ms timer (`THUMB_MS`). Each tick
  calls `pollDirty` (only cooked ops refresh) or falls back to polling every
  previewable node, then `fetchThumb(id)` → `cmd({op:'thumbnail', id})`.
- TD's `_thumbnail()` does `saveByteArray('.jpg')` → base64 → a `data:` URL
  (PIL fallback via `numpyArray`). COMPs resolve to a representative child TOP.
- The renderer decodes the `data:` URL into an `Image` and draws it on the node
  and in the viewer.

Characteristics: **pull, not push**; ~2.5 fps; one JPEG per node per tick;
+33% base64 overhead. Fine for many small node thumbnails, poor for a smooth,
low-latency look at the node you're focused on.

## Options researched

Target constraints: **Electron (Chromium renderer + Node main) on macOS**, TD
running as a **separate app on the same machine**, UI needs **many small
per-node previews + one larger viewer**.

Key reframe: every transport below carries **one** video stream. N node
thumbnails over N live streams is where they all get expensive — so the
per-node grid stays on JPEG (cheap, already works) and only the **focused
viewer** gets a real stream. A future step is an **atlas TOP** (composite all
visible previews into one grid image, stream that once, slice cells in the
renderer) to make many-node live feasible over a single stream.

| Option | Latency / fps | Native module? | macOS effort | Verdict |
|---|---|---|---|---|
| **WebRTC** (Video Stream Out TOP `webrtc` + WebRTC DAT) | ~30–100 ms, 30–60 fps | **None** — Chromium is the peer | Low–Med | ✅ **Chosen** |
| Syphon (Syphon Spout Out TOP + `node-syphon`) | ~8 ms/1080p, GPU-resident | Yes (+ bundle `Syphon.framework`) | Low–Med | Best raw perf; native-addon + notarization cost |
| Shared Mem Out TOP + N-API addon | 1–2 frames, GPU→CPU→GPU | Yes (port `UT_SharedMem`/mutex) | Med–High | Syphon dominates it on macOS |
| NDI (NDI Out TOP + `grandiose`) | tens of ms | Yes (arm64 not turnkey) | Med–High | Network protocol — overkill same-machine |
| TouchEngine (embed the engine) | best possible | Yes (N-API over C ABI) | High–Very High | Different architecture; per-user paid TD license |

Ruled out on macOS: the Video Stream Out TOP's **SRT / RTSP / RTMP / H.264**
modes require an **Nvidia GPU + Windows** (NVENC). Only its **WebRTC** mode runs
on a Mac, and there only **VP8/VP9** (software encode) — which Chromium decodes
natively, so the receiver side is unaffected.

**Why WebRTC won:** no native addon / rebuild / notarization; Chromium is a
stock WebRTC peer; it reuses the WebSocket we already have for signaling; and it
drops the viewer from 400 ms/2.5 fps to sub-100 ms/60 fps.

## What's implemented — the WebRTC live viewer

The **selected node** streams as a real-time WebRTC video track. The per-node
grid thumbnails and the whole-editor JPEG path are untouched and remain the
fallback.

### Signaling (TD is the offerer)

**TD offers, the browser answers.** This matters: if the *browser* offers
`recvonly`, TD can't add its Video Stream Out track to an SDP *answer* (you
can't add m-lines in an answer), so the peer connection reaches `connected` but
carries no video — "connects but black." With TD as the offerer, its sendonly
track is in the offer SDP from the start and the browser receives reliably.

Multiplexed over the existing WebServer DAT WebSocket — no new server:

```
renderer → TD   cmd  rtcStart  { id }            ask TD to open + offer
TD → renderer   evt  rtc:offer  { id, sdp }      TD SDP offer   (async)
renderer → TD   cmd  rtcAnswer { id, sdp }       browser SDP answer
renderer ⇄ TD   rtcIce / rtc:ice { candidate }   trickle ICE, both directions
renderer → TD   cmd  rtcStop   { id }            release TD-side track
```

Requests (`rtcStart`/`rtcAnswer`/`rtcIce`/`rtcStop`) use the normal `reqId` ack
path but **bypass the bridge graph mirror** (`PASSTHROUGH_OPS` in
`td-bridge.js`). TD's offer and ICE candidates are produced **asynchronously**
by the WebRTC DAT, so they come back as unsolicited `{kind:'rtc'}` events
(bridge → `td:event` → renderer `onEvent`).

No STUN/TURN: TD and the editor share a machine, so host (loopback) ICE
candidates suffice.

### Renderer (`src/renderer/renderer.js`)

A small `rtc` state machine drives one `RTCPeerConnection`:

- `rtcStart(id)` — new PC, `addTransceiver('video', {direction:'recvonly'})`,
  create+send offer; `ontrack` swaps the viewer `<canvas>` (JPEG) for the
  `<video>` and shows a **live** badge.
- `rtcOnAnswer` / `rtcOnIce` — apply TD's async answer, then flush ICE buffered
  until the remote description is set.
- `rtcStop(reason)` — close the PC, revert to JPEG, tell TD to free the track.
- A `seq` counter voids in-flight negotiation when the viewer switches fast; an
  answer **timeout** (3.5 s) and any connection failure fall back to JPEG.
- `updateViewer()` starts/stops the stream on selection; disconnecting the
  engine tears it down and re-arms for the next connect.
- Fallbacks are quiet: if TD has **no WebRTC DAT** (or it's an old build / the
  mock), the first `rtcOffer` failure disables WebRTC for the session and the
  viewer just keeps polling JPEGs. `tickThumbs` skips the JPEG poll for a node
  that's already live.

### TouchDesigner (`touchdesigner/`)

- `webserver_callbacks.py` — `rtcOffer` / `rtcIce` / `rtcStop` verbs. `rtcOffer`
  creates a WebRTC DAT connection, spins up a per-node **Video Stream Out TOP**
  (`tdide_vso_<id>`) in WebRTC mode pointed at the node's TOP (COMPs resolve to
  a representative TOP), applies the browser offer, and calls `createAnswer()`.
  Session/connection maps live in WebRTC DAT storage; the requesting WebSocket
  client is stashed there so async callbacks can push back to it.
- `webrtc_callbacks.py` *(new)* — the WebRTC DAT's Callbacks DAT. `onAnswer` /
  `onIceCandidate` push `rtc:answer` / `rtc:ice` to the stored client;
  `onConnectionState` pushes `rtc:error` on failure for an immediate fallback.

**Verified WebRTC DAT API** (WebrtcDAT_Class reference + Derivative forum). TD is
the offerer:

```
conn = webrtc.openConnection()                       # returns a UUID; call before offering
webrtc.addTrack(conn, 'video', 'video')              # REQUIRED: adds the sendonly video m-line to the offer
# point the Video Stream Out TOP at it: par.mode='webrtc', par.webrtc=DAT,
#   par.webrtcconnection=conn, par.webrtcvideotrack='video', par.active=1
webrtc.createOffer(conn)                              # → onOffer callback fires async
# in onOffer(webrtcDAT, conn, localSdp):
#   webrtcDAT.setLocalDescription(conn, 'offer', localSdp)    # must set locally
#   push {kind:'rtc', sub:'offer', sdp:localSdp} to the browser
webrtc.setRemoteDescription(conn, 'answer', browserSdp)       # from the browser's rtcAnswer
# in onIceCandidate(webrtcDAT, conn, candidate, sdpMLineIndex, sdpMid):
#   push {kind:'rtc', sub:'ice', candidate:{candidate,sdpMid,sdpMLineIndex}}
webrtc.addIceCandidate(conn, candidate, sdpMLineIndex, sdpMid)   # browser → TD trickle
```

If negotiation still doesn't go live on your build, print the callback args to
confirm the signatures — the renderer falls back to JPEG on timeout, so a
mismatch degrades gracefully rather than breaking the editor.

### TD setup (once)

1. WebServer DAT on port 9980 with `webserver_callbacks.py` (as before).
2. Create a **WebRTC DAT** at `/project1/webrtc1` (see `WEBRTC_DAT`); point its
   *Callbacks DAT* at a Text DAT holding `webrtc_callbacks.py`. Leave STUN/TURN
   empty. Without this, the editor just keeps using JPEG previews.

## Atlas — live previews for every node (implemented)

The node-graph thumbnails are now live too, over **one** WebRTC stream regardless
of node count:

- **TD** (`_atlas_set` + `layoutTOP`): all previewable node TOPs are wired into a
  single **Layout TOP** (`collayout='exact'`, `numcols=ceil(√N)`, `fit='fitbest'`,
  `outputresolution='custom'` = `cols·cell × rows·cell`). One Video Stream Out TOP
  streams that grid over one connection keyed by `ATLAS_ID` (`__atlas__`). Rewiring
  the Layout inputs as the graph changes just changes the output resolution —
  WebRTC adapts with **no renegotiation**.
- **Renderer**: one hidden `#atlas-video` receives the grid. `drawNode` draws each
  node's cell (`atlasCellRect` → `drawImageCoverRect`) from the atlas frame; a
  ~24fps redraw loop runs while live. `atlasMaintain` (piggybacked on the thumbnail
  tick) re-sends the id set only when it changes. While the atlas is live, JPEG
  polling is skipped entirely — one encoder, one connection, no per-node polling.
- Signaling reuses `rtc:offer`/`rtc:ice`/`rtcAnswer`/`rtcIce`, routed by `id ===
  ATLAS_ID`. The focused **floating viewer** remains its own dedicated stream.

Cell size defaults to 192px (`ATLAS_CELL`). Verified in isolation: a 5-cell 3×2
atlas slices correctly onto per-node boxes.

## Next steps

- Optionally promote a couple of high-priority previews to their own streams.
- Longer term, **Syphon** (`node-syphon`, CPU-readback → `texSubImage2D`) for
  crisp, artifact-free, GPU-fast local previews if the native-addon +
  notarization cost is acceptable; zero-copy IOSurface→WebGPU once Electron's
  `sharedTexture` module stabilizes.

## Sources

Video Stream Out TOP, WebRTC / WebRTC DAT, NDI Out TOP, Syphon Spout Out TOP,
Shared Mem Out TOP, TouchEngine — docs.derivative.ca. `node-syphon`
(benoitlahoz), `grandiose` (rse fork), Electron `sharedTexture` PR #46811.
