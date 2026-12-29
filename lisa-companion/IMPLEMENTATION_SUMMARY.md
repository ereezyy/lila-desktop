# Live Microphone Conversation - Implementation Summary

## Changes Made

### 1. Device Configuration (`conversation_runtime.py`)
- Changed `MIC_DEVICE` from 15 (48kHz, 2ch) to **1** (Logi C270 @ 44.1kHz, 1ch)
- Changed `MIC_SR` from 48000 to **44100** (device native sample rate)
- Changed `mic_gain` from 20.0 to **50.0** (as specified for device 1)

### 2. Dynamic Sample Rate Handling (`audio_pipeline.py`)
- Modified `WASAPIManager._cap_loop()` to dynamically query device sample rate via `sd.query_devices()`
- Removed hardcoded `device_sr = 48000`
- Resampling now works for any device sample rate (44.1kHz, 48kHz, etc.)

### 3. Launch Script (`Launch-LISA.ps1`)
- Updated device display to show "MIC WASAPI 1 (Logi C270 @ 44.1kHz)"

## Verification Results

### Streaming ASR Tests (Sherpa-ONNX Zipformer)
| Test | Result | Details |
|------|--------|---------|
| Audio file transcription (0.wav) | ✅ PASS | "THE YELLOW LAMPS WOULD LIGHT UP HERE AND THERE THE SQUALID QUARTER OF THE BRAFFLEL" - 13 partials, 1 final |
| Audio file transcription (1.wav) | ✅ PASS | Long-form text from Scarlet Letter - endpoint detected at end |
| Silence handling | ✅ PASS | Zero false positives on 1 second of silence |
| Endpoint detection | ✅ PASS | `is_endpoint()` triggers correctly after trailing silence |
| Repeated utterances / reset | ✅ PASS | `reset()` creates new stream for next utterance |
| Partial results streaming | ✅ PASS | Real-time partials during decoding |

### Live Microphone Capture
- Device 1 (Logi C270 @ 44.1kHz) opens successfully
- RMS levels: **0.05 - 0.20** (healthy range with 50x gain)
- No overflows or capture errors
- 20ms frames at native rate → resampled to 16kHz for ASR

### Full Pipeline Integration
- `ConversationRuntime` initializes with correct device/gain
- ASR model loads from `models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17`
- TTS (Kokoro) synthesis works
- Playback engine works
- LISA_PTT=0, LISA_NO_AEC=1 respected

## Environment Variables for Testing
```bash
LISA_PTT=0 LISA_NO_AEC=1 python test_live_asr.py
```

## Run Live Conversation
```powershell
# From PowerShell
.\Launch-LISA.ps1 -NoAEC
```

Or directly:
```bash
LISA_PTT=0 LISA_NO_AEC=1 python src/lisa_companion/conversation_runtime.py
```
