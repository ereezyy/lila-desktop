// providers/computer.js — "computer use": see the screen and drive the mouse
// and keyboard. Pure Node, no Electron, no native npm modules: everything runs
// through scripts/computer.ps1 (Windows API via P/Invoke + System.Windows.Forms).
//
// Screenshots write PNGs to brainDir/shots and return a compact descriptor
// (path + dimensions + bytes) rather than inline base64 — the orchestrator
// truncates long results, and a raw PNG would be useless inline anyway.
// A future vision loop can read the file back out of brainDir/shots.
const fs = require('fs');
const path = require('path');
const { runFile, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const PS_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'computer.ps1');

function makeComputer({ env = process.env, brainDir }) {
  const shotsDir = path.join(brainDir, 'shots');
  try { fs.mkdirSync(shotsDir, { recursive: true }); } catch (_) {}

  // one PowerShell invocation -> parsed JSON result
  async function ps(op, extra = [], timeoutMs = 20000) {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_SCRIPT, '-Op', op, ...extra];
    const r = await runFile('powershell', args, { timeoutMs });
    if (!r.ok) {
      const detail = truncate((r.stderr || r.stdout || ''), 400);
      throw new ToolError('computer_failed', `computer.${op} failed: ${detail || `exit ${r.exitCode}`}`, { status: STATUS.ERROR, detail });
    }
    const text = (r.stdout || '').trim();
    try { return JSON.parse(text); } catch {
      throw new ToolError('computer_failed', `computer.${op} returned non-JSON: ${truncate(text, 200)}`, { status: STATUS.ERROR });
    }
  }

  const opt = (v, flag) => (v == null ? [] : [flag, String(v)]);

  const tools = {
    // ----------------------------------------------------------- observe
    computer_screen_size: {
      name: 'computer_screen_size',
      desc: 'get the virtual screen size in pixels (width, height) — use before clicking so coordinates are in range',
      domain: 'computer', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 15000,
      schema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => ps('screen_size'),
    },

    computer_screenshot: {
      name: 'computer_screenshot',
      desc: 'capture the full screen to a PNG file; returns path + dimensions + bytes (image is on disk, not inline)',
      domain: 'computer', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 20000,
      schema: {
        type: 'object',
        properties: {
          region: { type: 'object', description: 'optional {x,y,w,h} to capture only part of the screen', properties: { x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' } }, additionalProperties: false },
        },
        additionalProperties: false,
      },
      run: async ({ region } = {}) => {
        const file = path.join(shotsDir, `shot-${Date.now()}.png`);
        const extra = ['-Path', file];
        if (region && region.w && region.h) extra.push('-W', String(region.w), '-H', String(region.h));
        const r = await ps('screenshot', extra);
        return { ...r, mime: 'image/png' };
      },
    },

    // ------------------------------------------------------------- input
    computer_move: {
      name: 'computer_move',
      desc: 'move the mouse cursor to (x, y) in screen pixels',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'move the mouse', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: { x: { type: 'integer' }, y: { type: 'integer' } },
        required: ['x', 'y'], additionalProperties: false,
      },
      run: async ({ x, y }) => ps('move', ['-X', String(x), '-Y', String(y)]),
    },

    computer_click: {
      name: 'computer_click',
      desc: 'click the mouse at (x, y); button = left|right|middle, times = 1|2 (double-click)',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'click the mouse', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: {
          x: { type: 'integer' }, y: { type: 'integer' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          times: { type: 'integer' },
        },
        required: ['x', 'y'], additionalProperties: false,
      },
      run: async ({ x, y, button, times }) => ps('click', ['-X', String(x), '-Y', String(y), ...opt(button, '-Button'), ...opt(times, '-Times')]),
    },

    computer_type: {
      name: 'computer_type',
      desc: 'type text as if from the keyboard (plain ASCII text into whatever is focused)',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'type text', timeoutMs: 15000,
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      run: async ({ text }) => ps('type', ['-Text', String(text)]),
    },

    computer_key: {
      name: 'computer_key',
      desc: 'press a key or combo, e.g. "enter", "tab", "escape", "backspace", "ctrl+c", "alt+f4", "ctrl+v"',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'press a key', timeoutMs: 15000,
      schema: { type: 'object', properties: { keys: { type: 'string' } }, required: ['keys'], additionalProperties: false },
      run: async ({ keys }) => {
        const s = keysFor(keys);
        return ps('sendkeys', ['-Keys', s]);
      },
    },

    computer_drag: {
      name: 'computer_drag',
      desc: 'drag the mouse from (x1,y1) to (x2,y2), holding the left button',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'drag the mouse', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: { x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' } },
        required: ['x1', 'y1', 'x2', 'y2'], additionalProperties: false,
      },
      run: async ({ x1, y1, x2, y2 }) => ps('drag', ['-X', String(x1), '-Y', String(y1), '-X2', String(x2), '-Y2', String(y2)]),
    },

    computer_scroll: {
      name: 'computer_scroll',
      desc: 'scroll the mouse wheel at (x, y) by amount (positive = up, negative = down)',
      domain: 'computer', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'scroll', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: { x: { type: 'integer' }, y: { type: 'integer' }, amount: { type: 'integer' } },
        required: ['amount'], additionalProperties: false,
      },
      run: async ({ x, y, amount }) => ps('scroll', [...opt(x, '-X'), ...opt(y, '-Y'), '-Amount', String(amount)]),
    },
  };

  return {
    id: 'computer',
    label: 'Computer (screen, mouse, keyboard)',
    tools,
    status: async () => {
      try {
        const s = await ps('screen_size', [], 8000);
        return { status: 'verified', account: null, note: `screen ${s.width}x${s.height}` };
      } catch (e) {
        return { status: 'error', account: null, note: e.message };
      }
    },
  };
}

// friendly key names -> SendKeys notation (System.Windows.Forms.SendKeys)
const KEYMAP = {
  enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', esc: '{ESC}', escape: '{ESC}',
  backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}', space: ' ', spacebar: ' ',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  home: '{HOME}', end: '{END}', pgup: '{PGUP}', pgdn: '{PGDN}', pageup: '{PGUP}', pagedown: '{PGDN}',
  insert: '{INSERT}', ins: '{INSERT}',
  f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}',
  f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}',
};

function keysFor(name) {
  const s = String(name || '').trim();
  if (!s) throw new ToolError('invalid_args', 'keys: empty', { status: STATUS.ERROR });
  const lc = s.toLowerCase();
  if (KEYMAP[lc]) return KEYMAP[lc];

  // single printable char (a-z, 0-9, punctuation) -> literal
  if (s.length === 1) return s;

  // combos: ctrl+shift+esc, alt+f4, ctrl+a, shift+tab, etc.
  const parts = lc.split('+').map(p => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const mods = [];
    let key = null;
    for (const p of parts) {
      if (['ctrl', 'control', '^'].includes(p)) mods.push('^');
      else if (['alt', '%'].includes(p)) mods.push('%');
      else if (['shift', '+'].includes(p)) mods.push('+');
      else key = p;
    }
    if (key && mods.length) {
      const k = KEYMAP[key] || (key.length === 1 ? key : `{${key.toUpperCase()}}`);
      return mods.join('') + k;
    }
  }

  throw new ToolError('invalid_args', `keys: unknown key/combo "${s}"`, { status: STATUS.ERROR });
}

module.exports = { makeComputer, keysFor };
