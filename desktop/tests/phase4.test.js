// phase4.test.js — bounded CLI runner safety properties.
const assert = require('assert');
const cli = require('../cli');
const node = process.execPath;

let passed = 0, failed = 0;
async function test(n, fn) { try { await fn(); passed++; console.log('PASS  ' + n); } catch (e) { failed++; console.log('FAIL  ' + n + ' -> ' + e.message); } }

(async () => {
  await test('allowlist rejects unknown binary key', async () => {
    const r = await cli.run('rm_rf', 'hi');
    assert.strictEqual(r.error, 'not_allowlisted');
    assert.strictEqual(r.ok, false);
  });

  await test('empty prompt rejected', async () => {
    const r = await cli.run('gemini', '   ');
    assert.strictEqual(r.error, 'empty_prompt');
  });

  await test('timeout kills a long-running process', async () => {
    const r = await cli._runCommand(node, ['-e', 'setTimeout(()=>{}, 30000)'], { timeoutMs: 800 });
    assert.strictEqual(r.timedOut, true);
    assert.strictEqual(r.ok, false);
  });

  await test('output truncated at maxBytes', async () => {
    const r = await cli._runCommand(node, ['-e', "process.stdout.write('x'.repeat(200000))"], { maxBytes: 1000 });
    assert.strictEqual(r.truncated, true);
    assert.ok(r.stdout.length <= 1000, 'stdout exceeded cap: ' + r.stdout.length);
  });

  await test('env scrub drops vault secrets, keeps PATH', async () => {
    process.env.VENICE_API_KEY = 'super-secret-sentinel';
    const r = await cli._runCommand(node, ['-e', "process.stdout.write(JSON.stringify({v:process.env.VENICE_API_KEY||null,p:!!process.env.PATH}))"], {});
    const o = JSON.parse(r.stdout);
    assert.strictEqual(o.v, null, 'secret leaked to child');
    assert.strictEqual(o.p, true, 'PATH missing in child');
  });

  await test('shell metacharacters are inert (no injection)', async () => {
    const r = await cli._runCommand(node, ['-e', "process.stdout.write(process.argv[1]||'')", 'a;echo PWNED'], {});
    assert.strictEqual(r.stdout, 'a;echo PWNED');
  });

  await test('success reports exit code, stdout, duration', async () => {
    const r = await cli._runCommand(node, ['-e', "process.stdout.write('hi')"], {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.stdout, 'hi');
    assert.ok(r.durationMs >= 0);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
