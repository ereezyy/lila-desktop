import sounddevice as sd, numpy as np, wave, sys

sr = 48000
dur = 12
device = 15

print(f"RECORDING {dur}s from device {device} @ {sr}Hz ...", flush=True)
rec = sd.rec(int(sr*dur), samplerate=sr, channels=1, dtype='float32', device=device)
sd.wait()
rec = rec[:, 0] if rec.ndim > 1 else rec
rms = float(np.sqrt(np.mean(rec**2)))
peak = float(np.max(np.abs(rec)))
print(f"DONE rms={rms:.5f} peak={peak:.5f}", flush=True)

out = 'perf/diag_mic_raw.wav'
with wave.open(out, 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes((np.clip(rec, -1, 1) * 32767).astype(np.int16).tobytes())
print(f"SAVED {out}", flush=True)
