// phase6.test.js — pure animation brain: word timing, gestures, visemes, continuity.
const assert = require('assert');
const A = require('../animate');

let passed = 0, failed = 0;
async function test(n, fn) { try { await fn(); passed++; console.log('PASS  ' + n); } catch (e) { failed++; console.log('FAIL  ' + n + ' -> ' + e.message); } }

const words = (segs) => segs.filter((s) => s.type === 'word');
const peakIn = (gs, w) => gs.some((g) => g.peakT >= w.start - 1e-6 && g.peakT <= w.end + 1e-6);

(async () => {
  await test('syllable count sanity', async () => {
    assert.ok(A.syllableCount('beautiful') >= 3);
    assert.strictEqual(A.syllableCount('cat'), 1);
    assert.ok(A.syllableCount('rhythm') >= 1);
  });

  await test('word timeline spans [0,duration] with no gaps', async () => {
    const segs = A.buildSegments('Hello there, my friend.', 4);
    assert.ok(segs.length > 0);
    assert.ok(Math.abs(segs[0].start) < 1e-6, 'does not start at 0');
    assert.ok(Math.abs(segs[segs.length - 1].end - 4) < 1e-3, 'does not end at duration');
    for (let i = 1; i < segs.length; i++) assert.ok(Math.abs(segs[i].start - segs[i - 1].end) < 1e-6, 'gap at ' + i);
  });

  await test('question yields a head-tilt gesture', async () => {
    const { gestures } = A.analyze('How are you doing today?', 3);
    assert.ok(gestures.some((g) => g.type === 'headTilt'), 'no head tilt for a question');
  });

  await test('emphasis word gets a beat peaking on the word', async () => {
    const { segments, gestures } = A.analyze('This is REALLY important.', 3);
    const w = words(segments).find((x) => x.text === 'REALLY');
    assert.ok(w, 'REALLY not tokenized');
    assert.ok(gestures.some((g) => g.type === 'beat' && g.peakT >= w.start - 1e-6 && g.peakT <= w.end + 1e-6), 'no beat on emphasised word');
  });

  await test('three-item list yields counting gestures with alternating leads', async () => {
    const { gestures } = A.analyze('I need milk, eggs, and bread.', 3);
    const counts = gestures.filter((g) => g.type === 'count');
    assert.ok(counts.length >= 2, 'expected >=2 counting gestures, got ' + counts.length);
    assert.ok(counts.some((g) => g.lead === 'L') && counts.some((g) => g.lead === 'R'), 'leads did not alternate');
  });

  await test('sentence pause is stillness (no gesture peaks inside it)', async () => {
    const { segments, gestures } = A.analyze('Yes. I completely agree with that.', 6);
    const pauses = segments.filter((s) => s.type === 'pause');
    assert.ok(pauses.length > 0, 'no pause produced');
    for (const p of pauses) {
      const inside = gestures.some((g) => g.peakT > p.start + 1e-6 && g.peakT < p.end - 1e-6);
      assert.ok(!inside, 'gesture peaked during a pause');
    }
  });

  await test('prepare < peak < recover and envelope is 0 at edges, ~1 at peak', async () => {
    const { gestures } = A.analyze('That is exactly the point!', 3);
    assert.ok(gestures.length > 0);
    for (const g of gestures) {
      assert.ok(g.prepareT < g.peakT && g.peakT < g.recoverT, 'bad order');
      assert.strictEqual(A.gestureValue(g, g.prepareT - 0.01), 0);
      assert.strictEqual(A.gestureValue(g, g.recoverT + 0.01), 0);
      assert.ok(A.gestureValue(g, g.peakT) > 0.95, 'peak not ~1');
    }
  });

  await test('gesture envelope is continuous (no snapping)', async () => {
    const { gestures } = A.analyze('This is really important, and it matters a lot!', 5);
    const g = gestures[0];
    assert.ok(g, 'no gesture');
    let prev = A.gestureValue(g, g.prepareT - 0.1);
    let maxStep = 0;
    for (let t = g.prepareT - 0.1; t <= g.recoverT + 0.1; t += 0.016) {
      const v = A.gestureValue(g, t);
      maxStep = Math.max(maxStep, Math.abs(v - prev));
      prev = v;
    }
    assert.ok(maxStep < 0.2, 'gesture envelope jumps: ' + maxStep.toFixed(3));
  });

  await test('gesture peaks are spaced (no machine-gun gestures)', async () => {
    const { gestures } = A.analyze('One, two, three, four, five, six, seven.', 4);
    for (let i = 1; i < gestures.length; i++) {
      assert.ok(gestures[i].peakT - gestures[i - 1].peakT >= 0.27, 'peaks too close at ' + i);
    }
  });

  await test('repeated phrasing varies the lead hand (not copy-paste)', async () => {
    const { gestures } = A.analyze('This is key. This is key. This is key. This is key.', 6);
    const leads = gestures.filter((g) => g.type === 'beat' || g.type === 'count').map((g) => g.lead);
    assert.ok(leads.length >= 2);
    assert.ok(new Set(leads).size >= 2, 'all gestures used the same lead hand');
  });

  await test('viseme timeline covers the duration contiguously', async () => {
    const { visemes } = A.analyze('Hello there friend.', 3);
    assert.ok(visemes.length > 0);
    assert.ok(Math.abs(visemes[0].t0) < 1e-6);
    assert.ok(Math.abs(visemes[visemes.length - 1].t1 - 3) < 1e-3);
    for (let i = 1; i < visemes.length; i++) assert.ok(Math.abs(visemes[i].t0 - visemes[i - 1].t1) < 1e-6, 'viseme gap');
  });

  await test('mouth is closed during pauses, open on vowels', async () => {
    const { segments, visemes } = A.analyze('Okay. Good.', 4);
    const pause = segments.find((s) => s.type === 'pause');
    assert.ok(pause, 'no pause');
    const mid = (pause.start + pause.end) / 2;
    assert.strictEqual(A.mouthAt(visemes, mid).open, 0, 'mouth not closed in pause');
    const v = A.mouthAt(visemes, 0.05);
    assert.ok(v.open > 0, 'mouth not open at start');
  });

  await test('vowel -> viseme mapping', async () => {
    const { visemes } = A.analyze('ah ee oh oo', 3);
    const set = new Set(visemes.map((v) => v.viseme));
    assert.ok(set.has('aa') && set.has('ee') && set.has('oh') && set.has('ou'), 'missing vowel shapes: ' + [...set].join(','));
  });

  await test('empty / zero-duration input is safe', async () => {
    assert.deepStrictEqual(A.analyze('', 3).gestures, []);
    assert.deepStrictEqual(A.analyze('hello', 0).segments, []);
  });

  await test('scenario: quiet reply produces no big gesture', async () => {
    const { gestures } = A.analyze('It is what it is.', 2.5);
    assert.ok(!gestures.some((g) => g.intensity > 0.6), 'quiet reply had a big gesture');
  });

  await test('scenario: long sentence pause leaves >0.3s of stillness', async () => {
    const { segments } = A.analyze('Yes. Then nothing at all.', 6);
    const p = segments.find((s) => s.type === 'pause');
    assert.ok(p && p.end - p.start > 0.3, 'pause too short: ' + (p ? (p.end - p.start).toFixed(2) : 'none'));
  });

  await test('scenario: interruption mid-gesture settles smoothly (monotonic, ~0.35s)', async () => {
    const { gestures } = A.analyze('This is really important!', 3);
    const g = gestures.find((x) => x.type === 'beat');
    assert.ok(g, 'no beat to interrupt');
    let fade = 1, t = g.peakT, prev = A.gestureValue(g, t) * g.intensity * fade, maxJump = 0, steps = 0;
    const dt = 1 / 60;
    while (fade > 0.001 && steps < 90) {
      fade = Math.max(0, fade - dt / 0.35);
      t += dt;
      const v = A.gestureValue(g, t) * g.intensity * fade;
      maxJump = Math.max(maxJump, Math.abs(v - prev));
      prev = v; steps += 1;
    }
    assert.ok(maxJump < 0.15, 'settle jumped: ' + maxJump.toFixed(3));
    assert.ok(steps <= 30, 'settle too slow: ' + steps + ' frames');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
