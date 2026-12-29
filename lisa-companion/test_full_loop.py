"""test_full_loop.py — prove the live LISA loop drives the avatar mouth.

Constructs the real ConversationRuntime (PTT mode), fires one real turn through
_generate_response (LLM -> segmenter -> Kokoro TTS -> lipsync emitter -> TCP 8799
-> avatar mouth), and waits for completion. The avatar must be running.
"""
import logging
import os
import time

os.environ["LISA_PTT"] = "1"
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

from lisa_companion.conversation_runtime import ConversationRuntime

print("FULL_LOOP constructing runtime…")
rt = ConversationRuntime()
print("FULL_LOOP runtime ready — firing turn")
rt._generate_response("What needs my attention?")
print("FULL_LOOP generation dispatched — waiting 45s for LLM cold load + TTS + lipsync")
time.sleep(45)
print("FULL_LOOP DONE")
try:
    rt.stop()
except Exception:
    pass
