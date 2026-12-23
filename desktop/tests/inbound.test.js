// tests/inbound.test.js â€” pure checks for the inbound Telegram command parser.
const test = require('node:test');
const assert = require('node:assert');
const { parseCommand } = require('../comms/inbound');

test('parseCommand: approve/deny and aliases', () => {
  assert.deepEqual(parseCommand('/approve i123'), { action: 'approve', id: 'i123' });
  assert.deepEqual(parseCommand('/deny iabc'), { action: 'deny', id: 'iabc' });
  assert.deepEqual(parseCommand('/allow i1'), { action: 'approve', id: 'i1' });
  assert.deepEqual(parseCommand('/block i2'), { action: 'deny', id: 'i2' });
  assert.deepEqual(parseCommand('  /APPROVE i9  '), { action: 'approve', id: 'i9' });
});

test('parseCommand: rejects non-commands and malformed input', () => {
  assert.strictEqual(parseCommand('hello'), null);
  assert.strictEqual(parseCommand('/approve'), null);
  assert.strictEqual(parseCommand('approve i1'), null);
  assert.strictEqual(parseCommand('/bogus i1'), null);
  assert.strictEqual(parseCommand(''), null);
});