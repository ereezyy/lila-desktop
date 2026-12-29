"""Mic-quality test: play a known TTS phrase through the speakers, record it
back through the Logi C270 mic, and run the ASR on the recording. If this
doesn't transcribe, the mic can't capture transcribable audio (distance/gain
independent)."""
import sys, threading, time, numpy as np, sounddevice as sd
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR, StreamingTTS

PHRASE = "the quick brown fox jumps over the lazy dog"

tts = StreamingTTS(sample_rate=24000)
pcm = tts.synth_phrase(PHRASE, "mictest")
if pcm is None or len(pcm) == 0:
    print("TTS FAIL"); sys.exit(1)
dur = len(pcm) / 24000
print(f"TTS dur={dur:.2f}s rms={float(np.sqrt(np.mean(np.asarray(pcm,dtype='float32')**2))):.4f}")

# record mic while playing
rec = np.zeros(int((dur + 1.5) * 48000), dtype='float32')
rec_idx = [0]

def _cb(indata, frames, t, status):
    n = min(len(indata), len(rec) - rec_idx[0])
    if n > 0:
        rec[rec_idx[0]:rec_idx[0]+n] = indata[:n, 0]
        rec_idx[0] += n

stream = sd.InputStream(device=15, samplerate=48000, channels=1, dtype='float32', callback=_cb)
stream.start()
# play TTS on speakers (device 12, resample 24k -> 48k)
play = np.interp(np.arange(int(len(pcm)*48000/24000))*24000/48000,
                 np.arange(len(pcm)), np.asarray(pcm,dtype='float32')).astype('float32')
sd.play(play, samplerate=48000, device=12)
sd.wait()
time.sleep(0.5)
stream.stop(); stream.close()

rec = rec[:rec_idx[0]]
mic_rms = float(np.sqrt(np.mean(rec**2)))
print(f"mic captured rms={mic_rms:.4f} peak={float(np.max(np.abs(rec))):.4f}")

# resample 48k -> 16k, normalize, ASR
n16 = max(1, round(len(rec) * 16000 / 48000))
pcm16 = np.interp(np.arange(n16)*48000/16000, np.arange(len(rec)), rec).astype(np.float32)
if mic_rms > 0:
    pcm16 = pcm16 * (0.12 / mic_rms)  # normalize to RMS 0.12
pcm16 = np.clip(pcm16, -1.0, 1.0)

asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print("ASR RESULT (speaker->mic):", repr(asr.get_result()))
