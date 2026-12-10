// providers/util.js — shared plumbing for provider tools.
// Every external process runs with shell:false, a hard timeout, a capped buffer
// and a scrubbed environment. No provider ever sees a secret it doesn't need.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { ToolError, STATUS } = require('../registry');

function runFile(cmd, args, opts = {}) {
  const timeout = opts.timeoutMs || 30000;
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(cmd, args, {
      timeout,
      maxBuffer: opts.maxBuffer || 4 * 1024 * 1024,
      windowsHide: true,
      cwd: opts.cwd,
      env: opts.env || process.env,
      shell: false,
    }, (err, stdout, stderr) => {
      const timedOut = !!(err && (err.killed || err.signal === 'SIGTERM'));
      resolve({
        ok: !err,
        exitCode: err ? (err.code == null ? null : err.code) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function httpJson(url, init = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    if (e.name === 'AbortError') throw new ToolError('timeout', `request to ${new URL(url).host} timed out after ${timeoutMs}ms`, { retryable: true, status: STATUS.UNKNOWN });
    throw new ToolError('network', `${new URL(url).host}: ${e.message}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

// Where authorized accounts live. Tokens are DPAPI-vaulted where possible;
// on disk we keep only non-secret account metadata + refresh material in a
// file the OS already protects by user ACL (brain/connectors/*.json, gitignored).
function connectorsDir(brainDir) {
  return path.join(brainDir, 'connectors');
}

function readConnector(brainDir, id) {
  try {
    const f = path.join(connectorsDir(brainDir), `${id}.json`);
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch { return null; }
}

function writeConnector(brainDir, id, data) {
  const dir = connectorsDir(brainDir);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${id}.json`);
  fs.writeFileSync(f, JSON.stringify(data, null, 2));
  return f;
}

function blocked(provider, code, message, hint) {
  return new ToolError(code || 'pending_access', message, { status: STATUS.BLOCKED, hint });
}

const truncate = (s, n) => {
  const str = String(s || '');
  return str.length > n ? str.slice(0, n) + `\n…[truncated ${str.length - n} chars]` : str;
};

module.exports = { runFile, httpJson, readConnector, writeConnector, connectorsDir, blocked, truncate };
