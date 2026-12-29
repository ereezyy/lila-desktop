"""Check: does sherpa get_result (partial) expose text mid-stream on CLEAN audio?"""
import sys, numpy as np
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR, StreamingTTS

tts = StreamingTTS(sample_rate=24000)
pcm = tts.synth_phrase("the quick brown fox jumps over the lazy dog", "pt")
src = np.asarray(pcm, dtype='float32')
n = max(1, round(len(src) * 16000 / 24000))
pcm16 = np.interp(np.arange(n) * 24000 / 16000, np.arange(len(src)), src).astype(np.float32)
print(f"clean rms={float(np.sqrt(np.mean(pcm16**2))):.4f}")

asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
    if (i // 320) % 25 == 0:
        try:
            part = asr._rec.get_result(asr._stream).strip()
        except Exception as e:
            part = f"ERR:{e}"
        print(f"frame {i//320}: partial={part!r}")
print("FINAL get_result():", repr(asr.get_result()))
