// phase5.test.js — self-improvement loop: keep-if-better, revert-if-worse, path guards.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { runLoop, guardPath, noRegression } = require('../selfimprove');

const GIT = 'C:/Program Files/Git/bin/git.exe';
const g = (repo, args) => execFileSync(GIT, args, { cwd: repo, encoding: 'utf8' }).trim();

let passed = 0, failed = 0;
async function test(n, fn) { try { await fn(); passed++; console.log('PASS  ' + n); } catch (e) { failed++; console.log('FAIL  ' + n + ' -> ' + e.message); } }

function mkRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'si-'));
  g(d, ['init', '-q']);
  g(d, ['config', 'user.email', 't@t.co']);
  g(d, ['config', 'user.name', 't']);
  g(d, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(d, 'value.txt'), 'base\n');
  g(d, ['add', '-A']);
  g(d, ['commit', '-q', '-m', 'init']);
  return d;
}
// score depends on value.txt: 'good' = 1, anything else = 0
const measureFor = () => async (r) => {
  const v = fs.readFileSync(path.join(r, 'value.txt'), 'utf8').trim();
  return { units: { suites: {}, passed: 0, failed: 0 }, evals: { score: v === 'good' ? 1 : 0, total: 1 }, ts: Date.now() };
};

(async () => {
  await test('noRegression: identical results are acceptable', async () => {
    const b = { units: { suites: { a: { passed: 5, failed: 0 } }, passed: 5, failed: 0 }, evals: { score: 5, total: 8 } };
    assert.strictEqual(noRegression(b, JSON.parse(JSON.stringify(b))), true);
  });
  await test('noRegression: a new failure blocks', async () => {
    const b = { units: { suites: { a: { passed: 5, failed: 0 } }, passed: 5, failed: 0 }, evals: { score: 5 } };
    const a = { units: { suites: { a: { passed: 5, failed: 1 } }, passed: 5, failed: 1 }, evals: { score: 5 } };
    assert.strictEqual(noRegression(b, a), false);
  });
  await test('noRegression: dropping pass count blocks', async () => {
    const b = { units: { suites: { a: { passed: 5, failed: 0 } }, passed: 5, failed: 0 }, evals: { score: 5 } };
    const a = { units: { suites: { a: { passed: 4, failed: 0 } }, passed: 4, failed: 0 }, evals: { score: 5 } };
    assert.strictEqual(noRegression(b, a), false);
  });
  await test('noRegression: dropping eval score blocks', async () => {
    const b = { units: { suites: { a: { passed: 5, failed: 0 } }, passed: 5, failed: 0 }, evals: { score: 5 } };
    const a = { units: { suites: { a: { passed: 5, failed: 0 } }, passed: 5, failed: 0 }, evals: { score: 4 } };
    assert.strictEqual(noRegression(b, a), false);
  });

  await test('guardPath rejects outside-.git/brain/secret paths', async () => {
    const repo = '/tmp/repo';
    assert.throws(() => guardPath(repo, '../evil'), /outside repo/);
    assert.throws(() => guardPath(repo, '.git/config'), /protected/);
    assert.throws(() => guardPath(repo, 'desktop/brain/memory.json'), /protected|secret/);
    assert.throws(() => guardPath(repo, '.env'), /secret/);
    assert.ok(guardPath(repo, 'desktop/ok.js').endsWith('ok.js'));
  });

  await test('e2e: a good change is KEPT (committed)', async () => {
    const d = mkRepo();
    const res = await runLoop(d, { description: 'good', edits: [{ path: 'value.txt', content: 'good\n' }] }, { suites: [], measure: measureFor() });
    assert.strictEqual(res.kept, true, 'not kept: ' + JSON.stringify(res.log));
    assert.strictEqual(fs.readFileSync(path.join(d, 'value.txt'), 'utf8').trim(), 'good');
    assert.strictEqual(g(d, ['rev-list', '--count', 'HEAD']), '2', 'expected a new commit');
  });

  await test('e2e: a worse change is REVERTED, tree returns to HEAD', async () => {
    const d = mkRepo();
    // first land 'good'
    await runLoop(d, { description: 'good', edits: [{ path: 'value.txt', content: 'good\n' }] }, { suites: [], measure: measureFor() });
    const beforeHead = g(d, ['rev-parse', 'HEAD']);
    const res = await runLoop(d, { description: 'bad', edits: [{ path: 'value.txt', content: 'bad\n' }] }, { suites: [], measure: measureFor() });
    assert.strictEqual(res.kept, false);
    assert.strictEqual(fs.readFileSync(path.join(d, 'value.txt'), 'utf8').trim(), 'good', 'revert failed');
    assert.strictEqual(g(d, ['rev-parse', 'HEAD']), beforeHead, 'HEAD moved on a rejected change');
  });

  await test('e2e: a dirty tree is refused', async () => {
    const d = mkRepo();
    fs.writeFileSync(path.join(d, 'dirty.txt'), 'x');
    const res = await runLoop(d, { description: 'x', edits: [] }, { suites: [], measure: measureFor() });
    assert.ok(res.error && /not clean/.test(res.error), 'did not refuse dirty tree');
    fs.unlinkSync(path.join(d, 'dirty.txt'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
