"""Test: first lipsync phrase is held until AGENT_SPEECH_STARTED (not enqueue)."""
import sys, time
sys.path.insert(0, "src")
from lisa_companion import conversation_runtime as cr
from lisa_companion.audio_pipeline import EventType, DuplexEvent

# Instance without running __init__ (avoids audio-device init).
rt = object.__new__(cr.ConversationRuntime)

sent = []
class FakeEmitter:
    def send(self, text, dur, energy=None, gen_id=None, seq=None, offset=0.0):
        sent.append(dict(text=text, dur=dur, gen_id=gen_id, seq=seq, offset=offset))
    def stop(self):
        sent.append(dict(stop=True))

rt.lipsync_emitter = FakeEmitter()
rt._lipsync_seq = 0
rt._lipsync_offset = 0.0
rt._pending_first_cue = None
rt._speech_started = False
rt.bus = None

def mk_ev(etype, gen_id="gen-1", payload=None):
    return DuplexEvent(etype, time.monotonic(), "s", gen_id, gen_id, payload or {})

# 1. First phrase: held, NOT sent.
rt._emit_lipsync("first phrase", [0.0] * 24000, "gen-1")   # 1.0s
assert len(sent) == 0, f"first cue must be held until speech starts, got {sent}"
assert rt._pending_first_cue is not None and rt._pending_first_cue["text"] == "first phrase"
assert abs(rt._lipsync_offset - 1.0) < 1e-6, rt._lipsync_offset

# 2. Second phrase: sent immediately with cumulative offset.
rt._emit_lipsync("second phrase", [0.0] * 36000, "gen-1")  # 1.5s
assert len(sent) == 1, f"second cue should send now, got {sent}"
assert sent[0]["offset"] == 1.0 and sent[0]["seq"] == 1, sent[0]
assert abs(rt._lipsync_offset - 2.5) < 1e-6, rt._lipsync_offset

# 3. AGENT_SPEECH_STARTED flushes the pending first cue (offset 0).
rt._on_lipsync_bus_event(mk_ev(EventType.AGENT_SPEECH_STARTED, payload={"t": time.monotonic(), "stream_latency_ms": 15.0}))
assert len(sent) == 2, f"speech start must flush first cue, got {sent}"
assert sent[1]["text"] == "first phrase" and sent[1]["offset"] == 0.0 and sent[1]["seq"] == 2, sent[1]

# 4. Race guard: if speech already started, a new generation's first cue flushes immediately.
rt._lipsync_offset = 0.0
rt._pending_first_cue = None
rt._speech_started = True
rt._emit_lipsync("new first", [0.0] * 12000, "gen-2")   # 0.5s
assert len(sent) == 3 and sent[2]["text"] == "new first" and sent[2]["offset"] == 0.0, sent

# 5. Interrupt clears pending + speech_started flag.
rt._pending_first_cue = {"text": "stale", "dur": 1.0, "energy": [], "gen_id": "g"}
rt._speech_started = True
rt._on_lipsync_bus_event(mk_ev(EventType.AGENT_SPEECH_INTERRUPTED))
assert rt._pending_first_cue is None and rt._speech_started is False, "interrupt must clear pending cue + flag"

print("PASS lipsync anchor (first phrase -> AGENT_SPEECH_STARTED, chaining + stale rejection)")
