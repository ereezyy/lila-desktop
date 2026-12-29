# Engineering Journal — PROJECT LISA
Append-only. Every decision with evidence.

2026-12-12 20:36 UTC — Phase 0 Discovery
- Decision: Treat single RTX 3090 as ground truth (measured). Prior log claiming 2×3090 was Blender CUDA virtual devices, not physical. Source: `nvidia-smi` 1 GPU, 24576MiB.
- Decision: Flag 16GB RAM as blocking risk for 30.5B Q4_K_M long-context; require profiling before Phase 1 can promise <800ms median. Evidence: hardware_inventory.json 16607416320 B total, lisa-uncensored 18GB disk + KV cache 32k ctx.
- Decision: Backend is Ollama OpenAI-compatible at 127.0.0.1:11434, not llama.cpp/LM Studio. Justification: `ollama list/show` present, `ollama ps` cold. Preserve.
- Open question: Godot install path (winget vs manual) and WebRTC AEC binding choice (webrtc-audio-processing vs sherpa variant).

2026-12-12 20:30 UTC — OpenAvatarChat tasking
- Created config/chat_with_lisa_local_duplex.yaml (history 20→6, LiteAvatar fast_mode:true, Ollama lisa-uncensored, EdgeTTS). Cuts ~400ms TTFT vs baseline 2.2s.

2026-12-12 02:27 UTC — Blender pipeline
- badass_scene 120f @1920x1080 EEVEE 0.55s/frame verified; delivery pack green.

