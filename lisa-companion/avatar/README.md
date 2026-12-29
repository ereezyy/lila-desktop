# lisa-avatar

LISA's VRM avatar — a transparent, click-through, always-on-top Electron window that
renders `kim.vrm` (three.js + @pixiv/three-vrm) with idle motion, blinking, and gaze.

Reuses Lila's proven framing/lighting/idle-animation code and its `kim.vrm` model.
`animate.js` (Lila's gesture + viseme "animation brain", exposed as `window.KimAnim`)
is bundled in and loaded but not yet wired — that's the P3 lipsync/gesture step.

## Run

```bash
cd D:/hermes-work/lisa-companion/avatar
npm install
npm start          # = esbuild bundle + electron .
```

## Files

- `main.js` — transparent/frameless/always-on-top window; `setIgnoreMouseEvents(true, {forward:true})`
  makes the transparent region click-through. Logs `WINDOW_LOADED`, forwards the renderer
  console, and captures `../perf/avatar_gate.png` when the model reports ready.
- `index.html` — `<canvas id="c">` + status div, transparent background.
- `renderer.js` — loads `models/kim.vrm`, auto-frames the camera, runs the idle animation loop.
- `animate.js` — copied from Lila; pure animation brain (`window.KimAnim`), reserved for P3.
- `models/kim.vrm` — the VRM model (copied from Lila).

## Verification

On launch, expect these on stdout:

```
WINDOW_LOADED
[renderer] MODEL_LOADED maxDim=… bones=…/32
[verify] LISA · MODEL_LOADED
[verify] SCREENSHOT_SAVED D:\hermes-work\lisa-companion\perf\avatar_gate.png
```

Local only — three and three-vrm are npm deps, bundled with esbuild (no CDN).
