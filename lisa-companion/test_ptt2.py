import time, sys, os
os.environ["OLLAMA_HOST"]="http://127.0.0.1:11434"
os.environ["LISA_TTS"]="edge"
os.environ["LISA_PTT"]="1"
sys.path.insert(0, r"D:/hermes-work/lisa-companion/src")
from lisa_companion.conversation_runtime import ConversationRuntime
rt=ConversationRuntime()
print(f"PTT init {rt.current_gen} ptt={rt._ptt}")
rt._on_asr_final("Hi Lisa, can you hear me?")
time.sleep(6)
print(f"after 6s playing={rt.tts.is_playing()} gen={rt.current_gen}")
rt._on_asr_final("Tell me a one sentence joke")
time.sleep(5)
print(f"joke playing={rt.tts.is_playing()} bus={len(rt.bus.q.queue) if hasattr(rt.bus,'q') else 'ok'}")
rt.tts.stop()
time.sleep(0.5)
rt.stop()
print("PTT 2-turn PASS no heap crash")
