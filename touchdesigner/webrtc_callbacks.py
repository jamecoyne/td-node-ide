# Callbacks DAT for the WebRTC DAT used by TD Node IDE's live viewer.
#
# SETUP (once, inside TouchDesigner):
#   1. Create a WebRTC DAT at /project1/webrtc1 (matches WEBRTC_DAT in
#      webserver_callbacks.py). Leave STUN/TURN empty — the editor and TD run on
#      the same machine, so host (loopback) ICE candidates are sufficient.
#   2. Paste THIS file into a Text DAT and point the WebRTC DAT's "Callbacks DAT"
#      parameter at it.
#
# Role: TD is the OFFERER. After webserver_callbacks.py calls openConnection() +
# attaches the Video Stream Out TOP track + createOffer(), the WebRTC DAT
# produces the local offer SDP and ICE candidates ASYNCHRONOUSLY through the
# callbacks below. onOffer (a) sets the offer locally and (b) forwards it to the
# browser over the WebServer DAT socket, addressed to the client stashed in the
# WebRTC DAT's storage (tdide_ws / tdide_client) by _rtc_start(). The browser
# answers (→ webserver_callbacks._rtc_answer), so onAnswer here is unused.
#
# Callback signatures follow TouchDesigner's WebRTC DAT (verified against the
# WebrtcDAT_Class reference + Derivative forum examples):
#   onOffer(webrtcDAT, connectionId, localSdp)
#   onAnswer(webrtcDAT, connectionId, localSdp)
#   onIceCandidate(webrtcDAT, connectionId, candidate, sdpMLineIndex, sdpMid)

import json

DEBUG = True     # print callback activity to the TD textport while wiring this up


def _push(webrtcDAT, sub, connectionId, **extra):
    node_id = (webrtcDAT.fetch('tdide_conn2id', {}) or {}).get(connectionId)
    ws = webrtcDAT.fetch('tdide_ws', None)
    client = webrtcDAT.fetch('tdide_client', None)
    if DEBUG:
        print('TDNodeIDE push %s: id=%s ws=%s client=%s' % (
            sub, node_id, ws is not None, client is not None))
    if ws is None or client is None or node_id is None:
        return
    msg = {'kind': 'rtc', 'sub': sub, 'id': node_id}
    msg.update(extra)
    try:
        ws.webSocketSendText(client, json.dumps(msg))
    except Exception as e:
        print('TDNodeIDE rtc push failed:', e)


def onOffer(webrtcDAT, connectionId, localSdp):
    """Local offer SDP is ready → set it locally, then send it to the browser."""
    if DEBUG:
        print('TDNodeIDE onOffer conn=%s len=%d' % (connectionId, len(localSdp or '')))
    try:
        webrtcDAT.setLocalDescription(connectionId, 'offer', localSdp)
    except Exception as e:
        print('TDNodeIDE setLocalDescription failed:', e)
    _push(webrtcDAT, 'offer', connectionId, sdp=localSdp)


# Unused in this flow (the browser answers), kept for completeness.
def onAnswer(webrtcDAT, connectionId, localSdp):
    pass


def onIceCandidate(webrtcDAT, connectionId, candidate, sdpMLineIndex, sdpMid):
    """A local ICE candidate was gathered → trickle it to the browser."""
    _push(webrtcDAT, 'ice', connectionId,
          candidate={'candidate': candidate,
                     'sdpMid': sdpMid,
                     'sdpMLineIndex': sdpMLineIndex})
