// ui-settings.test.cjs — persisted sizes/positions, avatar resize math, bounds recovery.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  UiSettings, recoverBounds, resizeAvatarFromDrag, defaultAvatarBounds, clampPanel,
  MIN_AVATAR_H, DEFAULTS,
} = require('../uisettings.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lila-ui-'));

test('Live Recap is off by default and its toggle/delay persist', () => {
  const dir = tmp();
  const s = new UiSettings(dir);
  const first = s.load();
  assert.equal(first.liveRecap.enabled, false);
  assert.equal(first.liveRecap.delayMs, 1500);
  s.setRecap({ enabled: true, delayMs: 2200 });
  const again = new UiSettings(dir).load();
  assert.equal(again.liveRecap.enabled, true);
  assert.equal(again.liveRecap.delayMs, 2200);
  s.setRecap({ delayMs: 99999 });
  assert.equal(new UiSettings(dir).load().liveRecap.delayMs, 10000);
});

test('chat panel size/position and avatar size/position persist independently', () => {
  const dir = tmp();
  const s = new UiSettings(dir);
  s.load();
  s.setPanel({ left: 12, top: 34, width: 512, height: 366 });
  s.setAvatar({ x: 120, y: 240, width: 300, height: 440 });
  const again = new UiSettings(dir);
  again.load();
  assert.deepEqual(again.panel, { left: 12, top: 34, width: 512, height: 366 });
  assert.deepEqual(again.avatar, { x: 120, y: 240, width: 300, height: 440 });
  // changing one never touches the other
  again.setPanel({ left: 0, top: 0, width: 330, height: 250 });
  assert.deepEqual(new UiSettings(dir).load().avatar, { x: 120, y: 240, width: 300, height: 440 });
  again.setAvatar({ x: 500, y: 60, width: 210, height: 310 });
  assert.deepEqual(new UiSettings(dir).load().panel, { left: 0, top: 0, width: 330, height: 250 });
  // reset clears only the avatar geometry
  again.resetAvatar();
  const afterReset = new UiSettings(dir).load();
  assert.equal(afterReset.avatar, null);
  assert.deepEqual(afterReset.panel, { left: 0, top: 0, width: 330, height: 250 });
  assert.equal(afterReset.liveRecap.enabled, DEFAULTS.liveRecap.enabled);
});

test('a corrupt settings file falls back to safe defaults and existing keys survive migration', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'ui-settings.json'), '{not json');
  const s = new UiSettings(dir).load();
  assert.equal(s.liveRecap.enabled, false);
  assert.equal(s.panel, null);
  assert.equal(s.avatar, null);
  fs.writeFileSync(path.join(dir, 'ui-settings.json'), JSON.stringify({ liveRecap: { enabled: true } }));
  const m = new UiSettings(dir).load();
  assert.equal(m.liveRecap.enabled, true);
  assert.equal(m.liveRecap.delayMs, 1500);
});

test('avatar drag preserves proportions and stops at ~80 logical px tall', () => {
  const start = { x: 100, y: 100, width: 420, height: 620 };
  const tiny = resizeAvatarFromDrag(start, 0, -1000);
  assert.equal(tiny.height, MIN_AVATAR_H);
  assert.equal(tiny.height, 80);
  assert.equal(tiny.width, Math.round(80 * (420 / 620)));
  assert.equal(tiny.x, 100);
  assert.equal(tiny.y, 100);
  const aspectBefore = start.width / start.height;
  const aspectTiny = tiny.width / tiny.height;
  assert.ok(Math.abs(aspectBefore - aspectTiny) < 0.03);
  const grown = resizeAvatarFromDrag(start, 0, 180);
  assert.equal(grown.height, 800);
  assert.equal(grown.width, Math.round(800 * aspectBefore));
  const huge = resizeAvatarFromDrag(start, 0, 99999);
  assert.equal(huge.height, 1600);
  // horizontal delta does not distort her: the handle drives height, height drives width
  assert.deepEqual(resizeAvatarFromDrag(start, 400, 0), start);
});

test('saved avatar bounds come back on screen when a monitor is unplugged', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const secondary = { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } };
  const saved = { x: 2500, y: 200, width: 300, height: 440 };
  // still on the secondary display: untouched
  assert.deepEqual(recoverBounds(saved, [primary, secondary]), saved);
  // secondary unplugged: clamped fully onto the primary display
  const fixed = recoverBounds(saved, [primary]);
  assert.ok(fixed.x >= 0 && fixed.x + fixed.width <= 1920);
  assert.ok(fixed.y >= 0 && fixed.y + fixed.height <= 1040);
  assert.equal(fixed.width, 300);
  assert.equal(fixed.height, 440);
  // a tiny avatar parked in a corner is recovered with its tiny size intact
  const tiny = { x: 5000, y: -900, width: 54, height: 80 };
  const tinyFixed = recoverBounds(tiny, [primary]);
  assert.equal(tinyFixed.width, 54);
  assert.equal(tinyFixed.height, 80);
  assert.ok(tinyFixed.x >= 0 && tinyFixed.x + 54 <= 1920 && tinyFixed.y >= 0 && tinyFixed.y + 80 <= 1040);
  // garbage in -> null, no invented position
  assert.equal(recoverBounds(null, [primary]), null);
  assert.equal(recoverBounds({ x: 'a' }, [primary]), null);
});

test('reset target is the default size centred on the primary display', () => {
  const b = defaultAvatarBounds({ x: 0, y: 0, width: 1920, height: 1040 });
  assert.deepEqual(b, { x: 750, y: 210, width: 420, height: 620 });
});

test('chat panel stays inside the window, even when the avatar window is tiny', () => {
  const saved = { left: 40, top: 30, width: 500, height: 400 };
  const normal = clampPanel(saved, { width: 900, height: 700 });
  assert.deepEqual(normal, { left: 40, top: 30, width: 500, height: 400 });
  const shrunk = clampPanel(saved, { width: 420, height: 360 });
  assert.ok(shrunk.width <= 420 && shrunk.height <= 360);
  assert.ok(shrunk.left >= 0 && shrunk.left + shrunk.width <= 420);
  assert.ok(shrunk.top >= 0 && shrunk.top + shrunk.height <= 360);
  const tiny = clampPanel(saved, { width: 54, height: 80 });
  assert.deepEqual(tiny, { left: 0, top: 0, width: 54, height: 80 });
  assert.ok(clampPanel(saved, { width: 300, height: 300 }).width >= 220);
});
