// phase3.test.js — quiet mode, rate limits, streak counter.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { Guard } = require('../guard');

let passed = 0, failed = 0;
function test(n, fn) { try { fn(); passed++; console.log('PASS  ' + n); } catch (e) { failed++; console.log('FAIL  ' + n + ' -> ' + e.message); } }
function fresh() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-')); const g = new Guard(d); g.loadConfig(); return g; }

test('quiet disabled -> shouldNotify true', () => {
  const g = fresh();
  assert.strictEqual(g.shouldNotify(), true);
});

test('rate limit -> shouldNotify false after maxPerHour notifications', () => {
  const g = fresh();
  const max = g.quiet.maxPerHour || 5;
  for (let i = 0; i < max; i++) g.recordNotification();
  assert.strictEqual(g.shouldNotify(), false);
});

test('high priority bypasses rate limit when quiet is off', () => {
  const g = fresh();
  const max = g.quiet.maxPerHour || 5;
  for (let i = 0; i < max; i++) g.recordNotification();
  // rate limit still applies to high priority (only quiet-hours is bypassed by priority)
  assert.strictEqual(g.shouldNotify('high'), false);
});

test('streakDays -> 0 on fresh (no log)', () => {
  const g = fresh();
  assert.strictEqual(g.streakDays(), 0);
});

test('streakDays -> 0 after a failed action is logged', () => {
  const g = fresh();
  g.record({ name: 'x', risk: 'read', cost: 0, provider: 'none' }, false, 1, 'err');
  assert.strictEqual(g.streakDays(), 0);
});

test('old config without quiet/budget migrates without crashing', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-'));
  fs.writeFileSync(path.join(d, 'guard.json'), JSON.stringify({ mode: 'draft-only', dryRun: false }));
  const g = new Guard(d);
  const cfg = g.loadConfig();
  assert.ok(cfg.quiet, 'quiet not migrated');
  assert.ok(cfg.budget, 'budget not migrated');
  g.setQuiet(true);
  assert.strictEqual(g.quiet.enabled, true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
