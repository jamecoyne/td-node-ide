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
#
# Protocol: the editor connects to ws://127.0.0.1:9980/ and streams JSON command
# verbs, each carrying a "reqId". We echo an ack with the same reqId (plus any
# result fields). Commands may carry a "network" path to operate inside a COMP;
# it defaults to TARGET.
TARGET = '/project1'

import json
import base64

THUMB_W, THUMB_H = 200, 150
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
    'DAT': ['textDAT', 'tableDAT', 'executeDAT', 'chopexecuteDAT', 'nullDAT'],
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
    return {'family': o.family, 'opType': o.OPType, 'pages': pages,
            'error': bool(o.errors()), 'warning': bool(o.warnings())}


def _inputs(o):
    res = []
    for i, conn in enumerate(o.inputConnectors):
        for c in conn.connections:      # each is an OutputConnector on the source
            res.append({'from': c.owner.name, 'inlet': i})
    return res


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


# ---- command dispatch ------------------------------------------------------

def _handle(cmd, webServerDAT=None):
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

    if op_name == 'thumbnail':
        o = net.op(cmd['id'])
        if o is None or o.family not in ('TOP', 'COMP'):
            return False, {'error': 'not previewable: %s' % cmd.get('id')}
        try:
            return True, _thumbnail(o, cmd.get('w', THUMB_W), cmd.get('h', THUMB_H))
        except Exception as e:
            return False, {'error': 'thumb failed: %s' % e}

    if op_name == 'snapshot':
        ops = []
        for o in net.children:
            ex, ey = _from_td(o.nodeX, o.nodeY)
            ops.append({'id': o.name, 'type': o.OPType, 'family': o.family,
                        'x': ex, 'y': ey, 'inputs': _inputs(o),
                        'isCOMP': o.family == 'COMP',
                        'error': bool(o.errors()), 'warning': bool(o.warnings())})
        return True, {'network': net.path, 'ops': ops}

    if op_name == 'listOpTypes':
        return True, {'catalog': CATALOG}

    if op_name == 'pollDirty':
        return True, {'dirty': _dirty_pop(webServerDAT)}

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
        ok, extra = _handle(cmd, webServerDAT)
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
