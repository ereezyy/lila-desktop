"""Run the previously-captured voice_capture.wav through the NEW zipformer2 model."""
import sys, numpy as np, wave
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR

w = wave.open("voice_capture.wav", "rb")
sr = w.getframerate()
n = w.getnframes()
rec = np.frombuffer(w.readframes(n), dtype='int16').astype('float32') / 32767.0
w.close()
print(f"wav sr={sr} n={n} raw rms={float(np.sqrt(np.mean(rec**2))):.4f}")

# normalize to RMS 0.12 (same as the offline capture test)
raw_rms = float(np.sqrt(np.mean(rec**2)))
if raw_rms > 0:
    rec = rec * (0.12 / raw_rms)
rec = np.clip(rec, -1, 1)

n16 = max(1, round(len(rec) * 16000 / sr))
pcm16 = np.interp(np.arange(n16) * sr / 16000, np.arange(len(rec)), rec).astype(np.float32)

asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print("ASR RESULT (new model):", repr(asr.get_result()))
