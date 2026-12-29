# P2.1 — Renderer GATE (transparent desktop avatar overlay)

**Date:** 2026-12-13  ·  **Decision:** **VRM (3D) via three.js + three-vrm in an Electron transparent window — reuse Lila's proven renderer.**

> **Correction:** an earlier revision of this note picked Live2D + WebView2. That was wrong. Receipt: there are **no `.moc3`/`.model3.json` files** in any project; **Lila renders VRM** (`three.js` + `@pixiv/three-vrm`); the TASK_LIST P2.2 line specifies **VRM 1.0**; and **.NET is not installed** so a C# WebView2 host was blocked anyway. Live2D was an unfounded assumption.

## Requirement (TASK_LIST 2.1 / 2.2)
Transparent overlay, click-through, DPI-aware, multi-monitor, 60 FPS on a single RTX 3090 already committed to the 30.5B model. Avatar format per P2.2: **VRM 1.0** (GLTF/GLB/FBX→VRM via Blender).

## Evidence (what's actually on the machine)
- **Lila** (`D:\hermes-work\lila\desktop`) already renders a VRM avatar: `renderer.js` uses `three.js` + `@pixiv/three-vrm` (importmap, jsDelivr), Web Audio for mic/TTS/lipsync, in a transparent always-on-top window. **This is a working VRM renderer we can reuse.**
- **Node v22 + npm 10** installed → Electron host is buildable without new toolchains.
- **AIRI** ships a **Godot-exported** character stage (`resources/godot-stage/godot-stage.exe`, 109 MB) — i.e. AIRI uses Godot for its face, not Electron+Live2D.
- **.NET and Godot are NOT installed** → C# WebView2 and Godot would each require installing a new toolchain.

## Comparison (corrected)
| Option | Transparent + click-through | VRM support | Footprint | Verdict |
|---|---|---|---|---|
| **Electron + three.js + three-vrm** | ✅ (`transparent:true` + `setIgnoreMouseEvents`) | ✅ (proven in Lila) | med (Chromium) | **PICK — reuse Lila** |
| Godot 4 (VRM addon) | ✅ native | ⚠️ via addon | 109 MB engine (AIRI ships it) | fallback |
| WebView2 + three-vrm | ✅ (Win32 shim) | ✅ | low | needs .NET (absent) |
| Unity | ⚠️ native shim | ⚠️ via UniVRM | high + licensing | reject |
| Unreal | ❌ | ❌ | very high | reject |
| Live2D (Cubism Web) | ✅ | n/a (2D) | low | **rejected — wrong format** |

## Decision
1. **VRM (3D) is the avatar format** — task list P2.2 + Lila's existing renderer agree.
2. **Reuse Lila's `desktop/` renderer** (three.js + three-vrm + Web Audio lipsync) as the "face"; keep `lisa-companion` as the "brain" — separate processes, wired over a local socket (TTS audio for lipsync, `EmbodimentController` events for expression/gesture).
3. This is the "reuse Lila's code where relevant" path the mission already sanctioned — Lila's renderer is directly relevant.

## Rejected with reason
- **Live2D** — no assets exist; wrong format (my earlier error, now corrected).
- **Godot** — AIRI proves it works, but it's a 109 MB separate engine, VRM is addon-only, and it's not installed; Lila's renderer already does the job lighter.
- **Unity/Unreal** — heavy, licensed, poor fit for a transparent desktop pet.

## Next (bounded)
P2.2: stand up the minimal Electron host + Lila's three-vrm renderer (or a trimmed copy) rendering a bundled VRM sample, transparent + click-through, and wire lipsync from `lisa-companion` TTS events over a local socket.
