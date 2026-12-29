"""Record raw mic (device 15) while playing the loopback question (device 12).

Saves the raw mic capture to perf/mic_hears.wav so we can feed it back through
the ASR offline and see exactly what the live pipeline's microphone hears.
"""
import time
import wave

import numpy as np
import sounddevice as sd

SR = 48000
REC_S = 5.0
OUT = "perf/mic_hears.wav"

# load + boost the question, resample to 48k
with wave.open("perf/ask_queue.wav", "rb") as w:
    qsr = w.getframerate()
    q = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
q = np.clip(q * 4.0, -1.0, 1.0)
x_old = np.arange(len(q)) / qsr
x_new = np.arange(int(len(q) * SR / qsr)) / SR
q48 = np.interp(x_new, x_old, q).astype(np.float32)

# start recording, then play after 1s so the speech lands mid-recording
rec = sd.rec(int(SR * REC_S), samplerate=SR, device=15, channels=1, dtype="float32")
time.sleep(1.0)
sd.play(q48, samplerate=SR, device=12)
sd.wait()  # wait for playback
sd.wait()  # wait for recording to complete

i16 = (np.clip(rec[:, 0], -1, 1) * 32767).astype(np.int16)
with wave.open(OUT, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(i16.tobytes())
print(f"wrote {OUT}: {REC_S}s @ {SR} Hz")
