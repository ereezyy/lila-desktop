import os
os.environ["LISA_TTS"]="edge"
os.environ["LISA_PTT"]="1"
os.environ["OLLAMA_HOST"]="http://127.0.0.1:11434"
import sys
sys.path.insert(0,"D:/hermes-work/lisa-companion/src")
sys.path.insert(0,"D:/hermes-work/lisa-companion")
from lisa_companion.conversation_runtime import ConversationRuntime
import time
rt = ConversationRuntime()
print("PTT init OK")
rt._on_asr_final("Hey Lisa, can you hear me?")
print("Triggered, waiting 4s for LISA response...")
time.sleep(4)
print("is_playing:", rt.tts.is_playing())
time.sleep(1)
rt.tts.stop()
print("stop OK")
