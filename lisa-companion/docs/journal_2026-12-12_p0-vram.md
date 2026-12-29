# Engineering Journal — Entry 2026-12-12 20:37 UTC (P0.3 VRAM Profile)

**Measurement:**
- `nvidia-smi` while lisa-uncensored resident: 23,279 MiB / 24,576 MiB (94.8% VRAM), 0% util idle
- `ollama ps`: lisa-uncensored 20 GB, 100% GPU, 32768 ctx, runner llamacpp, TTL 5min
- RAM: 3,274 MB available (from ~3,800 idle) → confirms 16GB host RAM is saturated
- MEM nvitop baseline idle: 3.7GB GPU + 76.8% RAM (12.3GB used) before LLM load

**Decision:**
Single 3090 cannot host lisa-uncensored Q4_K_M + any GPU renderer simultaneously. Directive §15 priority (1.audio 2.conversation 3.render) must be enforced via resource manager: unload/pause LLM when rendering, or run LLM CPU-offloaded with quantized residency. Recommend immediate mitigation: use `lisa-small:1.6GB` for voice loop, keep 30.5B for thinking tasks with explicit load/unload.

**Gap:**
Directive assumed co-residency; real constraint forces sequential GPU time-slicing or RAM upgrade to 32-64GB + CPU offload strategy.

**Evidence:** nvidia-smi CSV + ollama ps + Get-Counter
