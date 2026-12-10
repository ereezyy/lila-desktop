// cdp.js — a minimal Chrome DevTools Protocol client, zero dependencies.
// Node >= 21 ships a global WebSocket client, so we can drive Chrome's remote
// debugging port without any npm packages. Two halves:
//   * HTTP helpers (version/list) — plain fetch against /json/*
//   * Cdp — a WebSocket connection with send(method, params) -> Promise<result>
//           and a tiny event emitter for push notifications (Page.loadEventFired).
//
// Pure Node. No Electron. Used by providers/chrome.js.

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9222;

async function jsonFetch(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`cdp: timed out reaching ${url}`);
    throw new Error(`cdp: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// browser-level /json/version -> { webSocketDebuggerUrl, Browser, ... }
async function version(port = DEFAULT_PORT, host = DEFAULT_HOST) {
  const r = await jsonFetch(`http://${host}:${port}/json/version`);
  if (!r.ok) throw new Error(`no Chrome debugging endpoint on ${host}:${port} (HTTP ${r.status})`);
  return r.body;
}

// page-level /json/list -> [{ id, type, title, url, webSocketDebuggerUrl, ... }]
async function list(port = DEFAULT_PORT, host = DEFAULT_HOST) {
  const r = await jsonFetch(`http://${host}:${port}/json/list`);
  if (!r.ok) throw new Error(`no Chrome debugging endpoint on ${host}:${port} (HTTP ${r.status})`);
  return Array.isArray(r.body) ? r.body : [];
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this._id = 0;
    this._pending = new Map();
    this._listeners = new Map(); // method -> Set<cb>
  }

  async open() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this;
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise((res) => { const t = setInterval(() => { if (this.ws.readyState === WebSocket.OPEN) { clearInterval(t); res(); } }, 20); });
      return this;
    }
    await new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(this.wsUrl); } catch (e) { return reject(e); }
      const onOpen = () => { cleanup(); resolve(); };
      const onError = (e) => { cleanup(); reject(new Error(`cdp websocket failed to open: ${e.message || 'error'}`)); };
      const onMessage = (ev) => this._onMessage(ev);
      const cleanup = () => { ws.removeEventListener('open', onOpen); ws.removeEventListener('error', onError); };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('message', onMessage);
      this.ws = ws;
    });
    return this;
  }

  _onMessage(ev) {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id != null && this._pending.has(m.id)) {
      const { resolve, reject } = this._pending.get(m.id);
      this._pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.code || 'cdp'}: ${m.error.message || 'unknown'}`));
      else resolve(m.result);
      return;
    }
    if (m.method && this._listeners.has(m.method)) {
      for (const cb of this._listeners.get(m.method)) { try { cb(m.params || {}); } catch (_) {} }
    }
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('cdp: not connected — call open() first'));
    }
    return new Promise((resolve, reject) => {
      const id = ++this._id;
      this._pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, cb) {
    if (!this._listeners.has(method)) this._listeners.set(method, new Set());
    this._listeners.get(method).add(cb);
    return () => this._listeners.get(method).delete(cb);
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch (_) {}
    this.ws = null;
  }
}

module.exports = { Cdp, version, list, DEFAULT_HOST, DEFAULT_PORT };
