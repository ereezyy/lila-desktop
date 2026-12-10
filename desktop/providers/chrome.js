// providers/chrome.js — "chrome control": drive a real Chrome browser over the
// DevTools Protocol. Zero npm deps: Node's global WebSocket + fetch (see cdp.js).
//
// Two entry points:
//   chrome_launch  — spawn Chrome with --remote-debugging-port on a managed
//                    profile (or your real profile if you point it there while
//                    Chrome is closed)
//   chrome_connect — attach to a Chrome already running with remote debugging
//
// Everything else is a page op (navigate, read text/html, click by selector /
// text / coordinates, type, press keys, run JS, screenshot, wait, new tab).
// Connections are cached in the provider closure, so a multi-step job reuses
// the same WebSocket instead of reconnecting every call.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Cdp, version, list, DEFAULT_HOST, DEFAULT_PORT } = require('./cdp');
const { truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
].filter(Boolean);

function findChrome(executablePath) {
  if (executablePath && fs.existsSync(executablePath)) return executablePath;
  if (executablePath) throw new ToolError('chrome_not_found', `no Chrome at ${executablePath}`, { status: STATUS.ERROR, hint: 'set CHROME_PATH or pass executable_path' });
  for (const p of CHROME_PATHS) if (p && fs.existsSync(p)) return p;
  throw new ToolError('chrome_not_found', 'Chrome executable not found', { status: STATUS.ERROR, hint: 'set CHROME_PATH to chrome.exe' });
}

function makeChrome({ env = process.env, brainDir }) {
  const state = {
    port: Number(env.CHROME_DEBUG_PORT) || DEFAULT_PORT,
    host: DEFAULT_HOST,
    browserWs: null,          // browser-level ws URL (for Target.createTarget / Browser.close)
    pages: new Map(),         // targetId -> Cdp
    activeId: null,           // last page target touched
  };
  const profileDir = path.join(brainDir, 'chrome-profile');
  const shotsDir = path.join(brainDir, 'shots');
  try { fs.mkdirSync(shotsDir, { recursive: true }); } catch (_) {}

  const notReady = () => new ToolError('chrome_not_connected', 'no Chrome debugging session — call chrome_launch or chrome_connect first', { status: STATUS.BLOCKED, hint: 'chrome_launch or chrome_connect' });

  // ---- session management ------------------------------------------------
  async function probe(port) {
    try {
      const v = await version(port, state.host);
      const pages = await list(port, state.host);
      return { version: v, pages };
    } catch (e) {
      return null;
    }
  }

  async function launch({ port, headless = false, user_data_dir, executable_path } = {}) {
    const exe = findChrome(executable_path || env.CHROME_PATH);
    const p = port || Number(env.CHROME_DEBUG_PORT) || DEFAULT_PORT;
    const profile = user_data_dir || path.join(profileDir, 'default');
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    const args = [
      `--remote-debugging-port=${p}`,
      `--remote-debugging-address=${state.host}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
    ];
    if (headless) args.push('--headless=new', '--window-size=1400,900', '--disable-gpu');
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    // wait for the debugging endpoint to come up
    const deadline = Date.now() + 15000;
    let info = null;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 250));
      info = await probe(p);
      if (info) break;
    }
    if (!info) throw new ToolError('chrome_launch_timeout', `Chrome started (pid ${child.pid}) but the debugging port ${p} never answered`, { status: STATUS.ERROR });
    state.port = p;
    state.browserWs = info.version.webSocketDebuggerUrl;
    const pages = info.pages.filter(t => t.type === 'page');
    if (pages.length) state.activeId = pages[0].id;
    return {
      launched: true, pid: child.pid, port: p,
      user_data_dir: profile, headless: !!headless,
      tabs: pages.length, active_url: pages[0] && pages[0].url,
    };
  }

  async function connect({ port } = {}) {
    const p = port || state.port;
    const info = await probe(p);
    if (!info) throw new ToolError('chrome_not_reachable', `no Chrome debugging endpoint on ${state.host}:${p}`, { status: STATUS.BLOCKED, hint: 'launch Chrome with --remote-debugging-port, or use chrome_launch' });
    state.port = p;
    state.browserWs = info.version.webSocketDebuggerUrl;
    const pages = info.pages.filter(t => t.type === 'page');
    if (pages.length) state.activeId = pages[0].id;
    return { connected: true, port: p, tabs: pages.length, tabs_list: pages.map(t => ({ id: t.id, title: t.title, url: t.url })) };
  }

  // ---- page session ------------------------------------------------------
  async function pageCdp(targetId) {
    if (!state.port) throw notReady();
    const targets = await list(state.port, state.host);
    const pages = targets.filter(t => t.type === 'page');
    if (!pages.length) throw new ToolError('no_page', 'Chrome has no open tabs', { status: STATUS.ERROR });
    const t = (targetId && pages.find(x => x.id === targetId)) || pages.find(x => x.id === state.activeId) || pages[0];
    state.activeId = t.id;
    let cdp = state.pages.get(t.id);
    if (!cdp) {
      cdp = new Cdp(t.webSocketDebuggerUrl);
      await cdp.open();
      state.pages.set(t.id, cdp);
    }
    return { cdp, target: t };
  }

  async function evalJs(cdp, expression, { awaitPromise = false } = {}) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
      throw new ToolError('chrome_js_error', `evaluate failed: ${truncate(desc || r.exceptionDetails.text || 'exception', 200)}`, { status: STATUS.ERROR });
    }
    return r.result && r.result.value;
  }

  // click helper: prefer a real CDP input click at the element's center
  async function clickAt(cdp, x, y) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  const tools = {
    // ------------------------------------------------------- session
    chrome_launch: {
      name: 'chrome_launch',
      desc: 'launch a Chrome browser with remote debugging enabled (headless optional); returns port + profile',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'launch Chrome', timeoutMs: 30000,
      schema: {
        type: 'object',
        properties: {
          headless: { type: 'boolean' },
          port: { type: 'integer' },
          user_data_dir: { type: 'string', description: 'optional Chrome profile folder (to control your real logged-in profile, point at it while Chrome is closed)' },
          executable_path: { type: 'string' },
        },
        additionalProperties: false,
      },
      run: launch,
    },

    chrome_connect: {
      name: 'chrome_connect',
      desc: 'attach to an already-running Chrome that has remote debugging on a port',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 10000,
      schema: { type: 'object', properties: { port: { type: 'integer' } }, additionalProperties: false },
      run: connect,
    },

    chrome_list_tabs: {
      name: 'chrome_list_tabs',
      desc: 'list open tabs (id, title, url) in the connected Chrome',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 10000,
      schema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        if (!state.port) throw notReady();
        const targets = await list(state.port, state.host);
        const pages = targets.filter(t => t.type === 'page');
        return { tabs: pages.map(t => ({ id: t.id, title: t.title, url: t.url })), count: pages.length };
      },
    },

    chrome_new_tab: {
      name: 'chrome_new_tab',
      desc: 'open a new tab (optionally at a URL) and make it active',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'open a new tab', timeoutMs: 15000,
      schema: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: false },
      run: async ({ url } = {}) => {
        if (!state.browserWs) { const c = await connect({ port: state.port }); /* refreshes browserWs */ }
        if (!state.browserWs) throw notReady();
        const browser = new Cdp(state.browserWs);
        await browser.open();
        const r = await browser.send('Target.createTarget', { url: url || 'about:blank' });
        state.activeId = r.targetId;
        browser.close();
        return { created: true, target_id: r.targetId, url: url || 'about:blank' };
      },
    },

    chrome_close: {
      name: 'chrome_close',
      desc: 'close the connected Chrome browser entirely',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'close Chrome', timeoutMs: 10000,
      schema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        if (!state.browserWs) throw notReady();
        const browser = new Cdp(state.browserWs);
        await browser.open();
        await browser.send('Browser.close').catch(() => {});
        browser.close();
        for (const c of state.pages.values()) c.close();
        state.pages.clear();
        state.activeId = null;
        state.browserWs = null;
        return { closed: true };
      },
    },

    // ------------------------------------------------------- navigation
    chrome_navigate: {
      name: 'chrome_navigate',
      desc: 'navigate the active tab to a URL and wait for it to load',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'navigate a tab', timeoutMs: 25000,
      schema: { type: 'object', properties: { url: { type: 'string' }, target_id: { type: 'string' } }, required: ['url'], additionalProperties: false },
      run: async ({ url, target_id }) => {
        const { cdp } = await pageCdp(target_id);
        const loaded = new Promise((resolve) => { const off = cdp.on('Page.loadEventFired', () => { off(); resolve(); }); setTimeout(resolve, 8000); });
        await cdp.send('Page.navigate', { url });
        await loaded;
        const title = await evalJs(cdp, 'document.title');
        return { navigated: true, url, title };
      },
    },

    // ------------------------------------------------------- reading
    chrome_get_text: {
      name: 'chrome_get_text',
      desc: 'read the visible text of the active tab (body innerText, truncated)',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 15000,
      schema: { type: 'object', properties: { selector: { type: 'string' }, target_id: { type: 'string' } }, additionalProperties: false },
      run: async ({ selector, target_id } = {}) => {
        const { cdp } = await pageCdp(target_id);
        const expr = selector
          ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : null; })()`
          : `(() => (document.body ? document.body.innerText : document.documentElement.innerText))()`;
        const text = await evalJs(cdp, expr);
        const trimmed = truncate(String(text || '').replace(/\n{3,}/g, '\n\n'), 6000);
        return { url: await evalJs(cdp, 'location.href'), selector: selector || null, text: trimmed, truncated: String(text || '').length > 6000 };
      },
    },

    chrome_get_html: {
      name: 'chrome_get_html',
      desc: 'read the active tab HTML (outerHTML, truncated) — use when you need links/attributes not visible as text',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 15000,
      schema: { type: 'object', properties: { selector: { type: 'string' }, target_id: { type: 'string' } }, additionalProperties: false },
      run: async ({ selector, target_id } = {}) => {
        const { cdp } = await pageCdp(target_id);
        const expr = selector
          ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.outerHTML : null; })()`
          : `document.documentElement.outerHTML`;
        const html = await evalJs(cdp, expr);
        return { url: await evalJs(cdp, 'location.href'), html: truncate(String(html || ''), 12000), truncated: String(html || '').length > 12000 };
      },
    },

    chrome_screenshot: {
      name: 'chrome_screenshot',
      desc: 'capture the active tab as a PNG file; returns path + dimensions (image on disk, not inline)',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 20000,
      schema: { type: 'object', properties: { target_id: { type: 'string' } }, additionalProperties: false },
      run: async ({ target_id } = {}) => {
        const { cdp } = await pageCdp(target_id);
        const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const file = path.join(shotsDir, `chrome-${Date.now()}.png`);
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
        return { path: file, bytes: Buffer.byteLength(r.data, 'base64'), mime: 'image/png' };
      },
    },

    // ------------------------------------------------------- interaction
    chrome_click: {
      name: 'chrome_click',
      desc: 'click an element by CSS selector, by visible text, or by viewport (x,y)',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'click in the browser', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector, e.g. "#login-button" or "button.submit"' },
          text: { type: 'string', description: 'click the element whose visible text contains this (case-insensitive)' },
          x: { type: 'integer', description: 'viewport x' },
          y: { type: 'integer', description: 'viewport y' },
          target_id: { type: 'string' },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        const hasSelector = !!args.selector;
        const hasText = !!args.text;
        const hasCoords = args.x != null && args.y != null;
        if (!hasSelector && !hasText && !hasCoords) {
          throw new ToolError('invalid_args', 'chrome_click needs selector, text, or x/y', { status: STATUS.ERROR });
        }
        const { cdp } = await pageCdp(args.target_id);
        const findExpr = args.selector
          ? `document.querySelector(${JSON.stringify(args.selector)})`
          : args.text
            ? `(() => { const t = ${JSON.stringify(args.text)}.toLowerCase(); const els = [...document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],label')]; return els.find(e => (e.innerText || e.value || '').toLowerCase().includes(t)) || [...document.querySelectorAll('*')].find(e => e.children.length === 0 && (e.innerText || '').trim().toLowerCase() === t) || null; })()`
            : null;
        if (findExpr) {
          const info = await evalJs(cdp, `(() => { const el = ${findExpr}; if (!el) return {found:false}; const r = el.getBoundingClientRect(); return {found:true, x: r.left + r.width/2, y: r.top + r.height/2, tag: el.tagName, text: (el.innerText||el.value||'').trim().slice(0,60)}; })()`);
          if (!info || !info.found) throw new ToolError('chrome_click_not_found', `no element matched ${args.selector ? `selector "${args.selector}"` : `text "${args.text}"`}`, { status: STATUS.ERROR });
          if (info.x > 0 && info.y > 0) {
            await clickAt(cdp, Math.round(info.x), Math.round(info.y));
            return { clicked: true, how: args.selector ? 'selector' : 'text', ...info };
          }
          // zero-size (hidden via CSS) -> fall back to a synthetic .click()
          await evalJs(cdp, `(${findExpr}).click()`);
          return { clicked: true, how: args.selector ? 'selector' : 'text', synthetic: true, ...info };
        }
        if (args.x != null && args.y != null) {
          await clickAt(cdp, args.x, args.y);
          return { clicked: true, how: 'coords', x: args.x, y: args.y };
        }
        throw new ToolError('invalid_args', 'chrome_click needs selector, text, or x/y', { status: STATUS.ERROR });
      },
    },

    chrome_type: {
      name: 'chrome_type',
      desc: 'focus an input (optional selector) and type text into it',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'type into the browser', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: { text: { type: 'string' }, selector: { type: 'string' }, target_id: { type: 'string' } },
        required: ['text'], additionalProperties: false,
      },
      run: async ({ text, selector, target_id }) => {
        const { cdp } = await pageCdp(target_id);
        if (selector) {
          const focused = await evalJs(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return true; })()`);
          if (!focused) throw new ToolError('chrome_click_not_found', `no element for selector "${selector}"`, { status: STATUS.ERROR });
        }
        await cdp.send('Input.insertText', { text });
        return { typed: true, length: String(text).length, selector: selector || null };
      },
    },

    chrome_key: {
      name: 'chrome_key',
      desc: 'press a key in the browser, e.g. "Enter", "Tab", "Escape", "ArrowDown"',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'side-effect', effect: 'press a key in the browser', timeoutMs: 10000,
      schema: { type: 'object', properties: { key: { type: 'string' }, target_id: { type: 'string' } }, required: ['key'], additionalProperties: false },
      run: async ({ key, target_id }) => {
        const { cdp } = await pageCdp(target_id);
        const k = normalizeKey(key);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
        return { pressed: key };
      },
    },

    chrome_wait: {
      name: 'chrome_wait',
      desc: 'wait for a selector to appear, or for a number of milliseconds',
      domain: 'chrome', provider: 'local', mode: 'read', risk: 'read', timeoutMs: 20000,
      schema: {
        type: 'object',
        properties: { selector: { type: 'string' }, ms: { type: 'integer' }, target_id: { type: 'string' } },
        additionalProperties: false,
      },
      run: async ({ selector, ms = 500, target_id } = {}) => {
        const { cdp } = await pageCdp(target_id);
        if (selector) {
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            const found = await evalJs(cdp, `!!document.querySelector(${JSON.stringify(selector)})`);
            if (found) return { waited: true, selector, appeared: true };
            await new Promise(r => setTimeout(r, 200));
          }
          return { waited: true, selector, appeared: false };
        }
        await new Promise(r => setTimeout(r, Math.min(ms, 15000)));
        return { waited: true, ms };
      },
    },

    chrome_evaluate: {
      name: 'chrome_evaluate',
      desc: 'run a JavaScript expression in the page and return its value (powerful — can do anything the page can)',
      domain: 'chrome', provider: 'local', mode: 'write', risk: 'dangerous', effect: 'run JavaScript in the page', timeoutMs: 15000,
      schema: {
        type: 'object',
        properties: { expression: { type: 'string' }, target_id: { type: 'string' } },
        required: ['expression'], additionalProperties: false,
      },
      run: async ({ expression, target_id }) => {
        const { cdp } = await pageCdp(target_id);
        const value = await evalJs(cdp, expression);
        return { value, typeof_value: typeof value };
      },
    },
  };

  return {
    id: 'chrome',
    label: 'Chrome browser',
    tools,
    status: async () => {
      const info = await probe(state.port);
      if (info) {
        const pages = info.pages.filter(t => t.type === 'page');
        return { status: 'verified', account: null, note: `port ${state.port}, ${pages.length} tab(s)` };
      }
      return { status: 'pending_access', account: null, note: 'no Chrome running with remote debugging — use chrome_launch' };
    },
  };
}

// key name -> CDP { key, code, vk }
function normalizeKey(name) {
  const s = String(name || '').trim();
  const m = {
    enter: { key: 'Enter', code: 'Enter', vk: 13 },
    tab: { key: 'Tab', code: 'Tab', vk: 9 },
    escape: { key: 'Escape', code: 'Escape', vk: 27 },
    esc: { key: 'Escape', code: 'Escape', vk: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    delete: { key: 'Delete', code: 'Delete', vk: 46 },
    del: { key: 'Delete', code: 'Delete', vk: 46 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    home: { key: 'Home', code: 'Home', vk: 36 },
    end: { key: 'End', code: 'End', vk: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  };
  if (m[s.toLowerCase()]) return m[s.toLowerCase()];
  if (s.length === 1) return { key: s, code: 'Key' + s.toUpperCase(), vk: s.toUpperCase().charCodeAt(0) };
  throw new ToolError('invalid_args', `chrome_key: unsupported key "${s}"`, { status: STATUS.ERROR });
}

module.exports = { makeChrome, findChrome };
