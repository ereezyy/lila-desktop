"""Isolate the AEC: feed clean TTS through AECProcessor.process_capture (empty
far-end) then into the ASR. If transcription degrades, the AEC is corrupting
the signal; if not, the AEC is clean and the mic path is the issue."""
import sys, numpy as np
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import StreamingASR, StreamingTTS, AECProcessor

tts = StreamingTTS(sample_rate=24000)
pcm = tts.synth_phrase("Hello, this is a test of the speech recognition system.", "aec-test")
src = np.asarray(pcm, dtype='float32')
n = max(1, round(len(src) * 16000 / 24000))
pcm16 = np.interp(np.arange(n) * 24000 / 16000, np.arange(len(src)), src).astype(np.float32)
print(f"clean pcm16 rms={float(np.sqrt(np.mean(pcm16**2))):.4f}")

aec = AECProcessor(sample_rate=16000)
# feed through AEC with NO far-end (simulating idle)
out_frames = []
for i in range(0, len(pcm16), 320):
    chunk = pcm16[i:i+320]
    out_frames.append(aec.process_capture(chunk))
out = np.concatenate(out_frames).astype(np.float32)
print(f"post-AEC rms={float(np.sqrt(np.mean(out**2))):.4f}")

asr = StreamingASR(16000)
for i in range(0, len(out), 320):
    asr.accept_pcm(out[i:i+320])
print("ASR RESULT (post-AEC):", repr(asr.get_result()))
