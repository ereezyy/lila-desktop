// cli.js — bounded runner for external agent CLIs (gemini, grok, hermes).
// Safety properties:
//   - fixed binary allowlist (a key, never an arbitrary path from the model)
//   - shell:false + argv array  => prompt/args are inert, no metachar interpretation
//   - scrubbed env             => vault secrets never reach the child
//   - hard timeout             => process tree killed
//   - output cap               => memory can't be flooded
//   - full evidence            => exit code, duration, truncation, timeout flags
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODIST = 'C:/Program Files (x86)/Nodist';
// Nodist's bin/node.exe shim can't resolve its version spec, so gemini runs on the
// real versioned binary directly. Gemini's bundle path lives under nodist/bin/node_modules.
const NODE_REAL = path.join(NODIST, 'v-x64/22.23.5/node.exe');
const GEMINI_JS = path.join(NODIST, 'bin/node_modules/@google/gemini-cli/bundle/gemini.js');
const SPECS = {
  gemini: {
    exe: NODE_REAL,
    argv: (p) => [GEMINI_JS, '-p', p, '--skip-trust', '--approval-mode', 'plan'],
    label: 'Gemini CLI',
  },
  grok: {
    exe: 'C:/Users/User/.grok/bin/grok.exe',
    argv: (p) => ['-p', p, '--permission-mode', 'plan', '--output-format', 'plain', '--no-memory'],
    label: 'Grok CLI',
  },
  hermes: {
    exe: 'D:/.hermes/hermes-agent/.hermes/bin/hermes.exe',
    argv: (p) => ['-z', p, '--safe-mode'],
    label: 'Hermes CLI',
  },
};
const ALLOW = new Set(Object.keys(SPECS));

// Only these env vars may cross into the child — nothing secret-bearing.
const ENV_KEEP = [
  'PATH', 'SystemRoot', 'SYSTEMROOT', 'windir', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ProgramFiles',
  'ProgramFiles(x86)', 'ProgramData', 'COMSPEC', 'PATHEXT', 'GROK_SANDBOX', 'HERMES_HOME', 'NODIST_PREFIX',
  // the wrapped CLIs' own auth (not Kim's vault) so they can authenticate
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA',
  'XAI_API_KEY', 'GROK_API_KEY',
];
function scrubEnv(src) {
  const env = {};
  for (const k of ENV_KEEP) if (src[k] != null) env[k] = src[k];
  return env;
}

// Generic bounded spawn. exe + argv are fixed by the caller; opts only tune limits.
function _runCommand(exe, argv, opts = {}) {
  const maxBytes = opts.maxBytes || 65536;
  const timeoutMs = opts.timeoutMs || 120000;
  const cwd = opts.cwd || path.join(__dirname, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });

  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '', stderr = '', bytes = 0, truncated = false, timedOut = false, settled = false, timer = null;
    let child;

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: extra.exitCode === 0 && !timedOut && !extra.spawnError,
        durationMs: Date.now() - started,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        truncated, timedOut, ...extra,
      });
    };

    try {
      child = spawn(exe, argv, { cwd, env: scrubEnv(process.env), shell: false, windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: 'spawn_failed: ' + (e.message || e), exitCode: null, durationMs: Date.now() - started, stdout: '', stderr: '', truncated: false, timedOut: false });
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      try { execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {}); } catch (_) {}
    }, timeoutMs);

    child.stdout.on('data', (c) => {
      if (truncated) return;
      const room = maxBytes - bytes;
      if (room > 0) stdout += c.slice(0, room).toString();
      bytes += c.length;
      if (bytes > maxBytes) truncated = true;
    });
    child.stderr.on('data', (c) => { if (stderr.length < 8192) stderr += c.toString().slice(0, 8192 - stderr.length); });
    child.on('error', (e) => finish({ exitCode: null, spawnError: true, error: 'spawn_error: ' + (e.message || e) }));
    child.on('close', (code) => finish({ exitCode: code }));
  });
}

// Public entry: keyed by allowlisted CLI. prompt is the only model-controlled input.
function run(key, prompt, opts = {}) {
  const spec = SPECS[key];
  if (!spec) return Promise.resolve({ ok: false, error: 'not_allowlisted', key, exitCode: null, stdout: '', stderr: '', durationMs: 0, truncated: false, timedOut: false });
  const text = String(prompt == null ? '' : prompt);
  if (!text.trim()) return Promise.resolve({ ok: false, error: 'empty_prompt', key, exitCode: null, stdout: '', stderr: '', durationMs: 0, truncated: false, timedOut: false });
  return _runCommand(spec.exe, spec.argv(text), opts).then((r) => ({ ...r, key, label: spec.label }));
}

module.exports = { run, _runCommand, ALLOW, SPECS, scrubEnv };
