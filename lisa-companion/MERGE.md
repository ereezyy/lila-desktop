# MERGE NOTE — lisa-companion is lila + kim

**Edward, 2026-12-23: "lisa is lila, and kim."** So this is not a kill — it is the same
product line, scattered. This folder is folded into `lila/` as `lila/lisa-companion/`.

## What is in here

| path | size | role |
|---|---|---|
| `models/sherpa/` | 868 MB | ASR weights (streaming zipformer en) + 2 tar.bz2 archives (127 + 310 MB) |
| `models/kokoro/` | 676 MB | TTS: `kokoro-v1.0.onnx` (325 MB), `kokoro-v1_0.pth` (327 MB), voices.bin, voices-v1.0.bin |
| `avatar/` | 338 MB | avatar runtime (JS lip-sync, gestures, animate) — **node_modules 304 MB of that** |
| `.venv/` | 259 MB | Python env, rebuildable from `pyproject.toml` |
| `perf/` | 27 MB | benchmark runs |
| `avatar-godot/` + `godot_spike/` | 16 MB | Godot avatar spike |
| `src/`, `tests/`, `tools/`, `docs/`, `config/` | small | runtime, tests, tooling |

## Removed before the merge (regenerable, nothing lost)

- `.venv/` — rebuild: `py -3.12 -m venv .venv && pip install -e .` (deps in `pyproject.toml`)
- `avatar/node_modules/` — rebuild: `npm ci` in `avatar/` (`package-lock.json` present)

Both are build artifacts pinned by lockfiles. Everything else moved intact.

## kim — 5 identical copies, one file

sha256 prefix `a0733c598c5d8137` on all five:

- `lila/desktop/models/kim.vrm`            ← canonical
- `lila/desktop/avatar-godot/models/kim.glb`
- `lisa-companion/avatar/models/kim.vrm`
- `lisa-companion/avatar/models/kim.inspect.glb`
- `lisa-companion/avatar-godot/models/kim.glb`

16.3 MB each → 81.5 MB for one asset. Left in place (safe), but they are the same bytes.
If you later pick one canonical path, the other four are safe to delete.

## Also scattered, moved in

- `LISA_VOICE_FIX_2026-12-22.md` (work-tree root) → `lila/docs/`

## Where things now live

- product: `lila/desktop/` (Electron app — avatar, voice, chat, tool use)
- older runtime + models + Godot spike: `lila/lisa-companion/`
- voice fix note: `lila/docs/LISA_VOICE_FIX_2026-12-22.md`
