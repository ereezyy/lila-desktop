// uisettings.cjs — persisted UI geometry + Live Recap preference, and the pure
// geometry math (clamping, aspect-preserving avatar resize, off-screen recovery).
// No Electron dependency so the math is unit-testable.
'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  liveRecap: { enabled: false, delayMs: 1500 },
  panel: null,   // { left, top, width, height } relative to the avatar window
  avatar: null,  // { x, y, width, height } screen logical pixels
};

const MIN_AVATAR_H = 80;
const MAX_AVATAR_H = 1600;
const MIN_AVATAR_W = 40;
const MIN_PANEL_W = 220;
const MIN_PANEL_H = 160;
const DEFAULT_AVATAR = { width: 420, height: 620 };

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function num(n, fallback) { const v = Number(n); return Number.isFinite(v) ? v : fallback; }

function validRect(b) {
  return b && typeof b === 'object'
    && Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.y))
    && Number.isFinite(Number(b.width)) && Number.isFinite(Number(b.height))
    && Number(b.width) > 0 && Number(b.height) > 0;
}

// Bring a saved avatar window back on screen. If the monitor it lived on is
// gone (or it is mostly off-screen), clamp it onto the primary display.
// displays: Electron screen.getAllDisplays() -> [{ workArea: {x,y,width,height} }]
function recoverBounds(saved, displays, opts = {}) {
  if (!validRect(saved)) return null;
  const minVisible = Math.min(num(opts.minVisible, 48), 200);
  const w = clamp(Math.round(Number(saved.width)), MIN_AVATAR_W, 4000);
  const h = clamp(Math.round(Number(saved.height)), MIN_AVATAR_H, MAX_AVATAR_H);
  let x = Math.round(Number(saved.x));
  let y = Math.round(Number(saved.y));
  const list = (Array.isArray(displays) ? displays : []).filter(d => d && d.workArea);
  if (!list.length) return { x, y, width: w, height: h };

  const needX = Math.min(minVisible, w);
  const needY = Math.min(minVisible, h);
  const visibleOn = (a) => {
    const ox = Math.min(x + w, a.x + a.width) - Math.max(x, a.x);
    const oy = Math.min(y + h, a.y + a.height) - Math.max(y, a.y);
    return ox >= needX && oy >= needY;
  };
  if (list.some(d => visibleOn(d.workArea))) return { x, y, width: w, height: h };

  const a = list[0].workArea;                 // primary display
  const ww = Math.min(w, Math.round(a.width));
  const hh = Math.min(h, Math.round(a.height));
  x = clamp(x, Math.round(a.x), Math.round(a.x + a.width - ww));
  y = clamp(y, Math.round(a.y), Math.round(a.y + a.height - hh));
  return { x, y, width: ww, height: hh };
}

// Avatar drag: top-left anchored, aspect preserved, minimum ~80 logical px tall.
function resizeAvatarFromDrag(start, dx, dy, opts = {}) {
  if (!validRect(start)) return null;
  const minH = num(opts.minHeight, MIN_AVATAR_H);
  const maxH = num(opts.maxHeight, MAX_AVATAR_H);
  const aspect = Number(start.width) / Number(start.height);
  const h = clamp(Math.round(Number(start.height) + num(dy, 0)), minH, maxH);
  const w = Math.max(MIN_AVATAR_W, Math.round(h * aspect));
  return { x: Math.round(Number(start.x)), y: Math.round(Number(start.y)), width: w, height: h };
}

// Reset target: default size centred on the primary display.
function defaultAvatarBounds(primaryWorkArea) {
  const a = (primaryWorkArea && validRect({ x: primaryWorkArea.x || 0, y: primaryWorkArea.y || 0, width: primaryWorkArea.width, height: primaryWorkArea.height }))
    ? primaryWorkArea : { x: 0, y: 0, width: 1920, height: 1080 };
  const width = DEFAULT_AVATAR.width, height = DEFAULT_AVATAR.height;
  return {
    x: Math.round(a.x + Math.max(0, (a.width - width) / 2)),
    y: Math.round(a.y + Math.max(0, (a.height - height) / 2)),
    width, height,
  };
}

// Keep the chat panel inside the (possibly tiny) avatar window.
function clampPanel(panel, winSize, opts = {}) {
  if (!panel || typeof panel !== 'object') return null;
  const winW = Math.max(1, Math.round(num(winSize && winSize.width, 420)));
  const winH = Math.max(1, Math.round(num(winSize && winSize.height, 620)));
  const minW = Math.min(num(opts.minWidth, MIN_PANEL_W), winW);
  const minH = Math.min(num(opts.minHeight, MIN_PANEL_H), winH);
  const w = clamp(Math.round(num(panel.width, minW)), minW, winW);
  const h = clamp(Math.round(num(panel.height, minH)), minH, winH);
  const left = clamp(Math.round(num(panel.left, 6)), 0, Math.max(0, winW - w));
  const top = clamp(Math.round(num(panel.top, Math.max(0, winH - h - 6))), 0, Math.max(0, winH - h));
  return { left, top, width: w, height: h };
}

class UiSettings {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'ui-settings.json');
    this.data = null;
  }
  load() {
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { parsed = null; }
    const d = JSON.parse(JSON.stringify(DEFAULTS));
    if (parsed && typeof parsed === 'object') {
      if (parsed.liveRecap && typeof parsed.liveRecap === 'object') {
        d.liveRecap.enabled = !!parsed.liveRecap.enabled;
        const ms = Number(parsed.liveRecap.delayMs);
        if (Number.isFinite(ms)) d.liveRecap.delayMs = clamp(Math.round(ms), 300, 10000);
      }
      if (parsed.panel && typeof parsed.panel === 'object') d.panel = parsed.panel;
      if (validRect(parsed.avatar)) d.avatar = parsed.avatar;
    }
    this.data = d;
    return this.data;
  }
  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('[ui-settings] save failed:', e.message); }
  }
  get recap() { return { ...this.data.liveRecap }; }
  setRecap(patch = {}) {
    if (patch.enabled !== undefined) this.data.liveRecap.enabled = !!patch.enabled;
    if (patch.delayMs !== undefined && Number.isFinite(Number(patch.delayMs))) {
      this.data.liveRecap.delayMs = clamp(Math.round(Number(patch.delayMs)), 300, 10000);
    }
    this.save();
    return this.recap;
  }
  get panel() { return this.data.panel ? { ...this.data.panel } : null; }
  setPanel(b) {
    if (!b || typeof b !== 'object') return this.panel;
    const r = { left: Math.round(num(b.left, 0)), top: Math.round(num(b.top, 0)), width: Math.round(num(b.width, MIN_PANEL_W)), height: Math.round(num(b.height, MIN_PANEL_H)) };
    this.data.panel = r;
    this.save();
    return this.panel;
  }
  get avatar() { return this.data.avatar ? { ...this.data.avatar } : null; }
  setAvatar(b) {
    if (!validRect(b)) return this.avatar;
    this.data.avatar = { x: Math.round(Number(b.x)), y: Math.round(Number(b.y)), width: Math.round(Number(b.width)), height: Math.round(Number(b.height)) };
    this.save();
    return this.avatar;
  }
  resetAvatar() { this.data.avatar = null; this.save(); }
}

module.exports = {
  UiSettings, DEFAULTS, MIN_AVATAR_H, MIN_AVATAR_W, MAX_AVATAR_H, MIN_PANEL_W, MIN_PANEL_H, DEFAULT_AVATAR,
  recoverBounds, resizeAvatarFromDrag, defaultAvatarBounds, clampPanel, clamp,
};
