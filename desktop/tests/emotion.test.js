// tests/emotion.test.js â€” pure checks for the emotion classifier.
const test = require('node:test');
const assert = require('node:assert');
const { classify, expressionFor, blend, EXPRESSIONS } = require('../emotion');

test('classify: empty text falls back to neutral', () => {
  assert.strictEqual(classify(''), 'neutral');
  assert.strictEqual(classify('   '), 'neutral');
});

test('classify: tone signals map to the right emotion', () => {
  assert.strictEqual(classify('I love this, thank you!'), 'excited');
  assert.strictEqual(classify('the build failed again'), 'concerned');
  assert.strictEqual(classify('haha that is a good one'), 'playful');
  assert.strictEqual(classify('why did that happen?'), 'thoughtful');
  assert.strictEqual(classify('thanks for the help'), 'happy');
  assert.strictEqual(classify('here is the report'), 'neutral');
});

test('expressionFor returns a full expression set for every key', () => {
  for (const key of Object.keys(EXPRESSIONS)) {
    const expr = EXPRESSIONS[key];
    for (const k of ['happy', 'sad', 'angry', 'surprised', 'relaxed']) {
      assert.strictEqual(typeof expr[k], 'number', key + '.' + k + ' missing');
    }
  }
});

test('blend interpolates between two expressions', () => {
  const mid = blend('neutral', 'happy', 0.5);
  const expected = (EXPRESSIONS.neutral.happy + EXPRESSIONS.happy.happy) / 2;
  assert.ok(Math.abs(mid.happy - expected) < 1e-12);
  assert.ok(mid.happy > EXPRESSIONS.neutral.happy && mid.happy < EXPRESSIONS.happy.happy);
});