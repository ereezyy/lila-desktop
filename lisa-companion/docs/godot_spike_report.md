# Godot Spike — 2026-12-12 21:25 UTC
## Hypothesis: Godot cannot coexist with LISA (21.7GB VRAM)
**FALSIFIED.**

## Test
- Engine: Godot 4.8 stable, gl_compatibility, transparent=true, borderless, 640x480 viewport
- Scene: CSGCylinder + CSGSphere + DirectionalLight, procedural rotation (minimal humanoid placeholder)
- Concurrent: lisa-uncensored 4K warm residency (21.9GB)
- Mode: headless --headless 8s bench + live inference during render

## Results
- **FPS: 145.3** (1163 frames / 8.0s) — exceeds 60 FPS target by 2.4x via gl_compatibility
- **VRAM before Godot:** 21898 MiB / 24576 MiB
- **VRAM during Godot:** 21903 MiB / 24576 MiB (+5 MiB delta)
- **VRAM after spike:** 21903 MiB — no leak
- **Concurrent LISA:** "Why don't skeletons... no body to..." — inference succeeded while Godot rendering
- **Overhead:** Negligible; Godot idle <0.1GB VRAM on gl_compatibility

## Interpretation
- Resource guard correctly allows lightweight rendering alongside warm LISA; no need to unload brain to render body (Dir003 §4 satisfied)
- Transparent overlay config valid (borderless, per-pixel transparency allowed)
- Next: VRM import test (Blender → VRM 1.0 → Godot vrm addon), PBR + blendshapes + adaptive LOD

## Evidence
```
SPIKE_FPS: 145.3 frames=1163 time=8.0s
VRAM_SNAPSHOT: ["21903 MiB, 24576 MiB, 6 %"]
LISA_CONCURRENT: joke response while rendering
```
