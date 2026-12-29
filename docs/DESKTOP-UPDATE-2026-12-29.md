# Desktop update — 29 December 2026

## What changed

The pending `desktop/package.json.update.json` was applied to `desktop/package.json`:

- Electron now boots **`main.cjs`** through **`preload.cjs`** instead of the older
  `main.js` / `preload.js` pair.
- The main process injects `recap-ui.cjs` after load, adding the Live Recap controls,
  avatar resize handle, and draggable/resizable panel handles without rewriting
  `renderer.js`.
- UI state persists in `desktop/brain/ui-settings.json` (Live Recap preference and delay,
  avatar bounds, panel bounds).
- `npm test` now also runs `tests/live-recap.test.cjs` and `tests/ui-settings.test.cjs`.

## Verification

| Check | Result |
|---|---|
| `run.ps1 -Check` | **8/8 OK**, exit 0 |
| `npm test` | **71 passed / 71**, 0 failed |
| `npm run prove` | **12 passed / 1 failed** — proof recorded at `desktop/brain/prove/proof-2026-12-29T07-48-39-193Z.json` |
| Updated desktop | Electron window **Kim** running, responsive, avatar rendered; `brain/ui-settings.json` created with default avatar geometry |

The one proof failure is unchanged and external: `google_pending_access` — the Gmail API
is disabled in Google Cloud project 844494273713. The mocked Gmail/Calendar draft path
and the GitHub failing-check path both pass on the updated entry.

Proof restored `guard.json` (mode, pre-approvals and approvals unchanged). The desktop
was restarted on the updated entry at 01:48 CT on 29 Dec; the already-running voice
runtime from 28 Dec was left running.

This update was committed and pushed to `origin/master` on 29 Dec 2026. The same push
adds the previously untracked voice runtime, launch scripts, and project notes, while
keeping local environments, models, logs, and personal runtime state out of Git.
