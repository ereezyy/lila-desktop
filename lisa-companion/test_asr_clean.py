"""Decisive ASR test: feed CLEAN synthesized speech (Kokoro TTS) straight into
the live StreamingASR, bypassing mic/gain/resample/AEC entirely."""
import sys, numpy as np
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR, StreamingTTS

tts = StreamingTTS(sample_rate=24000)
pcm = tts.synth_phrase("Hello, this is a test of the speech recognition system.", "asr-test")
if pcm is None or len(pcm) == 0:
    print("ASR_TEST_FAIL: TTS produced no audio"); sys.exit(1)
print(f"TTS pcm len={len(pcm)} sr=24000 rms={float(np.sqrt(np.mean(np.asarray(pcm,dtype='float32')**2))):.4f}")

# resample 24k -> 16k (same np.interp method the live path uses)
src = np.asarray(pcm, dtype='float32')
n = max(1, round(len(src) * 16000 / 24000))
pcm16 = np.interp(np.arange(n) * 24000 / 16000, np.arange(len(src)), src).astype(np.float32)
print(f"pcm16 len={len(pcm16)} rms={float(np.sqrt(np.mean(pcm16**2))):.4f}")

asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print("ASR RESULT:", repr(asr.get_result()))
