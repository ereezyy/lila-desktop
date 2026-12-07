# Kim — desktop companion (3D shell)

A transparent, frameless, always-on-top window with a 3D VRM girl floating on your
desktop. She listens, thinks (Venice), speaks (Deepgram), and mouth-syncs to her voice.

```
renderer (three.js + @pixiv/three-vrm)
   └── window.api ── IPC ──> main.js (Venice LLM + Deepgram STT/TTS)
```

## Run
```bash
cd /d/hermes-work/lila/desktop
npm install          # pulls electron (~first time is slow, ~100MB)
npm start
```

- **Drag** her anywhere (the whole window is a drag region).
- **Ctrl+Shift+K** quits.
- Keys come from `../.env` (gitignored); they never touch the renderer.

## First-run notes (be honest, this is v1)
- The **mic + lipsync + Web Audio path is written but not run on this box** — the API
  legs are verified, the GUI isn't. Run it and tell me what breaks; likely tuning points:
  mic threshold, camera distance, and whether she faces the camera (if her back is to
  you, flip `vrm.scene.rotation.y` in `renderer.js`).
- She needs **internet** for the CDN three.js/three-vrm import + the Venice/Deepgram APIs.
- three.js and @pixiv/three-vrm load from jsDelivr via an importmap — bundle later if
  you want a fully offline single file.

## Model
`models/kim.vrm` — VRM 1.0, 16.3 MB, SpringBone hair + MToon shading (verified valid).
Swap in any other `.vrm` by replacing that file.
