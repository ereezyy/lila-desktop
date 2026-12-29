"""Record 30s of raw mic, save WAV, then batch-ASR with RMS normalization.
Definitively answers whether Eddy's voice is decodable offline."""
import sys, time, numpy as np, sounddevice as sd
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR

SR = 48000
DUR = 30
rec = np.zeros(SR * DUR, dtype='float32')
idx = [0]

def cb(indata, frames, t, status):
    n = min(len(indata), len(rec) - idx[0])
    if n > 0:
        rec[idx[0]:idx[0]+n] = indata[:n, 0]
        idx[0] += n

print("RECORDING 30s — SPEAK NOW", flush=True)
with sd.InputStream(device=15, samplerate=SR, channels=1, dtype='float32', callback=cb):
    for i in range(DUR * 5):
        time.sleep(0.2)
        seg = rec[max(0, idx[0]-SR//2):idx[0]]
        print(f"  t={(i+1)*0.2:.1f}s rms={float(np.sqrt(np.mean(seg**2))):.4f}", flush=True)

rec = rec[:idx[0]]
raw_rms = float(np.sqrt(np.mean(rec**2)))
print(f"raw rms={raw_rms:.4f} peak={float(np.max(np.abs(rec))):.4f}", flush=True)

# write raw WAV for later analysis
import wave
w = wave.open("voice_capture.wav", "wb")
w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((np.clip(rec, -1, 1) * 32767).astype('int16').tobytes())
w.close()
print("saved voice_capture.wav", flush=True)

# normalize to RMS 0.12 and batch-ASR
if raw_rms > 0:
    rec = rec * (0.12 / raw_rms)
rec = np.clip(rec, -1.0, 1.0)
n16 = max(1, round(len(rec) * 16000 / SR))
pcm16 = np.interp(np.arange(n16) * SR / 16000, np.arange(len(rec)), rec).astype(np.float32)

asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print("ASR RESULT:", repr(asr.get_result()), flush=True)
