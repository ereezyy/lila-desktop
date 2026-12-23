# LILA ← Lisa renderer harvest (Godot avatar)

Harvested from `D:\hermes-work\lisa-companion\avatar-godot\` on 2026-12-16. Verified live.

## What was harvested
- `main.gd`, `main.tscn`, `project.godot` — Godot 4.8 VRM avatar renderer.
  - Loads `models/kim.glb`, auto-frames camera, drives VRM 1.0 `Fcl_MTH_*` visemes
    (blend-shape indices 39–43) from vowel/digraph units.
  - TCP server on `127.0.0.1:8799`, newline-delimited JSON: `{type:"speak"|"stop"|"screenshot",...}`.
- `models/kim.glb` (17,075,204 B) — the VRM in GLB form (Godot needs GLB; the
  Electron path in `desktop/` uses `models/kim.vrm`).
- `../lipsync.js` — Node port of `lisa-companion/src/lisa_companion/lipsync_emitter.py`
  (`LipsyncEmitter`, `phraseDuration`, `energyEnvelope`). Pure, zero-dep, tested.
- `../tests/lipsync.test.js` — 4/4 pass (`node --test tests/lipsync.test.js`).

## Godot engine on this machine
- `C:\Users\User\Downloads\Godot_v4.8-beta2_win64.exe\`
  - `Godot_v4.8-beta2_win64.exe` (GUI)
  - `Godot_v4.8-beta2_win64_console.exe` (console — use this for stdout/capture)
- Not on PATH. Invoke by full path.

## Verified (2026-12-16, real run)
```
Godot Engine v4.8.beta2.official
Vulkan 1.4.341 - Forward+ - RTX 3090
MODEL_LOADED bones=174 face_meshes=1
FRAMED max_dim=1.68078875541687
TCP_LISTENING port=8799
SPEAK len=31 dur=1.899 off=25.815 visemes=8   (cues from the LIVE Lisa brain's emitter)
FPS_AVG 1992.0
```
- Screenshot (`harvest_verify.png`) confirmed via vision: Kim avatar renders
  (brown hair/ahoge, dark tactical outfit), full body, T-pose.

## Caveats / not done
- **Transparent overlay shows white in capture** — inherited from the Lisa project
  (`project.godot` sets `transparent=true` + per-pixel transparency, but the captured
  frame is white). Needs a real transparency fix before this replaces LILA's window.
- **Not wired into LILA yet** — `main.js` still uses the Electron/three.js renderer.
  Remaining: spawn Godot (`LILA_RENDERER=godot`), and emit lipsync cues from the TTS
  PCM via `lipsync.js` (`makeSpeaker` path in `main.js`).
- **Live Lisa stack was running during the test** (Python brain PID 27468 ↔ Godot GUI
  PID 31592 on :8799). Left untouched. It is the source of the real `SPEAK` cues above.

## Naming
Lisa = Lila = Kim, one project. `lila/` is the typo'd repo; canonical name is Lisa.
Repo rename (`lila` → `lisa`) is a separate, un-done step.
