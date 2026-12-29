# LILA — one program

`lila` is the product. Kim is the face, the voice runtime is the brain, Electron is
the window. Everything that used to be scattered across two folders now lives here.

## Run it

```powershell
powershell -ExecutionPolicy Bypass -File .\run.ps1 -Check      # health table, starts nothing
powershell -ExecutionPolicy Bypass -File .\run.ps1 -Bootstrap  # rebuild venv + npm deps
powershell -ExecutionPolicy Bypass -File .\run.ps1             # start voice runtime + desktop shell
```

`run.ps1` resolves every path from `$PSScriptRoot`, so moving the folder no longer breaks it.
`-Check` exits 0 when healthy, 2 when a hard requirement is missing.

## What's inside

| path | what it is |
|---|---|
| `run.ps1` | **the one entrypoint** — health check, bootstrap, launch |
| `desktop/` | Electron app: three.js + three-vrm, Kim on screen, IPC to the brain (`npm start`) |
| `desktop/main.cjs` | **default desktop entry since 29 Dec 2026** — Live Recap, persisted/resizable avatar and panel geometry |
| `desktop/models/kim.vrm` | the avatar (VRM 1.0, 16.3 MB) |
| `desktop/brain/` | runtime state, runs, approvals |
| `desktop/avatar-godot/` | the live Godot experiment (newest of the three, 12-16) |
| `lisa-companion/` | the voice runtime (Python): mic → ASR → LLM → TTS |
| `lisa-companion/models/sherpa/` | ASR weights (streaming zipformer en) ~450 MB |
| `lisa-companion/models/kokoro/` | TTS weights (`kokoro-v1.0.onnx` 325 MB, `kokoro-v1_0.pth` 327 MB) |
| `lisa-companion/models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-*` | the one asr.py actually loads |
| `lila.py` | the older single-file voice brain: Deepgram STT → Venice LLM → Deepgram TTS |
| `docs/LISA_VOICE_FIX_2026-12-22.md` | the voice fix note (was at the work-tree root) |
| `lisa-companion/MERGE.md` | what was inside the merge and what got trimmed |

## The chain

```
mic  -> sherpa zipformer (local ASR)  -> ollama lisa-uncensored:latest @ nv_ctx 4096
     -> kokoro TTS  ->  desktop/renderer.js  ->  Kim's lips
```

Ollama on `127.0.0.1:11434` (was `0.0.0.0` — closed 2026-12-23). Model `lisa-uncensored:latest`.

## Trimmed on 2026-12-23

| removed | size | why |
|---|---|---|
| `lisa-companion/models/sherpa/model.tar.bz2` | 122 MB | extracted dir present, no code ref |
| `lisa-companion/models/sherpa/zipformer-en-2023-06-26.tar.bz2` | 296 MB | extracted dir present, no code ref |
| `lisa-companion/.venv` | 259 MB | rebuilt by `run.ps1 -Bootstrap` (verified: 228 MB back) |
| `lisa-companion/avatar/node_modules` | 304 MB | rebuilt by `npm ci` in `run.ps1 -Bootstrap` |

**981 MB freed, nothing lost** — the venv came back during bootstrap.

## Still redundant (safe to delete later, hashes verified)

- `kim.vrm` exists **5×** with sha256 `a0733c598c5d8137`: `desktop/models/`, `desktop/avatar-godot/models/`, `lisa-companion/avatar/models/`, `lisa-companion/avatar/models/kim.inspect.glb`, `lisa-companion/avatar-godot/models/`. Keep the `desktop/models/` one canonical.
- `lisa-companion/avatar-godot/` and `lisa-companion/godot_spike/` are two older Godot spikes; `desktop/avatar-godot/` is the newest.

## Known issues (honest)

- `npm ci` reported **2 high severity vulnerabilities** in the desktop dependency tree — not inspected.
- `Launch-LISA.ps1` / `Diagnose-LISA.ps1` roots now use `$PSScriptRoot` (were hardcoded to the old path — fixed after the merge).
- The desktop GUI path was never verified end-to-end on this box (per `desktop/README.md`); the API legs were.
- Ollama env `OLLAMA_HOST=0.0.0.0:11434` — `run.ps1` normalises to `127.0.0.1`; other callers may not.

## Desktop update — 29 December 2026

The pending `desktop/package.json.update.json` was applied to `desktop/package.json`:
`main` is now `main.cjs` (with `preload.cjs` and injected `recap-ui.cjs`), and `npm test`
includes `tests/live-recap.test.cjs` and `tests/ui-settings.test.cjs`.

Verified on the updated entry:

| Check | Result |
|---|---|
| `run.ps1 -Check` | **8/8 OK**, exit 0 (model-folder permission repaired on 28 Dec) |
| `npm test` | **71 passed / 71**, 0 failed |
| `npm run prove` (real Electron process) | **12 passed / 1 failed** — only `google_pending_access`: Gmail API is still disabled in Google Cloud project 844494273713 |
| Updated desktop launched | Electron window **Kim** running and rendering; `brain/ui-settings.json` created; resize handle and Live Recap injection present |

The voice runtime was already running from the 28 Dec launch and was left running.
Full note: [`docs/DESKTOP-UPDATE-2026-12-29.md`](docs/DESKTOP-UPDATE-2026-12-29.md).
