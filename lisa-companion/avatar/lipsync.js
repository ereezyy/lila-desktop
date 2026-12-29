// lipsync.js — drives VRM mouth expressions from an animate.js viseme track.
// Only needs a vrm-like object with expressionManager.setValue(name, 0..1).
// Dual module: require() in node, window.LisaLipsync in the browser/Electron.
(function (root) {
  'use strict';
  const animate = (typeof require === 'function') ? require('./animate.js') : root.KimAnim;
  const MOUTH = ['aa', 'ih', 'ou', 'ee', 'oh'];
  const FALLBACK_OPEN = 0.6;

  function makeVrm() {
    return { expressionManager: { setValue() {} } };
  }

  function interp(arr, duration, t) {
    if (!arr || !arr.length || !(duration > 0)) return 1.0;
    const n = arr.length;
    const x = Math.min(1.0, Math.max(0.0, t / duration)) * n;
    const idx = Math.min(n - 1, Math.floor(x));
    const frac = x - Math.floor(x);
    return arr[idx] + (arr[Math.min(n - 1, idx + 1)] - arr[idx]) * frac;
  }

  class Lipsync {
    constructor(vrm) {
      this.vrm = vrm || makeVrm();
      this.segments = []; // {offset, visemes, energy, duration}
      this.anchor = 0;    // renderer-clock time when the generation started
    }

    // start speaking `text` lasting `duration` seconds. `startTime` anchors the
    // generation (renderer clock); `offset` = seconds from generation start
    // (0 = first phrase of a reply); `energy` = optional 0..1 RMS envelope.
    speak(text, duration, startTime, energy, offset) {
      const a = animate.analyze(String(text || ''), duration);
      const off = (offset == null) ? 0 : offset;
      if (off === 0) {
        this.segments = [];
        this.anchor = (startTime == null) ? 0 : startTime;
      }
      this.segments.push({
        offset: off,
        visemes: a.visemes,
        energy: (energy && energy.length) ? energy : null,
        duration,
      });
      return a;
    }

    segmentAt(t) {
      for (const s of this.segments) {
        if (t >= s.offset && t < s.offset + s.duration) return s;
      }
      return null;
    }

    energyAt(t) {
      const seg = this.segmentAt(t);
      if (!seg) return 0.0;
      return interp(seg.energy, seg.duration, t - seg.offset);
    }

    setMouth(vis, val) {
      try { this.vrm.expressionManager.setValue(vis, val); } catch (e) { /* noop */ }
    }

    stop() {
      this.segments = [];
      this._clearMouth();
    }

    _clearMouth() { MOUTH.forEach((m) => this.setMouth(m, 0)); }

    // drive the mouth for the current instant; returns the active viseme
    update(now) {
      const t = now - this.anchor;
      const seg = this.segmentAt(t);
      if (!seg) {
        this._clearMouth();
        return { viseme: 'neutral', open: 0 };
      }
      const localT = t - seg.offset;
      const m = animate.mouthAt(seg.visemes, localT);
      const energy = interp(seg.energy, seg.duration, localT);
      const open = (m.viseme === 'neutral') ? 0 : (m.open || FALLBACK_OPEN) * (0.25 + 0.75 * energy);
      MOUTH.forEach((vis) => this.setMouth(vis, vis === m.viseme ? open : 0));
      return { viseme: m.viseme, open };
    }
  }

  const API = { Lipsync, MOUTH };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof window !== 'undefined') window.LisaLipsync = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
