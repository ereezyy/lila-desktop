# Phase 8 — Computer use + Chrome control

Lila can now see the screen and drive it: move the mouse, click, type, press
keys, drag, scroll, capture screenshots — and control a real Chrome browser over
the DevTools Protocol (navigate, read the page, click, fill forms, run JS, wait,
screenshot). Same registry / orchestrator / guard as every other tool. No new npm
dependencies — Node's global `WebSocket` + fetch speak CDP, and input runs through
a small PowerShell helper (Windows API via P/Invoke).

```
providers/computer.js   screen size, screenshot, move, click, type, key, drag, scroll
providers/chrome.js     launch/connect, tabs, navigate, get_text/html, screenshot,
                        click (selector|text|coords), type, key, wait, evaluate, close
providers/cdp.js        minimal DevTools Protocol client (WebSocket + fetch, zero deps)
scripts/computer.ps1    screen capture + mouse/keyboard via user32 + System.Windows.Forms
tests/phase8.test.js    pure-logic + live Windows/Chrome tests (self-skip when absent)
```

## Using it

Speak or type a task and it routes to the right tools — e.g. "open my browser and
go to the repo, then read what's on the page", or "take a screenshot of my screen".
The routing keywords now cover `chrome/browser/tab/navigate/go to/login/sign in`,
and `screen/screenshot/mouse/click/type/press/drag/scroll`.

Chrome is driven two ways:

```bash
# 1. let Lila launch a managed Chrome (fresh profile, headless optional)
#    -> chrome_launch, then navigate/read/click/type as needed

# 2. drive YOUR real logged-in Chrome: close Chrome, then relaunch it with
#    --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
#    and tell Lila to "connect to chrome". Or point chrome_launch's user_data_dir
#    at your real profile folder (Chrome must be closed first — profile lock).
```

## Verification (all receipts from this box)

```
npm test        -> 28/28 pass  (incl. live: screen size, real PNG screenshot,
                                 full chrome launch->navigate->click->type->close)
npm run prove   -> 9/9 pass    board: computer:verified  chrome:pending_access
```

Live chrome round-trip, real clicks/typing (not mocks):

```
launch(9334) -> navigate(data:url) -> get_text "hello\nClick me"
  -> click #b  (BUTTON "Click me" @ 41.5,76.9) -> document.title == "clicked"  [onclick fired]
  -> type #i "typed text 123" -> input.value == "typed text 123"
  -> screenshot (7.4KB png) -> close
```

## Guardrail notes

- Mouse/keyboard and browser writes are `side-effect` risk; `chrome_evaluate`
  (arbitrary page JS) is `dangerous`. Default `draft-only` mode blocks them until
  you approve or switch modes — exactly like send/create/delete.
- Screenshots write PNGs to `brain/shots/` (gitignored) and return a compact
  descriptor, not inline base64 (the orchestrator truncates long results, and a raw
  PNG would be useless inline anyway).

## The one honest limitation

A closed *look-and-click-again* loop over raw screen pixels needs a vision-capable
model; the current chat model (deepseek-v4-1-flash) is text-only. Everything that
works textually is fully live today — most importantly Chrome control via the DOM
(`get_text` → decide → `click`/`type`/`evaluate`), which is the high-value path and
needs no vision. The screenshots + input tools are in place and ready for a vision
model to be dropped in later (`LILA_VISION_MODEL` + image content in `llm.js`).
