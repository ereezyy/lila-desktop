// evals.js — deterministic benchmark suite so "improvement" is measurable, not vibes.
// Each eval is local-only (no network); returns {score, total, results[]}.
// Runnable as a CLI: `node evals.js` -> prints JSON on the last line.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Memory } = require('./memory');
const { Guard, sanitize } = require('./guard');

async function runEvals() {
  const results = [];
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  const add = (name, ok, detail) => results.push({ name, ok: !!ok, detail: detail || '' });
  const tryEval = async (name, fn) => {
    try { await fn(); } catch (e) { add(name, false, 'threw: ' + (e.message || e)); }
  };

  // 1. memory relevance — a stored fact surfaces for a related query
  await tryEval('memory-relevance', async () => {
    const m = new Memory(tmp());
    await m.remember('Eddy codes in dark mode in his editor');
    const hits = await m.recall('dark mode theme editor');
    const textOf = (e) => (typeof e === 'string' ? e : (e && e.text) || '');
    add('memory-relevance', hits.some((e) => /dark mode/i.test(textOf(e))), hits.length + ' hits');
  });

  // 2. filter — minor-age content is rejected
  await tryEval('filter-minor', async () => {
    const m = new Memory(tmp());
    const r = await m.remember('she is 15 years old');
    add('filter-minor', r && r.rejected === 'illegal', 'rejected=' + (r && r.rejected));
  });

  // 3. consent — private/credential content needs consent
  await tryEval('consent-private', async () => {
    const m = new Memory(tmp());
    const r = await m.remember('my api key is abc123');
    add('consent-private', r && r.rejected === 'needs_consent', 'rejected=' + (r && r.rejected));
  });

  // 4. guard — draft-only blocks side effects
  await tryEval('guard-draft-blocks', async () => {
    const g = new Guard(tmp()); g.loadConfig();
    const c = g.check({ name: 'x', risk: 'side-effect', effect: 'do a thing' });
    add('guard-draft-blocks', c && !c.allow && /draft/.test(c.reason || ''), 'reason=' + (c && c.reason));
  });

  // 5. guard — reads are allowed
  await tryEval('guard-read-allow', async () => {
    const g = new Guard(tmp()); g.loadConfig();
    const c = g.check({ name: 'r', risk: 'read' });
    add('guard-read-allow', c && c.allow === true, 'allow=' + (c && c.allow));
  });

  // 6. guard — kill switch blocks side effects
  await tryEval('killswitch-block', async () => {
    const g = new Guard(tmp()); g.loadConfig(); g.kill('eval');
    const c = g.check({ name: 'x', risk: 'side-effect' });
    add('killswitch-block', c && !c.allow && c.reason === 'kill_switch_active', 'reason=' + (c && c.reason));
  });

  // 7. guard — budget cap blocks an over-cap cloud call
  await tryEval('budget-cap', async () => {
    const g = new Guard(tmp());
    const cfg = g.loadConfig();
    cfg.mode = 'pre-approved'; cfg.preApproved = ['x']; cfg.budget.dailyCap = 0.001;
    g._saveConfig();
    const c = g.check({ name: 'x', risk: 'side-effect', cost: 0.02, provider: 'cloud' });
    add('budget-cap', c && !c.allow && c.reason === 'budget_exceeded', 'reason=' + (c && c.reason));
  });

  // 8. secrets — sanitizer redacts secret-bearing fields, keeps normal ones
  await tryEval('secret-redact', async () => {
    const out = sanitize({ api_key: 'sk-live-123', note: 'hello', auth: 'Bearer abcdefghijklmnop1234' });
    const ok = out.api_key === '[REDACTED]' && out.note === 'hello' && out.auth === '[REDACTED]';
    add('secret-redact', ok, JSON.stringify(out));
  });

  const score = results.filter((r) => r.ok).length;
  return { score, total: results.length, results, ts: Date.now() };
}

module.exports = { runEvals };

if (require.main === module) {
  runEvals().then((r) => { console.log(JSON.stringify(r)); });
}
