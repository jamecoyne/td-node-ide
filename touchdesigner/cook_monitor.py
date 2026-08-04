# Optional push-based cook monitor for TD Node IDE.
#
# Without this, the editor refreshes thumbnails by polling every TOP ~2fps.
# With it, the editor asks "what changed?" (the `pollDirty` verb) and only
# re-fetches TOPs that actually cooked — much cheaper on big networks.
#
# SETUP (inside TouchDesigner):
#   1. Add an Execute DAT.
#   2. Paste this file into it (or point it at a Text DAT holding this file).
#   3. On the Execute DAT, turn ON "Frame End" (and "Start").
#   4. Make sure a WebServer DAT running webserver_callbacks.py exists.
#
# It records the names of TOPs in TARGET that cooked each frame into the
# WebServer DAT's storage; the WebServer handler drains that on `pollDirty`.

TARGET = '/project1'


def _ws():
    res = op('/').findChildren(type=webserverDAT, maxDepth=10)
    return res[0] if res else None


def onStart():
    ws = _ws()
    if ws:
        ws.store('tdide_monitor', True)
        ws.store('tdide_dirty', [])


def onFrameEnd(frame):
    ws = _ws()
    net = op(TARGET)
    if ws is None or net is None:
        return
    ws.store('tdide_monitor', True)
    dirty = set(ws.fetch('tdide_dirty', []))
    for o in net.children:
        if o.family == 'TOP' and o.cookFrame == frame:
            dirty.add(o.name)
    if dirty:
        ws.store('tdide_dirty', list(dirty))


def onCreate():
    onStart()
