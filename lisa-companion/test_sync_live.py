"""Live sync test: real Kokoro TTS -> speaker -> AGENT_SPEECH_STARTED -> lipsync cue.

Bypasses the LLM (not needed to measure mouth-vs-audio sync) but exercises the
real playback engine, the real SPEECH_STARTED event, and the first-phrase
anchor added in conversation_runtime._on_lipsync_bus_event.
"""
import sys, time, logging
sys.path.insert(0, "src")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

from lisa_companion.conversation_runtime import ConversationRuntime

rt = ConversationRuntime()
gen_id = "sync-test-1"
phrase = "This is a live synchronization measurement test."

pcm = rt.pipeline.wasapi.tts.synth_phrase(phrase, gen_id)
if pcm is None or len(pcm) == 0:
    print("SYNC_TEST_FAIL TTS returned no audio")
    sys.exit(1)
print(f"[sync] pcm len={len(pcm)} dur={len(pcm)/24000:.3f}s")

# Mirror stream(): enqueue playback, then emit the (held) first lipsync cue.
t_enqueue = time.monotonic()
ok = rt.pipeline.wasapi.playback.play(pcm, gen_id, gen_id)
print(f"[sync] playback.play -> {ok} at t+{(time.monotonic()-t_enqueue)*1000:.1f}ms")
rt._emit_lipsync(phrase, pcm, gen_id)  # first phrase: held until SPEECH_STARTED

time.sleep(2.5)
rt.pipeline.wasapi.playback.end_generation(gen_id)
time.sleep(1.0)
rt.stop()
print("[sync] done")
