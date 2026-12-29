# Benchmark Report — 2026-12-12
Host: 1x RTX 3090 24GB / 16GB RAM / Ollama lisa-uncensored:latest Q4_K_M

| test | ttft_s | total_s | tps | vram_used_mb | notes |
|---|---|---|---|---|---|
| cold_load_4K | — | 14.92 | — | — | |
| ctx_2048_native | 15.808 | 15.887 | 88.4 | 21798 | |
| ctx_4096_native | 15.485 | 15.564 | 89.0 | 21947 | |
| ctx_8192_native | 15.972 | 16.055 | 84.5 | 22072 | |
| ctx_16384_native | 15.956 | 16.04 | 83.4 | 22558 | |
| thinking_False | 15.74 | 16.157 | 189.4 | 21890 | |
| thinking_True | 0.145 | 0.524 | 205.7 | 21889 | |
| api_native | 0.18 | 0.227 | 149.5 | 21889 | |
| api_openai | 15.616 | 15.691 | 106.7 | 23401 | |
| cancel_latency | — | 0.503 | — | — | |
| small_4K | 3.03 | 3.09 | 149.8 | 24217 | |

## Recommendation
Select smallest ctx that passes conversational quality (likely 4K) with think=False for Reflex/Conversation, think=True only for Deliberative. Use lisa-small for background/light tasks. Keep warm residency; do not unload to render — time-slice or offload instead per Dir003.
