// tests/lipsync.test.js — pure-function checks for the harvested lipsync client.
// Run: node --test tests/lipsync.test.js
const test = require('node:test');
const assert = require('node:assert');
const { phraseDuration, energyEnvelope } = require('../lipsync');

test('phraseDuration converts PCM sample count to seconds', () => {
  assert.strictEqual(phraseDuration(48000, 24000), 2);
  assert.strictEqual(phraseDuration(24000, 24000), 1);
  assert.strictEqual(phraseDuration(0, 24000), 0);
  assert.strictEqual(phraseDuration(100, 0), 0); // bad sample rate -> 0
});

test('energyEnvelope: silence is all zeros', () => {
  const silence = new Int16Array(24000); // 1s of zeros @ 24k
  const env = energyEnvelope(silence, 24);
  assert.strictEqual(env.length, 24);
  assert.ok(env.every((v) => v === 0), `expected all-zero envelope, got ${env}`);
});

test('energyEnvelope: constant tone saturates to 1 everywhere', () => {
  const tone = new Int16Array(24000).fill(16000);
  const env = energyEnvelope(tone, 24);
  assert.strictEqual(env.length, 24);
  assert.ok(env.every((v) => v > 0.99 && v <= 1), `expected ~1 everywhere, got ${env}`);
});

test('energyEnvelope: loud bins exceed quiet bins', () => {
  const n = 24000;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = i < n / 2 ? 2000 : 16000; // quiet then loud
  const env = energyEnvelope(pcm, 24);
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const first = avg(env.slice(0, 4));
  const last = avg(env.slice(-4));
  assert.ok(last > first, `expected later bins louder: first=${first} last=${last}`);
});
