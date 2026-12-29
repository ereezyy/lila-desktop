"""Synthesize the loopback question to a WAV (Kokoro), then exit.

Two-process design on purpose: this process loads Kokoro, writes the WAV, and
exits — freeing its RAM before the live runtime's turn fires. Playback is a
separate lightweight sounddevice call so the turn isn't competing with a second
resident Kokoro.
"""
import sys
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

import numpy as np

from lisa_companion.audio_pipeline import StreamingTTS

PHRASE = "what needs my attention"
OUT = Path(__file__).parent.parent / "perf" / "ask_queue.wav"

tts = StreamingTTS(sample_rate=24000)
pcm = tts.synth_phrase(PHRASE, "loopback")
i16 = (np.clip(pcm, -1.0, 1.0) * 32767).astype(np.int16)
with wave.open(str(OUT), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(24000)
    w.writeframes(i16.tobytes())
print(f"wrote {OUT}: {len(pcm) / 24000:.2f}s @ 24000 Hz")
