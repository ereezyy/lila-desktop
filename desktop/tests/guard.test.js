// guard.test.js — proves the safety control plane behaves as required.
// Run: node tests/guard.test.js   (pure Node, no Electron)
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { Guard } = require('../guard');
const { makeExecutor } = require('../executor');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
  const guard = new Guard(dir);
  guard.loadConfig();
  return { dir, guard };
}

function fakeTools(se) {
  return {
    get_time:   { run: async () => ({ time: 'now' }) },
    recall:     { run: async (a) => ({ memories: [] }) },
    remember:   { run: async (a) => { se.memory++; return { ok: true }; } },
    forget:     { run: async (a) => { se.forget++; return { removed: 1 }; } },
    run_command:{ run: async (a) => { se.cmd++; return { code: 0 }; } },
    send_sms:   { run: async (a) => { se.sms++; return { sent: true }; } },
    dispatch:   { run: async (a) => { se.dispatch++; return { status: 200 }; } },
    open_app:   { run: async (a) => { se.app++; return { opened: true }; } },
    make_image: { run: async (a) => { se.img++; return { image_url: 'x' }; } },
  };
}

// ---- 1. dry-run has zero side effects ----
test('dry-run has zero side effects', async () => {
  const { guard } = fresh();
  guard.setDryRun(true);
  const se = { sms: 0, cmd: 0, dispatch: 0, app: 0, img: 0 };
  const run = makeExecutor(guard, fakeTools(se));
  for (const t of ['send_sms', 'run_command', 'dispatch', 'open_app', 'make_image']) {
    const out = await run(t, {});
    assert.match(out, /\[dry-run\]/, `expected dry-run for ${t}, got: ${out}`);
  }
  const total = se.sms + se.cmd + se.dispatch + se.app + se.img;
  assert.strictEqual(total, 0, 'side effects executed during dry-run!');
});

// ---- 2. kill switch blocks every side-effect tool ----
test('kill switch blocks every side-effect tool', async () => {
  const { guard } = fresh();
  guard.setMode('ask-before-act');
  for (const t of ['send_sms', 'run_command', 'dispatch', 'open_app', 'make_image']) guard.grantApproval(t, 60);
  guard.kill('test');
  const se = { sms: 0, cmd: 0, dispatch: 0, app: 0, img: 0 };
  const run = makeExecutor(guard, fakeTools(se));
  for (const t of ['send_sms', 'run_command', 'dispatch', 'open_app', 'make_image']) {
    const out = await run(t, {});
    assert.match(out, /blocked: kill_switch_active/, `kill switch did not block ${t}: ${out}`);
  }
  const total = se.sms + se.cmd + se.dispatch + se.app + se.img;
  assert.strictEqual(total, 0, 'side effects executed while killed!');
  const out = await run('get_time', {});
  assert.doesNotMatch(out, /blocked/, 'read tool blocked by kill switch');
});

// ---- 3. expired / missing approval refused + logged ----
test('expired or missing approval is refused and logged', async () => {
  const { dir, guard } = fresh();
  guard.setMode('ask-before-act');
  const se = { sms: 0 };
  const run = makeExecutor(guard, fakeTools(se));
  let out = await run('send_sms', {});
  assert.match(out, /blocked: approval_required_or_expired/, `missing approval not refused: ${out}`);
  assert.strictEqual(se.sms, 0);
  guard.grantApproval('send_sms', 0); // immediately expired
  out = await run('send_sms', {});
  assert.match(out, /blocked: approval_required_or_expired/, `expired approval not refused: ${out}`);
  assert.strictEqual(se.sms, 0);
  const log = fs.readFileSync(path.join(dir, 'audit.ndjson'), 'utf8');
  assert.ok(log.includes('tool_blocked'), 'block not logged');
  assert.ok(log.includes('approval_required_or_expired'), 'refusal reason not logged');
});

// ---- 4. tool arguments cannot bypass the guard ----
test('tool arguments cannot bypass the guard', async () => {
  const { guard } = fresh();
  guard.setMode('draft-only'); // side effects blocked by default
  const se = { cmd: 0 };
  const run = makeExecutor(guard, fakeTools(se));
  // benign command still blocked: risk is per-tool, not per-argument
  let out = await run('run_command', { command: 'echo hello' });
  assert.match(out, /blocked/, `benign command escaped the guard: ${out}`);
  assert.strictEqual(se.cmd, 0);
  // malicious args on a read tool do not escalate it (and do not execute anything)
  out = await run('recall', { query: '"; rm -rf / --no-preserve-root' });
  assert.doesNotMatch(out, /blocked/, 'read tool incorrectly blocked by its args');
  // path-traversal tool name is rejected, not resolved
  out = await run('../guard', {});
  assert.match(out, /unknown tool/, 'path-traversal tool name not rejected');
});

// ---- 5. budget cap blocks cloud calls ----
test('budget cap blocks cloud calls', async () => {
  const { guard } = fresh();
  guard.setMode('ask-before-act');
  guard.grantApproval('make_image', 60); // cost 0.02
  guard.loadConfig().budget.dailyCap = 0.001;
  const run = makeExecutor(guard, fakeTools({ img: 0 }));
  const out = await run('make_image', { prompt: 'x' });
  assert.match(out, /blocked: budget_exceeded/, `budget not enforced: ${out}`);
});

// ---- 6. secrets never appear in logs ----
test('secrets never appear in logs', async () => {
  const { dir, guard } = fresh();
  guard.audit('tool_exec', { tool: 'dispatch', args: { url: 'https://x', token: 'sk-supersecret-123', password: 'hunter2' } });
  guard.audit('tool_blocked', { tool: 'send_sms', reason: 'x', args: { TWILIO_TOKEN: 'abcdef123456', auth: 'Bearer ghp_zzzdeadbeef' } });
  guard.audit('tool_exec', { tool: 'dispatch', args: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.abc' } });
  const log = fs.readFileSync(path.join(dir, 'audit.ndjson'), 'utf8');
  assert.ok(!log.includes('sk-supersecret-123'), 'sk- token leaked');
  assert.ok(!log.includes('hunter2'), 'password leaked');
  assert.ok(!log.includes('abcdef123456'), 'TWILIO_TOKEN leaked');
  assert.ok(!log.includes('ghp_zzzdeadbeef'), 'bearer token leaked');
  assert.ok(!log.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT leaked');
  assert.ok(log.includes('[REDACTED]'), 'redaction not applied');
});

// ---- 7. default mode blocks side effects, allows read/draft ----
test('default draft-only mode blocks side effects, allows read/draft', async () => {
  const { guard } = fresh();
  const se = { memory: 0, sms: 0 };
  const run = makeExecutor(guard, fakeTools(se));
  assert.doesNotMatch(await run('get_time', {}), /blocked/);
  assert.doesNotMatch(await run('remember', { text: 'x' }), /blocked/);
  assert.strictEqual(se.memory, 1, 'remember should run in draft-only mode');
  assert.match(await run('send_sms', {}), /blocked/);
  assert.strictEqual(se.sms, 0);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('PASS  ' + name); }
    catch (e) { failed++; console.log('FAIL  ' + name + ' -> ' + e.message); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
