// phase8.test.js — computer use + chrome control.
// Pure-logic tests run everywhere; the live Windows/Chrome paths self-skip when
// the prerequisite isn't present (non-Windows box, no Chrome installed).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Registry } = require('../registry');
const { makeComputer, keysFor } = require('../providers/computer');
const { makeChrome, findChrome } = require('../providers/chrome');
const { Cdp, version, list } = require('../providers/cdp');

const IS_WIN = process.platform === 'win32';

function tmpBrain() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lila-p8-'));
}

// ---- pure logic -----------------------------------------------------------

test('keysFor maps friendly names to SendKeys notation', () => {
  assert.equal(keysFor('enter'), '{ENTER}');
  assert.equal(keysFor('escape'), '{ESC}');
  assert.equal(keysFor('ctrl+c'), '^c');
  assert.equal(keysFor('alt+f4'), '%{F4}');
  assert.equal(keysFor('shift+tab'), '+{TAB}');
  assert.equal(keysFor('a'), 'a');
});

test('findChrome locates the default install or throws with a hint', () => {
  try {
    const p = findChrome();
    assert.ok(fs.existsSync(p));
  } catch (e) {
    assert.equal(e.code, 'chrome_not_found');
  }
});

test('computer and chrome tools pass registry validation', async () => {
  const brain = tmpBrain();
  const registry = new Registry();
  const computer = makeComputer({ env: process.env, brainDir: brain });
  const chrome = makeChrome({ env: process.env, brainDir: brain });
  for (const t of Object.values({ ...computer.tools, ...chrome.tools })) registry.register(t);

  // good args validate
  assert.equal(registry.validate('computer_click', { x: 10, y: 20 }).ok, true);
  assert.equal(registry.validate('computer_key', { keys: 'enter' }).ok, true);
  assert.equal(registry.validate('chrome_navigate', { url: 'https://example.com' }).ok, true);
  assert.equal(registry.validate('chrome_click', { selector: '#x' }).ok, true);

  // bad args are rejected before dispatch
  assert.equal(registry.validate('computer_click', { x: 'nope' }).ok, false);
  assert.equal(registry.validate('chrome_navigate', {}).ok, false);
  // chrome_click has no single required field (selector OR text OR coords), so
  // schema validation passes and run() enforces the OR before touching Chrome:
  await assert.rejects(() => chrome.tools.chrome_click.run({}), (e) => e.code === 'invalid_args');

  // risk: writes are side-effect/dangerous so the guard gates them
  const click = registry.get('computer_click');
  assert.equal(click.mode, 'write');
  assert.ok(click.requiresApproval);
  const evaluate = registry.get('chrome_evaluate');
  assert.equal(evaluate.risk, 'dangerous');
});

// ---- live: computer (Windows) --------------------------------------------

test('computer_screen_size reports a real screen', { skip: !IS_WIN }, async () => {
  const computer = makeComputer({ env: process.env, brainDir: tmpBrain() });
  const s = await computer.tools.computer_screen_size.run({});
  assert.ok(s.width > 0 && s.height > 0, `got ${JSON.stringify(s)}`);
});

test('computer_screenshot writes a PNG to disk', { skip: !IS_WIN }, async () => {
  const brain = tmpBrain();
  const computer = makeComputer({ env: process.env, brainDir: brain });
  const s = await computer.tools.computer_screenshot.run({});
  assert.ok(s.bytes > 1000, `png too small: ${JSON.stringify(s)}`);
  assert.ok(fs.existsSync(s.path), `no file at ${s.path}`);
  assert.equal(s.mime, 'image/png');
});

// ---- live: chrome (Windows + Chrome installed) ---------------------------

const chromeAvailable = (() => { try { findChrome(); return true; } catch { return false; } })();
const chromeLive = IS_WIN && chromeAvailable;

test('chrome: launch -> navigate -> read -> click -> type -> screenshot -> close', { skip: !chromeLive }, async () => {
  const brain = tmpBrain();
  const chrome = makeChrome({ env: process.env, brainDir: brain });
  const html = '<h1>hi</h1><button id="b" onclick="document.title=\'clicked\'">Go</button><input id="i">';
  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  try {
    const launch = await chrome.tools.chrome_launch.run({ headless: true, port: 9444 });
    assert.equal(launch.launched, true);

    await chrome.tools.chrome_navigate.run({ url });
    const text = await chrome.tools.chrome_get_text.run({});
    assert.match(text.text, /hi\s*Go/);

    await chrome.tools.chrome_click.run({ selector: '#b' });
    await new Promise(r => setTimeout(r, 200));
    const title = await chrome.tools.chrome_evaluate.run({ expression: 'document.title' });
    assert.equal(title.value, 'clicked');

    await chrome.tools.chrome_type.run({ selector: '#i', text: 'abc123' });
    const val = await chrome.tools.chrome_evaluate.run({ expression: "document.querySelector('#i').value" });
    assert.equal(val.value, 'abc123');

    const shot = await chrome.tools.chrome_screenshot.run({});
    assert.ok(fs.existsSync(shot.path));
  } finally {
    await chrome.tools.chrome_close.run({}).catch(() => {});
  }
});
