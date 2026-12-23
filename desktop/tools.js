// tools.js — Kim's tool registry. Pure Node (no Electron) so it's testable standalone.
// Each tool: { desc, args (hint), run(args) -> serializable result }.
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { Memory } = require('./memory');
const { TaskQueue } = require('./tasks');
const cli = require('./cli');

function buildTools(env, ctx = {}) {
  const BRAIN_DIR = env.LILA_BRAIN_DIR || path.join(__dirname, 'brain');
  const mem = new Memory(BRAIN_DIR);
  const tasks = new TaskQueue(BRAIN_DIR);
  const readJSON = (f, d) => {
    try { return JSON.parse(fs.readFileSync(path.join(BRAIN_DIR, f), 'utf8')); }
    catch { return d; }
  };
  const writeJSON = (f, o) => {
    fs.mkdirSync(BRAIN_DIR, { recursive: true });
    fs.writeFileSync(path.join(BRAIN_DIR, f), JSON.stringify(o, null, 2));
  };

  const T = {};

  // ---------------------------------------------------------------- clock
  T.get_time = {
    desc: 'current date and time',
    args: {},
    run: async () => ({ time: new Date().toString() }),
  };

  // -------------------------------------------------------------- weather
  T.get_weather = {
    desc: 'current weather for a city',
    args: { city: 'string' },
    run: async ({ city }) => {
      const geo = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`)).json();
      if (!geo.results || !geo.results.length) return { error: `no place found for "${city}"` };
      const { latitude, longitude, name, country } = geo.results[0];
      const w = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current_weather=true&temperature_unit=fahrenheit`)).json();
      const c = w.current_weather || {};
      return { place: `${name}, ${country}`, temperature_f: c.temperature, wind_kph: c.windspeed, weathercode: c.weathercode };
    },
  };

  // --------------------------------------------------------------- search
  T.web_search = {
    desc: 'search the web',
    args: { query: 'string' },
    run: async ({ query }) => {
      const key = env.TAVILY_API_KEY;
      if (!key) return { error: 'no Tavily API key configured' };
      const d = await (await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: key, query, max_results: 5 }),
      })).json();
      return { results: (d.results || []).map(r => ({ title: r.title, url: r.url, snippet: (r.content || '').slice(0, 300) })) };
    },
  };

  // --------------------------------------------------------------- memory
  T.remember = {
    desc: 'save a fact, preference, or detail to long-term memory',
    args: { text: 'string' },
    run: async ({ text }) => mem.remember(text),
  };
  T.recall = {
    desc: 'read back your memories (optional keyword filter); returns facts + what you know about him',
    args: { query: 'optional string' },
    run: async ({ query } = {}) => {
      const s = mem.load();
      return {
        memories: await mem.recall(query),
        about_user: { name: s.user.name, notes: s.user.notes.map(e => e.text), likes: s.user.likes.map(e => e.text), dislikes: s.user.dislikes.map(e => e.text), corrections: s.user.corrections.map(e => e.text) },
        lessons: s.lessons.map(e => e.text),
        self: s.self.notes.map(e => e.text),
      };
    },
  };
  T.forget = {
    desc: 'forget memories matching keywords',
    args: { text: 'string' },
    run: async ({ text }) => ({ removed: mem.forget(text) }),
  };
  T.consolidate = {
    desc: 'process and organize your memories: reflect on recent conversation, extract durable facts, forget stale stuff. This is how you evolve.',
    args: {},
    run: async () => {
      if (!ctx.consolidate) return { error: 'consolidation unavailable' };
      try {
        const r = await ctx.consolidate();
        if (r && r.error) return { error: r.error };
        return { status: 'consolidated', summary: mem.summary() };
      } catch (e) {
        return { error: e.message };
      }
    },
  };

  // ---- editable memory ----
  T.edit_memory = {
    desc: 'edit a memory by id (records the previous text as edit history)',
    args: { id: 'string', text: 'new text' },
    run: async ({ id, text }) => mem.edit(id, text),
  };
  T.pin_memory = {
    desc: 'pin a memory by id so it always surfaces',
    args: { id: 'string' },
    run: async ({ id }) => mem.pin(id),
  };
  T.export_memory = {
    desc: 'export the full memory store as JSON',
    args: {},
    run: async () => mem.export(),
  };
  T.review_memory = {
    desc: 'list all memories with id/category/confidence/sensitivity/pinned (for the "what I learned" review)',
    args: {},
    run: async () => {
      const m = mem.load();
      return {
        memories: m.memories.map(e => ({ id: e.id, text: e.text, category: e.category, confidence: e.confidence, sensitivity: e.sensitivity, pinned: e.pinned, ts: e.ts })),
        pending_consent: mem.pendingList(),
      };
    },
  };

  // ---- shared task queue ----
  T.add_task = {
    desc: 'add a task to the shared queue (purpose, risk, allowedTools, stopCondition)',
    args: { purpose: 'string', risk: 'read|draft|side-effect|dangerous', allowedTools: 'optional array', stopCondition: 'optional string' },
    run: async (a) => tasks.add(a),
  };
  T.list_tasks = {
    desc: 'list all tasks and their status',
    args: {},
    run: async () => tasks.list(),
  };
  T.complete_task = {
    desc: 'mark a task done by id',
    args: { id: 'string' },
    run: async ({ id }) => tasks.complete(id),
  };

  // ----------------------------------------------------------------- goals
  T.set_goal = {
    desc: 'add a goal to the list',
    args: { text: 'string' },
    run: async ({ text }) => {
      const g = readJSON('goals.json', []);
      g.push({ id: g.length, text, status: 'open', ts: Date.now() });
      writeJSON('goals.json', g);
      return { goal_id: g.length - 1, text };
    },
  };
  T.list_goals = {
    desc: 'list all goals and their status',
    args: {},
    run: async () => ({ goals: readJSON('goals.json', []) }),
  };
  T.complete_goal = {
    desc: 'mark a goal done by its index',
    args: { index: 'number' },
    run: async ({ index }) => {
      const g = readJSON('goals.json', []);
      if (!g[index]) return { error: `no goal at index ${index}` };
      g[index].status = 'done';
      writeJSON('goals.json', g);
      return { done: g[index].text };
    },
  };

  // -------------------------------------------------------------------- os
  T.open_app = {
    desc: 'open an app or file on this computer by name or path',
    args: { target: 'string (e.g. "notepad", "C:/path/to/file.pdf", "chrome")' },
    run: ({ target }) => new Promise((resolve) => {
      exec(`cmd /c start "" "${target}"`, (err, _o, stderr) => {
        resolve(err ? { error: stderr || err.message } : { opened: target });
      });
    }),
  };
  T.shell_read = {
    desc: 'run a read-only inspection command from a safe allowlist (uname, df, ls, cat, grep, git status, curl -s, npm list, ...); never writes, no approval needed',
    args: { command: 'string' },
    run: ({ command }) => {
      const cmd = String(command || '').trim();
      if (!cmd) return { error: 'no command given' };
      const first = cmd.split(/\s+/)[0].toLowerCase();
      const READONLY = ['uname','df','du','ls','dir','pwd','whoami','which','where','cat','type','head','tail','wc','grep','find','sort','uniq','echo','date','time','hostname','id','uptime','ps','tasklist','env','systeminfo'];
      const okPlain = READONLY.indexOf(first) !== -1;
      const okGit = /^git (status|log|diff|show|branch|remote|--version)/i.test(cmd);
      const okNpm = /^(npm|npx) (list|ls|outdated|--version|view)/i.test(cmd);
      const okCurl = /^curl -[sSIL]+ /i.test(cmd) && !/-[oO]/.test(cmd);
      if (!okPlain && !okGit && !okNpm && !okCurl) return { error: 'not in the read-only allowlist â€” use run_command (needs approval) for that', command: cmd };
      if (/[<>|;&]/.test(cmd)) return { error: 'read-only commands may not use redirection, pipes, or chaining', command: cmd };
      return new Promise((resolve) => {
        exec(cmd, { timeout: 20000, maxBuffer: 256 * 1024, windowsHide: true, cwd: ctx.workspace || undefined }, (err, stdout, stderr) => {
          resolve({ code: err ? err.code : 0, stdout: (stdout || '').slice(0, 6000), stderr: (stderr || '').slice(0, 2000) });
        });
      });
    },
  };

  T.run_command = {
    desc: 'run a shell command and return its output (powerful — use for real tasks)',
    args: { command: 'string' },
    run: ({ command }) => {
      if (env.LILA_SHELL !== '1') return { error: 'shell access is disabled (set LILA_SHELL=1 to enable)' };
      const ws = ctx.workspace;
      if (ws) {
        fs.mkdirSync(ws, { recursive: true });
        // naive escape guard: refuse commands referencing absolute paths outside the workspace
        const abs = String(command).match(/[A-Za-z]:[\\/]|(?:[\\/])(?:Users|Windows|Program Files|ProgramData|hermes-work)(?:[\\/])/g);
        if (abs) return { error: 'command references a path outside the scoped workspace — blocked' };
      }
      return new Promise((resolve) => {
        exec(command, { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true, cwd: ws || undefined }, (err, stdout, stderr) => {
          resolve({ code: err ? err.code : 0, stdout: (stdout || '').slice(0, 4000), stderr: (stderr || '').slice(0, 2000) });
        });
      });
    },
  };

  // -------------------------------------------------------------- messaging
  T.send_sms = {
    desc: 'send an SMS text message via Twilio',
    args: { to: 'phone number (E.164)', text: 'message' },
    run: async ({ to, text }) => {
      const { TWILIO_SID: sid, TWILIO_TOKEN: tok, TWILIO_FROM: from } = env;
      if (!sid || !tok || !from) return { error: 'Twilio not configured (TWILIO_SID/TOKEN/FROM)' };
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: to, From: from, Body: text }),
      });
      const d = await res.json();
      return res.ok ? { sent: true, sid: d.sid } : { error: d.message };
    },
  };
  T.send_telegram = {
    desc: 'send a Telegram message to the user',
    args: { text: 'string' },
    run: async ({ text }) => {
      const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = env;
      if (!token || !chat) return { error: 'Telegram not configured (TELEGRAM_BOT_TOKEN/CHAT_ID)' };
      const d = await (await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text }),
      })).json();
      return d.ok ? { sent: true } : { error: d.description };
    },
  };

  // ----------------------------------------------------------------- image
  T.make_image = {
    desc: 'generate an image from a text prompt',
    args: { prompt: 'string' },
    run: async ({ prompt }) => {
      const key = env.FAL_KEY;
      if (!key) return { error: 'FAL not configured (FAL_KEY)' };
      const res = await fetch('https://fal.run/fal-ai/flux/schnell', {
        method: 'POST',
        headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, image_size: 'landscape_4_3', num_images: 1 }),
      });
      const d = await res.json();
      return res.ok ? { image_url: d.images && d.images[0] && d.images[0].url } : { error: JSON.stringify(d).slice(0, 300) };
    },
  };

  // -------------------------------------------------------- dispatch (agents)
  T.dispatch = {
    desc: 'POST JSON to an agent, webhook, or workflow to offload a job',
    args: { url: 'string', payload: 'object' },
    run: async ({ url, payload }) => {
      if (!url) return { error: 'no url given' };
      const token = env.DISPATCH_TOKEN || env.OPENCLAW_GATEWAY_TOKEN;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(payload || {}),
      });
      const text = await res.text();
      return { status: res.status, reply: text.slice(0, 1000) };
    },
  };

  // ---------------------------------------------------- external agent CLIs
  // Bounded wrappers: fixed allowlist, read-only plan mode, timeout, output cap,
  // scrubbed env (no vault secrets reach the child). Gated by the control plane.
  const askCli = (key, label) => ({
    desc: `ask ${label} (headless, read-only plan mode) for reasoning, code, or a second opinion; returns its text answer`,
    args: { prompt: 'string' },
    run: async ({ prompt }) => {
      const r = await cli.run(key, prompt, { timeoutMs: 180000, maxBytes: 65536 });
      if (r.error) return { error: `${label}: ${r.error}` };
      if (r.timedOut) return { error: `${label}: timed out after ${Math.round((r.durationMs || 0) / 1000)}s` };
      if (!r.ok) return { error: `${label} exited ${r.exitCode}`, stderr: (r.stderr || '').slice(0, 800), stdout: (r.stdout || '').slice(0, 800) };
      return { answer: r.stdout, truncated: r.truncated, duration_ms: r.durationMs };
    },
  });
  T.ask_gemini = askCli('gemini', 'Gemini CLI');
  T.ask_grok = askCli('grok', 'Grok CLI');
  T.ask_hermes = askCli('hermes', 'Hermes CLI');

  return T;
}

module.exports = { buildTools };
