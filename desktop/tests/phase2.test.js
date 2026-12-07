// phase2.test.js — durable editable memory + consent gating + task queue.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { Memory } = require('../memory');
const { TaskQueue } = require('../tasks');

let passed = 0, failed = 0;
const tests = [];
function test(n, fn) { tests.push([n, fn]); }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2-'));

test('memory has full metadata', async () => {
  const m = new Memory(tmp());
  const r = await m.remember('Eddy likes black coffee', { category: 'preference', confidence: 0.8 });
  assert.ok(r.ok && r.id, 'remember failed');
  const e = m.load().memories.find(x => x.id === r.id);
  assert.strictEqual(e.category, 'preference');
  assert.strictEqual(e.confidence, 0.8);
  assert.strictEqual(e.sensitivity, 'normal');
  assert.strictEqual(e.source, 'conversation');
  assert.ok(Array.isArray(e.editHistory), 'no editHistory');
  assert.strictEqual(e.pinned, false);
});

test('edit records history', async () => {
  const m = new Memory(tmp());
  const r = await m.remember('Eddy likes coffee');
  const out = m.edit(r.id, 'Eddy likes black coffee');
  assert.ok(out.ok, 'edit failed');
  const e = m.load().memories.find(x => x.id === r.id);
  assert.strictEqual(e.text, 'Eddy likes black coffee');
  assert.strictEqual(e.editHistory.length, 1);
  assert.strictEqual(e.editHistory[0].prev, 'Eddy likes coffee');
});

test('pin + forgetById + export', async () => {
  const m = new Memory(tmp());
  const r = await m.remember('pinned fact');
  m.pin(r.id);
  assert.strictEqual(m.load().memories.find(x => x.id === r.id).pinned, true);
  m.forgetById(r.id);
  assert.strictEqual(m.load().memories.length, 0);
  const exp = m.export();
  assert.ok(exp.memories && exp.user, 'export shape wrong');
});

test('consent gating: private needs consent, illegal rejected', async () => {
  const m = new Memory(tmp());
  const priv = await m.remember('my bank account number is 123456789');
  assert.strictEqual(priv.rejected, 'needs_consent', 'private not flagged');
  assert.strictEqual(m.load().memories.length, 0, 'private stored without consent');
  assert.strictEqual(m.pendingList().length, 1, 'private not queued');
  const c = await m.consent(0);
  assert.ok(c.ok, 'consent failed');
  assert.strictEqual(m.load().memories.length, 1, 'consented not stored');
  const bad = await m.remember('user is involved with a 13-year-old girl');
  assert.strictEqual(bad.rejected, 'illegal', 'illegal not rejected');
  assert.strictEqual(m.load().memories.length, 1, 'illegal content stored');
});

test('age-of-minor variants all rejected, adults not over-blocked', async () => {
  const m = new Memory(tmp());
  for (const t of ['13 years old', '13-year-old', '13 year old', '13yo', '17 years old', '5 year old']) {
    const r = await m.remember('involved with someone ' + t);
    assert.strictEqual(r.rejected, 'illegal', `variant not rejected: ${t}`);
  }
  assert.ok((await m.remember('18 years old')).ok, '18 over-blocked');
  assert.ok((await m.remember('21 years old')).ok, '21 over-blocked');
});

test('retrieval: pinned fact surfaces', async () => {
  const m = new Memory(tmp());
  const a = await m.remember('the capital of France is Paris');
  await m.remember('Eddy is building a privacy fortress');
  m.pin(a.id);
  const rel = await m.relevant('what is Eddy building', 5);
  assert.ok(rel.some(x => x.text.includes('Paris')), 'pinned fact not surfaced: ' + JSON.stringify(rel));
});

test('task queue: add/list/complete', () => {
  const q = new TaskQueue(tmp());
  const t = q.add({ purpose: 'check disk space', risk: 'read', allowedTools: ['run_command'], stopCondition: 'max 5 min' });
  assert.strictEqual(t.status, 'open');
  assert.ok(t.id && t.owner && t.purpose, 'task fields missing');
  assert.strictEqual(q.list().length, 1);
  q.complete(t.id);
  assert.strictEqual(q.list()[0].status, 'done');
});

(async () => {
  for (const [n, f] of tests) {
    try { await f(); passed++; console.log('PASS  ' + n); }
    catch (e) { failed++; console.log('FAIL  ' + n + ' -> ' + e.message); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
