# Compatibility Matrix — 2026-12-12
| Subsystem | Candidate | Host | Status | Evidence | Gap |
|---|---|---|---|---|---|
| Intelligence | lisa-uncensored Qwen3MoE 30.5B Q4_K_M | Ollama 32k ctx | VERIFIED | `ollama show` 18GB, tools+thinking | 16GB RAM forces CPU offload for long ctx; KV cache profiling pending (P0.3) |
| 3D Rendering | Godot 4 (preferred per directive) | Windows 11 | NOT INSTALLED | `godot --version` not found | Install Godot 4.3+ with transparent window support |
| Character | Blender 5.3 | Win | VERIFIED | present, used by hermes-work/blender-scenes | VRM addon (VRM1.0) not verified |
| ASR | Sherpa-ONNX | — | NOT INSTALLED | not on PATH | bench vs SenseVoice |
| VAD | Silero | — | NOT INSTALLED | — | evaluate |
| TTS | Kokoro/CosyVoice/Chatterbox | — | NOT INSTALLED | — | license/latency bench |
| Duplex | PersonaPlex/Moshi | personaplex repo | CLONED | D:/hermes-work/personaplex present | weights not pulled, CUDA 13.3 UMD OK |
| AvatarChat | OpenAvatarChat | cloned | CLONED | D:/hermes-work/OpenAvatarChat present | `uv run install.py` not executed |
| AEC | WebRTC APM | — | NOT INSTALLED | — | required for §5 |
| Memory | SQLite WAL + nomic-embed | — | PARTIAL | nomic-embed-text 274M in Ollama | schema not created |
| Autonomy | Hermes | D:/hermes-work/autonomy | PRESENT | repo exists | adapter interface not wired |
| Backend | Python asyncio 3.14.9 | — | VERIFIED | python 3.14.9 | — |
| Monitor | NVML (nvidia-smi) | — | VERIFIED | 610.88 works | pynvml binding not installed |
| CUDA toolkit | nvcc | — | MISSING | `nvcc: command not found` | need runtime only? OK (driver UMD 13.3) |
