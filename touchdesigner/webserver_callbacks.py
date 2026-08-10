# TouchDesigner-side handler for TD Node IDE.
#
# SETUP (once, inside TouchDesigner):
#   1. Create a WebServer DAT.
#   2. Set its "Port" parameter to 9980 (must match the editor).
#   3. Paste THIS file into the WebServer DAT's callbacks DAT (or point its
#      "Callbacks DAT" parameter at a Text DAT holding this file).
#   4. Set the "Active" parameter on.
#   5. (Optional, for push-based thumbnail refresh) add an Execute DAT running
#      touchdesigner/cook_monitor.py — see that file.
#   6. (Optional, for the WebRTC live viewer) create a WebRTC DAT at
#      /project1/webrtc1 (see WEBRTC_DAT below) and point its "Callbacks DAT" at
#      a Text DAT holding touchdesigner/webrtc_callbacks.py. Leave STUN/TURN
#      empty for localhost. Without this, the editor simply keeps using JPEG
#      thumbnails for the viewer.
#
# Protocol: the editor connects to ws://127.0.0.1:9980/ and streams JSON command
# verbs, each carrying a "reqId". We echo an ack with the same reqId (plus any
# result fields). Commands may carry a "network" path to operate inside a COMP;
# it defaults to TARGET.
TARGET = '/project1'

import json
import base64
import math
import re

THUMB_W, THUMB_H = 200, 150
ATLAS_ID = '__atlas__'      # session key for the single all-nodes atlas stream
ATLAS_CELL = 128            # atlas cell size (px) — small so the encoder holds
                            # a stable resolution instead of oscillating

# --- WebRTC live viewer ------------------------------------------------------
# The editor streams the *selected* node as a real-time WebRTC video track
# instead of polling JPEGs. Create these two operators ONCE (see setup note 6):
#   WEBRTC_DAT : a WebRTC DAT (the peer). Point its "Callbacks DAT" at a Text
#                DAT holding touchdesigner/webrtc_callbacks.py.
#   WEBRTC_NET : the network where per-node Video Stream Out TOPs are created
#                on demand (one per streamed node, named tdide_vso_<id>).
WEBRTC_DAT = '/project1/webrtc1'
WEBRTC_NET = '/project1'
POS = 0.5   # editor pixels -> TD network units (and Y is flipped)

# A catalog the editor uses to build its palette + search menu, so operator
# types live with the engine instead of being hardcoded in the UI.
CATALOG = {
    'TOP': ['constantTOP', 'moviefileinTOP', 'noiseTOP', 'rampTOP', 'circleTOP',
            'blurTOP', 'levelTOP', 'transformTOP', 'compositeTOP', 'overTOP',
            'feedbackTOP', 'displaceTOP', 'edgeTOP', 'hsvadjustTOP', 'glslTOP',
            'renderTOP', 'nullTOP', 'outTOP'],
    'CHOP': ['constantCHOP', 'lfoCHOP', 'noiseCHOP', 'mathCHOP', 'filterCHOP',
             'patternCHOP', 'mergeCHOP', 'selectCHOP', 'timerCHOP', 'nullCHOP'],
    'SOP': ['circleSOP', 'sphereSOP', 'boxSOP', 'gridSOP', 'noiseSOP',
            'transformSOP', 'copySOP', 'mergeSOP', 'nullSOP'],
    'DAT': ['textDAT', 'tableDAT', 'executeDAT', 'chopexecuteDAT', 'nullDAT',
            'webserverDAT', 'webrtcDAT', 'oscinDAT', 'oscoutDAT'],
    'MAT': ['constantMAT', 'phongMAT', 'pbrMAT', 'wireframeMAT'],
    'COMP': ['containerCOMP', 'baseCOMP', 'geometryCOMP', 'cameraCOMP', 'lightCOMP'],
}


def _net(cmd):
    """Resolve the network a command targets (defaults to TARGET)."""
    t = op(cmd.get('network') or TARGET)
    return t if t is not None else op('/')


def _send(webServerDAT, client, obj):
    try:
        webServerDAT.webSocketSendText(client, json.dumps(obj))
    except Exception as e:
        print('TDNodeIDE send failed:', e)


def _to_td(x, y):
    return float(x) * POS, -float(y) * POS


def _from_td(nx, ny):
    return nx / POS, -ny / POS


def _resolve_type(type_name):
    """Map 'noiseTOP' -> TD's operator type class (family-suffixed, guarded)."""
    if not any(type_name.endswith(f) for f in ('TOP', 'CHOP', 'SOP', 'DAT', 'MAT', 'COMP')):
        return None
    try:
        return eval(type_name)          # noqa: S307 - names are family-suffixed
    except Exception:
        return None


# ---- parameter introspection ----------------------------------------------

def _mode_name(p):
    try:
        return p.mode.name          # CONSTANT / EXPRESSION / EXPORT / BIND
    except Exception:
        return 'CONSTANT'


def _widget(p):
    """Type-specific fields for one scalar parameter (incl. its default)."""
    d = {}
    try:
        if p.isMenu:
            d['type'] = 'menu'; d['value'] = p.val; d['default'] = p.default
            d['menu'] = list(p.menuNames); d['menuLabels'] = list(p.menuLabels)
        elif p.isToggle:
            d['type'] = 'toggle'; d['value'] = bool(p.eval()); d['default'] = bool(p.default)
        elif p.isPulse or p.isMomentary:
            d['type'] = 'pulse'
        elif p.isNumber:
            d['type'] = 'number'; d['int'] = bool(p.isInt)
            d['value'] = p.eval(); d['default'] = p.default
            d['min'] = p.normMin; d['max'] = p.normMax
        else:
            d['type'] = 'string'; d['value'] = p.val; d['default'] = p.default
    except Exception:
        d['type'] = 'string'; d['value'] = p.val
    return d


def _par_entry(group):
    """One inspector row. `group` is a tuplet's members (1 for scalars)."""
    p = group[0]
    mode = _mode_name(p)
    entry = {'name': p.tupletName, 'label': p.label, 'enabled': bool(p.enable),
             'mode': mode, 'expr': (p.expr if mode == 'EXPRESSION' else '')}
    if len(group) == 1:
        entry.update(_widget(p))
        entry['members'] = [p.name]
        return entry
    # Multi-component tuplet: colors get a swatch, everything else a vector row.
    style = getattr(p, 'style', '')
    entry['type'] = 'color' if style in ('RGB', 'RGBA') else 'vector'
    entry['members'] = [
        {'name': gp.name, 'value': gp.eval(), 'default': gp.default, 'min': gp.normMin, 'max': gp.normMax}
        for gp in group
    ]
    return entry


def _describe(o):
    pages = []
    for pg in o.pages:
        entries, seen = [], set()
        for p in pg.pars:
            if p.readOnly:
                continue
            tn = p.tupletName
            if tn in seen:
                continue
            seen.add(tn)
            group = [gp for gp in pg.pars if gp.tupletName == tn]
            entries.append(_par_entry(group))
        if entries:
            pages.append({'name': pg.name, 'pars': entries})
    err, warn = _issue_text(o.errors), _issue_text(o.warnings)
    return {'family': o.family, 'opType': o.OPType, 'pages': pages,
            'error': bool(err), 'warning': bool(warn),
            'errorText': err, 'warningText': warn}


def _inputs(o):
    res = []
    for i, conn in enumerate(o.inputConnectors):
        for c in conn.connections:      # each is an OutputConnector on the source
            res.append({'from': c.owner.name, 'inlet': i})
    return res


def _issue_text(getter):
    """errors()/warnings() as a single string (they may return str or list)."""
    try:
        v = getter()
    except Exception:
        return ''
    if isinstance(v, (list, tuple)):
        return '\n'.join(str(x) for x in v if x)
    return str(v or '')


_OP_REF_RE = re.compile(r"op\((['\"])(.+?)\1\)")


def _param_refs(o):
    """Sibling op names referenced by this op's expression-mode parameters
    (e.g. a color channel driven by op('ramp')[0]). Only op('name') refs are
    detected — that's what the editor generates for CHOP→parameter links."""
    names = set()
    try:
        pages = o.pages
    except Exception:
        return names
    for pg in pages:
        for p in pg.pars:
            try:
                if p.mode != ParMode.EXPRESSION:
                    continue
                ex = p.expr or ''
            except Exception:
                continue
            for m in _OP_REF_RE.finditer(ex):
                names.add(m.group(2).split('/')[-1])   # last path component
    return names


def _infra_names(webServerDAT):
    """Names of the editor's own comm operators — the WebServer/WebRTC DATs and
    the Text DATs holding their callbacks — so they're hidden from the user's
    graph (and DSL) just like the tdide_ helper ops. Applied only at TARGET."""
    names = {'webserver_callbacks', 'webrtc_callbacks'}   # conventional fallbacks
    for host in (op(WEBRTC_DAT), webServerDAT):
        if host is None:
            continue
        names.add(host.name)
        try:                                   # the "Callbacks DAT" it references
            p = getattr(host.par, 'callbacks', None)
            ref = p.eval() if p is not None else ''
            if ref:
                target = host.op(ref) or op(ref)
                if target is not None:
                    names.add(target.name)
        except Exception:
            pass
    return names


def _comp_preview_op(comp):
    """Pick a TOP inside a COMP to represent its panel/output preview."""
    for name in ('out', 'out1', 'panel', 'render1', 'null1'):
        c = comp.op(name)
        if c is not None and c.family == 'TOP':
            return c
    tops = [c for c in comp.children if c.family == 'TOP']
    return tops[-1] if tops else None


def _thumbnail(o, w, h):
    src = o
    if o.family == 'COMP':                 # render a representative TOP for the panel
        src = _comp_preview_op(o)
        if src is None:
            raise Exception('no renderable output for %s (add an "out" TOP inside)' % o.name)
    try:
        raw = src.saveByteArray('.jpg')
        b64 = base64.b64encode(bytes(raw)).decode('ascii')
        return {'data': 'data:image/jpeg;base64,' + b64, 'w': src.width, 'h': src.height}
    except Exception:
        pass
    import io
    from PIL import Image
    arr = src.numpyArray(delayed=False)
    arr = (arr[::-1, :, :3] * 255).astype('uint8')
    img = Image.fromarray(arr)
    img.thumbnail((w, h))
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=70)
    b64 = base64.b64encode(buf.getvalue()).decode('ascii')
    return {'data': 'data:image/jpeg;base64,' + b64, 'w': src.width, 'h': src.height}


# Generator CHOP types that are inherently time-sliced (produce a moving value
# each frame), even when their Time Slice parameter is off by default. Matched
# on a normalized base name so 'lfoCHOP' / 'lfo' / 'LFO' all hit.
TIMESLICE_BASES = {
    'lfo', 'beat', 'timer', 'clock', 'speed', 'audioosc',
    'joystick', 'mousein', 'ad', 'noise',
}


def _op_base(o):
    """Normalize an operator type to a bare lowercase base: 'lfoCHOP'→'lfo'."""
    t = str(getattr(o, 'OPType', '') or getattr(o, 'type', '') or '')
    for fam in ('CHOP', 'TOP', 'SOP', 'DAT', 'MAT', 'COMP', 'POP'):
        if t.endswith(fam):
            t = t[:-len(fam)]
            break
    return t.lower()


def _chop_is_timeslice(o):
    """Whether a CHOP represents a moving value (scope) vs a static buffer
    (waveform). Our on-demand poll cooks CHOPs non-time-sliced, so the runtime
    isTimeSlice member is unreliable here — we read cook-independent signals:
    the Time Slice parameter, the last-cooked flag, then the operator type."""
    # An explicitly-ON Time Slice parameter is definitive.
    try:
        p = getattr(o.par, 'timeslice', None)
        if p is not None and bool(p.eval()):
            return True
    except Exception:
        pass
    # Last-cooked flag (True if it recently cooked time-sliced, e.g. it's exported).
    try:
        if bool(o.isTimeSlice):
            return True
    except Exception:
        pass
    # Inherently time-sliced generator type → moving value regardless of cook.
    try:
        if _op_base(o) in TIMESLICE_BASES:
            return True
    except Exception:
        pass
    return False


def _chan_current(c):
    try:
        return float(c.eval())            # instantaneous value at the current frame
    except Exception:
        try:
            v = list(c.vals); return float(v[-1]) if v else 0.0
        except Exception:
            return 0.0


def _chop_data(o, max_pts=120, max_ch=8):
    """Channel data for a CHOP. Time-sliced CHOPs (LFO, audio) return their
    single current value per channel (the editor rolls it into a scope); non-
    time-sliced CHOPs return their sample buffer (drawn as a waveform)."""
    ts = _chop_is_timeslice(o)
    out = []
    for c in list(o.chans())[:max_ch]:
        if ts:
            vals = [_chan_current(c)]
        else:
            vals = [float(v) for v in c.vals]
            if len(vals) > max_pts:                 # downsample long buffers
                step = len(vals) / float(max_pts)
                vals = [vals[min(len(vals) - 1, int(i * step))] for i in range(max_pts)]
        out.append({'name': c.name, 'vals': vals})
    print('TDNodeIDE chop %s: OPType=%r base=%r timeSlice=%s numSamples=%s' % (
        o.name, getattr(o, 'OPType', '?'), _op_base(o), ts, o.numSamples))
    return {'channels': out, 'numSamples': int(o.numSamples), 'numChans': int(o.numChans),
            'timeSlice': ts}


def _dirty_pop(webServerDAT):
    """Return TOP ids that cooked since last poll (None if monitor absent)."""
    if webServerDAT is None:
        return None
    try:
        if not webServerDAT.fetch('tdide_monitor', False):
            return None
        s = webServerDAT.fetch('tdide_dirty', [])
        webServerDAT.store('tdide_dirty', [])
        return list(s)
    except Exception:
        return None


# ---- WebRTC signaling ------------------------------------------------------
# The renderer is the offerer (recvonly). We apply its offer, attach a Video
# Stream Out TOP as the outbound track, and answer. The answer + ICE candidates
# are produced ASYNCHRONOUSLY by the WebRTC DAT and pushed back to the client by
# webrtc_callbacks.py (which fetches the stored webServerDAT + client below).
#
# NOTE: the exact WebRTC DAT method/callback names can differ slightly between
# TD builds. If negotiation fails, verify these against your build's WebRTC DAT
# docs — the renderer falls back to JPEG automatically, so a mismatch degrades
# gracefully rather than breaking the editor.

def _preview_top(o):
    """The TOP to stream for a node (a COMP resolves to a representative TOP)."""
    if o is None:
        return None
    if o.family == 'COMP':
        return _comp_preview_op(o)
    return o if o.family == 'TOP' else None


RTC_TRACK_ID = 'video'   # our chosen outbound track id (added via dat.addTrack)


def _ensure_vso(node_id, src, dat, conn, track_id):
    """Create/point a per-node Video Stream Out TOP at an outbound WebRTC track."""
    net = op(WEBRTC_NET)
    name = 'tdide_vso_' + node_id
    vso = net.op(name)
    if vso is None:
        vso = net.create(videostreamoutTOP, name)   # TD class name is all-lowercase + TOP
    vso.inputConnectors[0].connect(src)
    try:
        vso.par.mode = 'webrtc'
        vso.par.webrtc = dat.path            # WebRTC DAT reference (par name is 'webrtc')
        vso.par.webrtcconnection = conn
        vso.par.webrtcvideotrack = track_id  # feed the track we added via addTrack()
        vso.par.active = True
    except Exception as e:
        print('TDNodeIDE VSO param set failed:', e)
    print('TDNodeIDE VSO', name, 'mode=%s conn=%s track=%s active=%s' % (
        vso.par.mode.eval(), vso.par.webrtcconnection.eval(),
        vso.par.webrtcvideotrack.eval(), vso.par.active.eval()))
    return vso


def _rtc_start(cmd, webServerDAT, client):
    """TD is the offerer: open a connection, attach the outbound video track,
    and create an offer. The offer + ICE are pushed to the browser async."""
    dat = op(WEBRTC_DAT)
    if dat is None:
        return False, {'error': 'no WebRTC DAT at %s' % WEBRTC_DAT}
    node_id = cmd.get('id')
    net = op(WEBRTC_NET)
    src = _preview_top(net.op(node_id)) if net is not None else None
    if src is None:
        return False, {'error': 'not streamable: %s' % node_id}

    # Remember who to push the async offer/ICE back to.
    dat.store('tdide_ws', webServerDAT)
    dat.store('tdide_client', client)

    # openConnection() initializes the local peer and returns its UUID; it MUST
    # be called before attaching the track / createOffer.
    conn = dat.openConnection()
    if not conn:
        return False, {'error': 'openConnection failed'}
    conn2id = dat.fetch('tdide_conn2id', {}) or {}
    conn2id[conn] = node_id
    dat.store('tdide_conn2id', conn2id)

    # addTrack() registers an outbound video track on the connection — THIS is
    # what puts a sendonly video m-line in the offer. It MUST run before
    # createOffer. The Video Stream Out TOP then feeds pixels into that track.
    added = dat.addTrack(conn, RTC_TRACK_ID, 'video')
    print('TDNodeIDE addTrack(%s) ->' % RTC_TRACK_ID, added)
    vso = _ensure_vso(node_id, src, dat, conn, RTC_TRACK_ID)
    dat.createOffer(conn)                          # → onOffer fires async (see webrtc_callbacks.py)

    sessions = dat.fetch('tdide_sessions', {}) or {}
    sessions[node_id] = {'conn': conn, 'vso': vso.path}
    dat.store('tdide_sessions', sessions)
    return True, {'conn': conn}


def _atlas_build_srcs(net, srcs, oids, cell, atlas_name):
    """Explicitly composite each source into a grid we CONTROL (the Layout TOP
    auto-picks its own column count, which we can't rely on). Row-major, top-left
    origin; each source aspect-fit into its cell via a Fit TOP, then positioned
    with a Transform TOP, then Over-composited. Returns
    (atlasTOP, atlasW, atlasH, cellsFrac). cellsFrac = node id -> [x,y,w,h] frac."""
    n = max(1, len(srcs))
    cols = int(math.ceil(math.sqrt(n)))
    rows = int(math.ceil(n / float(cols)))
    atlasW, atlasH = cols * cell, rows * cell
    prefix = 'tdide_ax_%s_' % atlas_name
    for c in list(net.children):                    # clean previous per-source helpers
        if c.name.startswith(prefix):
            try:
                c.destroy()
            except Exception:
                pass
    cellsFrac, layers = {}, []
    for i, (oid, t) in enumerate(zip(oids, srcs)):
        col, row = i % cols, i // cols
        sw, sh = float(t.width or 1), float(t.height or 1)
        ar = sw / sh if sh else 1.0
        cw, ch = (cell, cell / ar) if ar >= 1.0 else (cell * ar, cell)
        cx = col * cell + (cell - cw) / 2.0
        cy = row * cell + (cell - ch) / 2.0         # top-left origin (pixels from top)
        xf = net.create(transformTOP, prefix + 'xf%d' % i)
        xf.inputConnectors[0].connect(t)
        # scale=1 fills the whole output, so scale by the cell's fraction to get a
        # cw×ch tile; translate its center to the cell center. tunit='fraction',
        # origin center, TD y is up (so flip the top-origin cy).
        sx = cw / atlasW
        sy = ch / atlasH
        tx = (cx + cw / 2.0 - atlasW / 2.0) / atlasW
        ty = -((cy + ch / 2.0 - atlasH / 2.0) / atlasH)
        for nm, vv in (('outputresolution', 'custom'), ('resolutionw', atlasW), ('resolutionh', atlasH),
                       ('extend', 'zero'), ('tunit', 'fraction'), ('tx', tx), ('ty', ty),
                       ('sx', sx), ('sy', sy)):
            try:
                setattr(xf.par, nm, vv)
            except Exception as e:
                print('TDNodeIDE atlas xf %s failed: %s' % (nm, e))
        layers.append(xf)
        cellsFrac[oid] = [round(cx / atlasW, 6), round(cy / atlasH, 6),
                          round(cw / atlasW, 6), round(ch / atlasH, 6)]
    comp = net.op(atlas_name)
    if comp is not None and comp.OPType != 'compositeTOP':
        try:
            comp.destroy()
        except Exception:
            pass
        comp = None
    if comp is None:
        comp = net.create(compositeTOP, atlas_name)
    while comp.inputs:
        try:
            comp.inputConnectors[0].disconnect()
        except Exception:
            break
    for l in layers:
        l.outputConnectors[0].connect(comp)
    for nm, vv in (('operand', 'over'), ('outputresolution', 'custom'),
                   ('resolutionw', atlasW), ('resolutionh', atlasH)):
        try:
            setattr(comp.par, nm, vv)
        except Exception:
            pass
    return comp, atlasW, atlasH, cellsFrac


def _atlas_layout(net, ids, cell):
    """Dedupe previewable sources, then build the explicit atlas. Returns
    (atlasTOP, ordered_ids, atlasW, atlasH, cellsFrac)."""
    srcs, oids, seen = [], [], set()
    for nid in ids:
        t = _preview_top(net.op(nid))
        if t is not None and t.path not in seen:    # dedupe (COMPs can resolve to a shared child)
            seen.add(t.path)
            srcs.append(t)
            oids.append(nid)
    comp, atlasW, atlasH, cellsFrac = _atlas_build_srcs(net, srcs, oids, cell, 'tdide_atlas')
    print('TDNodeIDE atlas: %d srcs, res %dx%d' % (len(srcs), comp.width, comp.height))
    return comp, oids, atlasW, atlasH, cellsFrac


def _atlas_probe(cmd):
    """Calibrate the EXPLICIT build: feed N distinct constant colors through the
    real _atlas_build_srcs, then check whether each color lands at ITS reported
    rect center. Also samples where a mismatch actually landed. No animation."""
    import colorsys
    net = op(WEBRTC_NET)
    if net is None:
        return False, {'error': 'no network'}
    n = int(cmd.get('n', 5))
    probes, oids = [], []
    for i in range(n):
        p = net.op('tdide_probe%d' % i) or net.create(constantTOP, 'tdide_probe%d' % i)
        rgb = colorsys.hsv_to_rgb(i / float(n), 1.0, 1.0)
        for nm, vv in (('colorr', rgb[0]), ('colorg', rgb[1]), ('colorb', rgb[2]), ('alpha', 1),
                       ('outputresolution', 'custom'), ('resolutionw', 200), ('resolutionh', 200)):
            try:
                setattr(p.par, nm, vv)
            except Exception:
                pass
        probes.append((p, [round(x, 3) for x in rgb]))
        oids.append('probe%d' % i)
    comp, atlasW, atlasH, cellsFrac = _atlas_build_srcs(
        net, [p for p, _ in probes], oids, 128, 'tdide_probe_atlas')
    try:
        comp.cook(force=True)
        comp.cook(force=True)
    except Exception:
        pass
    result = []
    for (p, pc), oid in zip(probes, oids):
        f = cellsFrac[oid]
        # reported rect center, both y-origins
        cxf = f[0] + f[2] / 2.0
        cyf = f[1] + f[3] / 2.0
        ax = int(cxf * comp.width)
        try:
            aTop = [round(float(v), 3) for v in comp.sample(x=ax, y=int(cyf * comp.height))[:3]]
            aBot = [round(float(v), 3) for v in comp.sample(x=ax, y=int((1 - cyf) * comp.height))[:3]]
        except Exception as e:
            result.append({'id': oid, 'err': str(e)})
            continue
        dTop = sum(abs(pc[k] - aTop[k]) for k in range(3))
        dBot = sum(abs(pc[k] - aBot[k]) for k in range(3))
        result.append({'id': oid, 'color': pc, 'rect': f,
                       'atTop': aTop, 'dTop': round(dTop, 3),
                       'atBot': aBot, 'dBot': round(dBot, 3)})
    aw, ah = int(comp.width), int(comp.height)
    for p, _ in probes:
        try:
            p.destroy()
        except Exception:
            pass
    for c in list(net.children):
        if c.name.startswith('tdide_ax_tdide_probe_atlas_') or c.name == 'tdide_probe_atlas':
            try:
                c.destroy()
            except Exception:
                pass
    return True, {'atlasW': aw, 'atlasH': ah, 'result': result}


def _atlas_retile_probe(cmd):
    """Exercise the STATEFUL re-tile (what breaks on add/remove): build the atlas
    with one set of distinct-colour sources, then rebuild it on the SAME
    composite for a sequence of changed sets (adds and removes), sampling after
    each so we can tell whether every tile still lands on its reported rect."""
    import colorsys
    net = op(WEBRTC_NET)
    if net is None:
        return False, {'error': 'no network'}
    pool = int(cmd.get('pool', 8))
    steps = cmd.get('steps') or [[0, 1, 2, 3], [0, 1, 2, 3, 4, 5], [0, 1, 2], [0, 1, 2, 3, 4, 5, 6, 7], [0, 1]]
    consts = []
    for i in range(pool):
        p = net.op('tdide_rt%d' % i) or net.create(constantTOP, 'tdide_rt%d' % i)
        rgb = colorsys.hsv_to_rgb(i / float(pool), 1.0, 1.0)
        for nm, vv in (('colorr', rgb[0]), ('colorg', rgb[1]), ('colorb', rgb[2]), ('alpha', 1),
                       ('outputresolution', 'custom'), ('resolutionw', 200), ('resolutionh', 200)):
            try:
                setattr(p.par, nm, vv)
            except Exception:
                pass
        consts.append((p, [round(x, 3) for x in rgb]))
    results = []
    for step in steps:
        step = [i for i in step if 0 <= i < pool]
        srcs = [consts[i][0] for i in step]
        oids = ['rt%d' % i for i in step]
        comp, aw, ah, cells = _atlas_build_srcs(net, srcs, oids, 128, 'tdide_probe_atlas')
        try:
            comp.cook(force=True)
            comp.cook(force=True)
        except Exception:
            pass
        okc, fails = 0, []
        for idx in step:
            oid, pc, f = 'rt%d' % idx, consts[idx][1], cells['rt%d' % idx]
            cxf, cyf = f[0] + f[2] / 2.0, f[1] + f[3] / 2.0
            try:
                got = [round(float(v), 3) for v in comp.sample(x=int(cxf * comp.width), y=int((1 - cyf) * comp.height))[:3]]
            except Exception as e:
                fails.append({'id': oid, 'err': str(e)})
                continue
            d = sum(abs(pc[k] - got[k]) for k in range(3))
            if d < 0.1:
                okc += 1
            else:
                fails.append({'id': oid, 'want': pc, 'got': got, 'd': round(d, 3)})
        results.append({'n': len(step), 'atlasW': int(comp.width), 'atlasH': int(comp.height),
                        'ok': okc, 'total': len(step), 'fails': fails})
    for p, _ in consts:
        try:
            p.destroy()
        except Exception:
            pass
    for c in list(net.children):
        if c.name.startswith('tdide_ax_tdide_probe_atlas_') or c.name == 'tdide_probe_atlas':
            try:
                c.destroy()
            except Exception:
                pass
    return True, {'steps': results}


def _atlas_debug(cmd):
    """Build the atlas and INSPECT it: which Layout params actually applied, the
    wired inputs, and a color sample at each expected cell center. If the samples
    are all similar the Layout is blending (not tiling); if distinct, it's tiling.
    Lets an external script diagnose the atlas without screenshots."""
    net = op(WEBRTC_NET)
    if net is None:
        return False, {'error': 'no network %s' % WEBRTC_NET}
    ids = cmd.get('ids') or [c.name for c in net.children
                             if c.family in ('TOP', 'COMP') and not c.name.startswith('tdide_')]
    layout, oids, atlasW, atlasH, cellsFrac = _atlas_layout(net, ids, ATLAS_CELL)
    srcs = [_preview_top(net.op(o)) for o in oids]
    # id -> resolved preview-op path, for EVERY requested id (incl. ones the atlas
    # dropped). A dropped id (no cell) or two ids sharing a path = mapping bug.
    srcMap, pathSeen, dupPaths = [], {}, []
    for nid in ids:
        pt = _preview_top(net.op(nid))
        pth = pt.path if pt is not None else None
        inAtlas = nid in cellsFrac
        if pth in pathSeen and pth is not None:
            dupPaths.append({'a': pathSeen[pth], 'b': nid, 'path': pth})
        elif pth is not None:
            pathSeen[pth] = nid
        srcMap.append({'id': nid, 'pt': pth, 'inAtlas': inAtlas})
    try:
        layout.cook(force=True)
    except Exception:
        pass
    out = {'ids': oids, 'atlasW': atlasW, 'atlasH': atlasH,
           'srcMap': srcMap, 'dupPaths': dupPaths,
           'layoutW': int(layout.width), 'layoutH': int(layout.height),
           'numInputs': len(layout.inputs),
           'inputs': [{'n': i.name, 'w': int(i.width), 'h': int(i.height)} for i in layout.inputs]}
    pars = {}
    for pn in ('collayout', 'numcols', 'rowlayout', 'numrows', 'fit', 'scaleres',
               'outputresolution', 'resolutionw', 'resolutionh', 'align', 'justifyh', 'justifyv'):
        try:
            p = getattr(layout.par, pn, None)
            pars[pn] = (p.eval() if p is not None else '<missing>')
        except Exception as e:
            pars[pn] = 'ERR:%s' % e
    out['pars'] = pars
    # Full parameter dump so we can find the REAL grid-control params on this build.
    allp = []
    for pg in layout.pages:
        for p in pg.pars:
            e = {'n': p.name, 'label': p.label}
            try:
                e['v'] = p.eval()
            except Exception:
                e['v'] = '?'
            try:
                if p.isMenu:
                    e['menu'] = list(p.menuNames)
            except Exception:
                pass
            allp.append(e)
    out['allPars'] = allp
    n = max(1, len(oids))
    cols = int(math.ceil(math.sqrt(n)))
    rows = int(math.ceil(n / float(cols)))
    out['grid'] = [cols, rows]
    cw = layout.width / max(1, cols)
    ch = layout.height / max(1, rows)
    samples = []
    try:
        for r in range(rows):
            for c in range(cols):
                x = int((c + 0.5) * cw)
                y = int((r + 0.5) * ch)
                col = layout.sample(x=x, y=y)
                samples.append({'cell': [c, r], 'xy': [x, y],
                                'rgb': [round(float(col[0]), 3), round(float(col[1]), 3), round(float(col[2]), 3)]})
    except Exception as e:
        out['sampleErr'] = str(e)
    out['cellSamples'] = samples
    # Auto-detect the real fill order: for each source, find which cell (col,row)
    # its center color best matches. Sample cells at BOTH y-origins so we also
    # learn the orientation. Reveals how align='gridcols' actually arranges them.
    def cellcolor(c, r, flipY):
        x = int((c + 0.5) * cw)
        ry = (rows - 1 - r) if flipY else r
        y = int((ry + 0.5) * ch)
        try:
            return [float(v) for v in layout.sample(x=x, y=y)[:3]]
        except Exception:
            return None
    grid_top = {(c, r): cellcolor(c, r, False) for r in range(rows) for c in range(cols)}
    grid_bot = {(c, r): cellcolor(c, r, True) for r in range(rows) for c in range(cols)}
    detect = []
    for i, t in enumerate(srcs):
        try:
            sc = [float(v) for v in t.sample(x=int(t.width / 2), y=int(t.height / 2))[:3]]
        except Exception:
            detect.append({'id': oids[i], 'err': 'src sample'})
            continue
        def best(grid):
            b, bd = None, 999.0
            for cell, cc in grid.items():
                if cc is None:
                    continue
                d = sum(abs(sc[k] - cc[k]) for k in range(3))
                if d < bd:
                    bd, b = d, cell
            return b, round(bd, 3)
        bt, dt = best(grid_top)
        bb, db = best(grid_bot)
        detect.append({'id': oids[i], 'i': i, 'srcRGB': [round(x, 3) for x in sc],
                       'expectCell': [i % cols, i // cols],
                       'bestTopY': bt, 'dTop': dt, 'bestBotY': bb, 'dBot': db})
    out['detect'] = detect
    if len(samples) >= 2:
        rgbs = [s['rgb'] for s in samples]
        maxd = 0.0
        for i in range(len(rgbs)):
            for j in range(i + 1, len(rgbs)):
                maxd = max(maxd, sum(abs(rgbs[i][k] - rgbs[j][k]) for k in range(3)))
        out['cellColorSpread'] = round(maxd, 3)
        out['likelyTiling'] = maxd > 0.12
    return True, out


def _atlas_keepalive(net):
    """Force the atlas Video Stream Out to cook every frame via an Execute DAT.
    Without this, TD only re-encodes when the composite content changes — so the
    stream sends a single frame and freezes, and previews refresh only when some
    cook is forced (e.g. clicking an op). Cooking the VSO pulls the whole atlas
    chain, so every previewable source updates live."""
    ex = net.op('tdide_atlas_exec')
    if ex is None:
        ex = net.create(executeDAT, 'tdide_atlas_exec')
    ex.text = (
        "# Auto-generated by TDNodeIDE — keeps the atlas preview stream live.\n"
        "# Cook every 2nd frame (~30fps at a 60fps project) — smooth previews\n"
        "# without cooking every source at the full frame rate.\n"
        "def onFrameStart(frame):\n"
        "    if frame % 2:\n"
        "        return\n"
        "    v = op('tdide_atlas_vso')\n"
        "    if v is not None:\n"
        "        try:\n"
        "            v.cook(force=True)\n"
        "        except Exception:\n"
        "            pass\n"
        "    return\n")
    try:
        ex.par.active = True
    except Exception:
        pass
    hit = False                       # the Frame Start toggle name varies by build
    for nm in ('framestart', 'frame', 'onframestart'):
        p = getattr(ex.par, nm, None)
        if p is not None:
            try:
                p.val = True
                hit = True
            except Exception:
                pass
    if not hit:
        print('TDNodeIDE atlas keepalive: no frame-start toggle on Execute DAT')
    return ex


def _atlas_set(cmd, webServerDAT, client):
    """Build/update the all-nodes atlas and (on first call) stream it over one
    WebRTC connection keyed by ATLAS_ID. Returns the grid layout + ordered ids
    so the editor can map each node to its cell."""
    dat = op(WEBRTC_DAT)
    if dat is None:
        return False, {'error': 'no WebRTC DAT at %s' % WEBRTC_DAT}
    net = op(WEBRTC_NET)
    if net is None:
        return False, {'error': 'no network %s' % WEBRTC_NET}
    cell = int(cmd.get('cell', ATLAS_CELL))
    layout, oids, atlasW, atlasH, cellsFrac = _atlas_layout(net, cmd.get('ids', []), cell)

    dat.store('tdide_ws', webServerDAT)
    dat.store('tdide_client', client)

    # The Video Stream Out TOP ENCODES the WebRTC stream at resolutionw x
    # resolutionh (independent of outputresolution), so the encode resolution MUST
    # track the current atlas size. The atlas grows/shrinks as nodes hydrate, so
    # re-pin this on EVERY call — not just the first. If it's left at the first
    # (smaller) size, TD squishes the larger composite into the stale frame and the
    # renderer's center-crop shifts every tile sideways (wrong node ↔ cell mapping).
    vso = net.op('tdide_atlas_vso')
    if vso is None:
        vso = net.create(videostreamoutTOP, 'tdide_atlas_vso')
    vso.inputConnectors[0].connect(layout)
    # Cap the ENCODE resolution (aspect-preserved) so a large grid doesn't
    # overwhelm the software VP8 encoder — that starved the stream of frames and
    # showed up as a black atlas. The composite stays full-res; the renderer uses
    # fractional cell rects + the atlas aspect, so a scaled encode is transparent.
    ENC_MAX = 384
    escale = min(1.0, ENC_MAX / float(max(atlasW, atlasH, 1)))
    encW = max(2, int(round(atlasW * escale / 2)) * 2)
    encH = max(2, int(round(atlasH * escale / 2)) * 2)
    for name, val in (('outputresolution', 'custom'),
                      ('resolutionw', encW), ('resolutionh', encH),
                      ('fps', 20), ('bitratemode', 'constant'),
                      ('avgbitrate', 20), ('maxbitrate', 30),
                      ('active', True)):
        try:
            setattr(vso.par, name, val)
        except Exception as e:
            print('TDNodeIDE atlas VSO par %s failed: %s' % (name, e))
    _atlas_keepalive(net)

    sessions = dat.fetch('tdide_sessions', {}) or {}
    if ATLAS_ID not in sessions:            # first call → open + offer
        conn = dat.openConnection()
        if not conn:
            return False, {'error': 'openConnection failed'}
        conn2id = dat.fetch('tdide_conn2id', {}) or {}
        conn2id[conn] = ATLAS_ID
        dat.store('tdide_conn2id', conn2id)
        dat.addTrack(conn, RTC_TRACK_ID, 'video')
        # Give the encoder enough bitrate at a modest fps so it doesn't
        # scaleResolutionDownBy 2 (which was halving 576x384 → 288x192).
        for name, val in (('mode', 'webrtc'), ('webrtc', dat.path),
                          ('webrtcconnection', conn), ('webrtcvideotrack', RTC_TRACK_ID)):
            try:
                setattr(vso.par, name, val)
            except Exception as e:
                print('TDNodeIDE atlas VSO par %s failed: %s' % (name, e))
        # Also lift the WebRTC DAT's own bitrate ceiling if present (kbps).
        for name, val in (('minbitrate', 2000), ('maxbitrate', 30000)):
            try:
                setattr(dat.par, name, val)
            except Exception:
                pass
        try:
            layout.cook(force=True)
            vso.cook(force=True)
        except Exception:
            pass
        # Defer the offer so the freshly-built + resized chain is fully cooked and
        # the cold WebRTC connection is initialized before negotiation (fixes the
        # first-attempt offer timeout).
        run('op(%r).createOffer(%r)' % (dat.path, conn), delayFrames=30)
        sessions[ATLAS_ID] = {'conn': conn, 'vso': vso.path, 'atlas': layout.path}
        dat.store('tdide_sessions', sessions)
        print('TDNodeIDE atlas started: %d tiles, atlas %dx%d' % (len(oids), atlasW, atlasH))
    else:                                   # re-tile → keep the connection, re-cook
        try:
            layout.cook(force=True)
            vso.cook(force=True)
        except Exception:
            pass
    info = {'ids': oids, 'cells': cellsFrac, 'atlasW': atlasW, 'atlasH': atlasH,
            'cell': cell, 'handlerVersion': 10}
    try:
        info['layoutW'] = int(layout.width)
        info['layoutH'] = int(layout.height)
    except Exception:
        pass
    # Diagnose the Video Stream Out TOP: is it (or the WebRTC encoder) downscaling
    # the 576x384 Layout to 256x256? Dump its resolution-ish params + actual size.
    vso = net.op('tdide_atlas_vso')
    if vso is not None:
        try:
            info['vsoW'] = int(vso.width)
            info['vsoH'] = int(vso.height)
            rp = {}
            for p in vso.pars():
                nl = p.name.lower()
                if any(k in nl for k in ('res', 'width', 'height', 'scale', 'size', 'output', 'quality', 'bitrate', 'fps')):
                    try:
                        rp[p.name] = p.eval()
                    except Exception:
                        pass
            info['vsoRes'] = rp
        except Exception as e:
            info['vsoErr'] = str(e)
    return True, info


def _rtc_answer(cmd):
    """Apply the browser's SDP answer to the connection for `id`."""
    dat = op(WEBRTC_DAT)
    if dat is None:
        return False, {'error': 'no WebRTC DAT'}
    sessions = dat.fetch('tdide_sessions', {}) or {}
    s = sessions.get(cmd.get('id'))
    if not s:
        return True, {}                            # unknown/late answer — ignore
    try:
        dat.setRemoteDescription(s['conn'], 'answer', cmd.get('sdp', ''))
    except Exception as e:
        print('TDNodeIDE setRemoteDescription(answer) failed:', e)
    return True, {}


def _rtc_ice(cmd):
    dat = op(WEBRTC_DAT)
    if dat is None:
        return False, {'error': 'no WebRTC DAT'}
    sessions = dat.fetch('tdide_sessions', {}) or {}
    s = sessions.get(cmd.get('id'))
    if not s:
        return True, {}                            # unknown/late candidate — ignore
    c = cmd.get('candidate') or {}
    try:
        # addIceCandidate(connectionId, candidate, sdpMLineIndex, sdpMid)
        dat.addIceCandidate(s['conn'], c.get('candidate', ''),
                            c.get('sdpMLineIndex', 0), c.get('sdpMid', ''))
    except Exception as e:
        print('TDNodeIDE addIceCandidate failed:', e)
    return True, {}


def _rtc_stop(cmd):
    dat = op(WEBRTC_DAT)
    if dat is None:
        return True, {}
    node_id = cmd.get('id')
    sessions = dat.fetch('tdide_sessions', {}) or {}
    s = sessions.pop(node_id, None)
    dat.store('tdide_sessions', sessions)
    if s:
        try:
            dat.closeConnection(s['conn'])
        except Exception:
            pass
        conn2id = dat.fetch('tdide_conn2id', {}) or {}
        conn2id.pop(s.get('conn'), None)
        dat.store('tdide_conn2id', conn2id)
        vso = op(s['vso'])
        if vso is not None:
            try:
                vso.destroy()
            except Exception:
                pass
        if s.get('atlas'):                 # also remove the atlas Layout TOP
            a = op(s['atlas'])
            if a is not None:
                try:
                    a.destroy()
                except Exception:
                    pass
            ex = op(WEBRTC_NET).op('tdide_atlas_exec') if op(WEBRTC_NET) else None
            if ex is not None:             # and the per-frame keepalive Execute DAT
                try:
                    ex.destroy()
                except Exception:
                    pass
    return True, {}


def _reload_callbacks(cmd, webServerDAT):
    """Overwrite this WebServer DAT's Callbacks DAT with fresh code. The Text DAT
    auto-recompiles on edit, so the new callbacks take effect on the NEXT message
    — no server restart (restart-cycling was wedging the WebServer DAT). Pass
    restart:true to force a cycle if a build ever needs it."""
    code = cmd.get('code')
    if not code:
        return False, {'error': 'no code provided'}
    if webServerDAT is None:
        return False, {'error': 'no webServerDAT context'}
    try:                                    # never install code that won't compile
        compile(code, '<reloadCallbacks>', 'exec')
    except SyntaxError as e:
        return False, {'error': 'syntax error in new callbacks: %s' % e}
    try:
        cb = webServerDAT.par.callbacks.eval()
    except Exception as e:
        return False, {'error': 'no callbacks parameter: %s' % e}
    if cb is None:
        return False, {'error': 'Callbacks DAT is not set on the WebServer DAT'}
    try:
        cb.text = code                      # paste the newest callbacks (auto-recompiles)
    except Exception as e:
        return False, {'error': 'could not write Callbacks DAT: %s' % e}
    if cmd.get('restart'):
        p = webServerDAT.path
        run('op(%r).par.active = 0' % p, delayFrames=4)
        run('op(%r).par.active = 1' % p, delayFrames=12)
    return True, {'reloaded': True, 'callbacksDAT': cb.path, 'bytes': len(code), 'restarted': bool(cmd.get('restart'))}


# ---- command dispatch ------------------------------------------------------

def _handle(cmd, webServerDAT=None, client=None):
    net = _net(cmd)
    op_name = cmd.get('op')

    if op_name == 'createOp':
        cls = _resolve_type(cmd.get('type', ''))
        if cls is None:
            return False, {'error': 'unknown type: %s' % cmd.get('type')}
        n = net.create(cls, cmd['id'])          # TD may auto-rename on collision
        n.nodeX, n.nodeY = _to_td(cmd.get('x', 0), cmd.get('y', 0))
        for par, val in (cmd.get('pars') or {}).items():
            if hasattr(n.par, par):
                setattr(n.par, par, val)
        return True, {'id': n.name, 'path': n.path, 'family': n.family, 'opType': n.OPType}

    if op_name == 'setPar':
        n = net.op(cmd['id'])
        if n is None:
            return False, {'error': 'no op %s' % cmd['id']}
        par = getattr(n.par, cmd['par'], None)
        if par is None:
            return False, {'error': 'no par %s' % cmd['par']}
        if cmd.get('mode') == 'expr':
            par.mode = ParMode.EXPRESSION
            par.expr = str(cmd['value'])
        elif par.isPulse or par.isMomentary:
            par.pulse()
        else:
            par.mode = ParMode.CONSTANT
            par.val = cmd['value']
        return True, {}

    if op_name == 'moveOp':
        n = net.op(cmd['id'])
        if n is None:
            return False, {'error': 'no op %s' % cmd['id']}
        n.nodeX, n.nodeY = _to_td(cmd.get('x', 0), cmd.get('y', 0))
        return True, {}

    if op_name == 'connect':
        a, b = net.op(cmd['from']), net.op(cmd['to'])
        if a is None or b is None:
            return False, {'error': 'missing endpoint'}
        b.inputConnectors[cmd.get('inlet', 0)].connect(a)
        return True, {}

    if op_name == 'disconnect':
        b = net.op(cmd['to'])
        if b is not None:
            b.inputConnectors[cmd.get('inlet', 0)].disconnect()
        return True, {}

    if op_name == 'deleteOp':
        n = net.op(cmd['id'])
        if n is not None:
            n.destroy()
        return True, {}

    if op_name == 'describeOp':
        o = net.op(cmd['id'])
        if o is None:
            return False, {'error': 'no op %s' % cmd['id']}
        return True, _describe(o)

    if op_name == 'describeType':
        # Introspect a TYPE's parameters without a placed instance: create a
        # hidden temp op (tdide_ prefix → filtered from snapshots), describe it,
        # destroy it. Used to drive DSL parameter autocomplete.
        cls = _resolve_type(cmd.get('type', ''))
        if cls is None:
            return False, {'error': 'unknown type: %s' % cmd.get('type')}
        probe = net.op('tdide_typeprobe')
        if probe is not None:
            try:
                probe.destroy()
            except Exception:
                pass
        try:
            probe = net.create(cls, 'tdide_typeprobe')
        except Exception as e:
            return False, {'error': 'create failed: %s' % e}
        try:
            info = _describe(probe)
        finally:
            try:
                probe.destroy()
            except Exception:
                pass
        return True, {'type': cmd.get('type'), 'pages': info['pages']}

    if op_name == 'thumbnail':
        o = net.op(cmd['id'])
        if o is None or o.family not in ('TOP', 'COMP'):
            return False, {'error': 'not previewable: %s' % cmd.get('id')}
        try:
            return True, _thumbnail(o, cmd.get('w', THUMB_W), cmd.get('h', THUMB_H))
        except Exception as e:
            return False, {'error': 'thumb failed: %s' % e}

    if op_name == 'snapshot':
        reqnet = cmd.get('network') or TARGET
        net = op(reqnet)
        if net is None:                       # sub-network not created yet → empty
            return True, {'network': reqnet, 'ops': []}
        ops = []
        target = op(TARGET)
        infra = _infra_names(webServerDAT) if (target is not None and net.path == target.path) else set()
        visible = [o for o in net.children
                   if not o.name.startswith('tdide_') and o.name not in infra]
        names = {o.name for o in visible}
        for o in visible:
            ex, ey = _from_td(o.nodeX, o.nodeY)
            err = _issue_text(o.errors)
            warn = _issue_text(o.warnings)
            entry = {'id': o.name, 'type': o.OPType, 'family': o.family,
                     'x': ex, 'y': ey, 'inputs': _inputs(o),
                     'isCOMP': o.family == 'COMP',
                     'error': bool(err), 'warning': bool(warn)}
            if err:
                entry['errorText'] = err
            if warn:
                entry['warningText'] = warn
            ops.append(entry)
        # parameter reference links (one node's expression referencing another)
        refs, seen = [], set()
        for o in visible:
            for src in _param_refs(o):
                if src in names and src != o.name and (src, o.name) not in seen:
                    seen.add((src, o.name))
                    refs.append({'from': src, 'to': o.name})
        return True, {'network': net.path, 'ops': ops, 'refs': refs}

    if op_name == 'listOpTypes':
        return True, {'catalog': CATALOG}

    if op_name == 'pollDirty':
        return True, {'dirty': _dirty_pop(webServerDAT)}

    if op_name == 'chopData':
        ids = cmd.get('ids') or ([cmd['id']] if cmd.get('id') else [])
        data = {}
        for nid in ids:
            o = net.op(nid)
            if o is not None and o.family == 'CHOP':
                try:
                    data[nid] = _chop_data(o)
                except Exception as e:
                    print('TDNodeIDE chopData failed for %s:' % nid, e)
        return True, {'data': data}

    if op_name == 'reloadCallbacks':
        return _reload_callbacks(cmd, webServerDAT)

    if op_name == 'rtcStart':
        return _rtc_start(cmd, webServerDAT, client)

    if op_name == 'atlasSet':
        return _atlas_set(cmd, webServerDAT, client)

    if op_name == 'atlasDebug':
        return _atlas_debug(cmd)

    if op_name == 'atlasProbe':
        return _atlas_probe(cmd)

    if op_name == 'atlasRetile':
        return _atlas_retile_probe(cmd)

    if op_name == 'rtcAnswer':
        return _rtc_answer(cmd)

    if op_name == 'rtcIce':
        return _rtc_ice(cmd)

    if op_name == 'rtcStop':
        return _rtc_stop(cmd)

    return False, {'error': 'unknown op: %s' % op_name}


# ---- WebServer DAT callbacks ----------------------------------------------

def onWebSocketOpen(webServerDAT, client, uri=None):
    _send(webServerDAT, client, {'kind': 'info', 'message': 'TD engine ready'})


def onWebSocketReceiveText(webServerDAT, client, data):
    try:
        cmd = json.loads(data)
    except Exception as e:
        _send(webServerDAT, client, {'kind': 'error', 'message': 'bad json: %s' % e})
        return
    try:
        ok, extra = _handle(cmd, webServerDAT, client)
    except Exception as e:
        ok, extra = False, {'error': str(e)}
    ack = {'kind': 'ack', 'reqId': cmd.get('reqId'), 'ok': ok}
    if isinstance(extra, dict):
        ack.update(extra)
    _send(webServerDAT, client, ack)


def onWebSocketReceiveBinary(webServerDAT, client, data):
    pass


def onHTTPRequest(webServerDAT, request, response):
    response['statusCode'] = 200
    response['statusReason'] = 'OK'
    response['data'] = 'TD Node IDE WebServer DAT is running.'
    return response
