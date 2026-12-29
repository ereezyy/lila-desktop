// gestures.js — Phase 3: apply the animate.js gesture plan to VRM bone deltas.
// headTilt -> head pitch; beat/count -> hand movement (alternating lead).
// Pure (no three.js): returns { headX, handL, handR } deltas to ADD to idle poses.
(function (root) {
  'use strict';
  const animate = (typeof require === 'function') ? require('./animate.js') : root.KimAnim;

  class Gestures {
    constructor() {
      this.plan = [];
      this.start = 0;
    }
    setPlan(plan, startTime, offset) {
      const off = (offset == null) ? 0 : offset;
      if (off === 0) {
        this.plan = [];
        this.start = (startTime == null) ? 0 : startTime;
      }
      for (const g of (plan || [])) {
        const g2 = Object.assign({}, g);
        g2.peakT += off;
        g2.prepareT += off;
        g2.recoverT += off;
        this.plan.push(g2);
      }
    }
    reset() { this.plan = []; this.start = 0; }
    deltas(now) {
      const t = now - this.start;
      const d = { headX: 0, handL: 0, handR: 0 };
      for (const g of this.plan) {
        const a = animate.gestureValue(g, t);
        if (a <= 0) continue;
        if (g.type === 'headTilt') {
          d.headX += a * 0.5 * (g.intensity || 0.6);
        } else if (g.type === 'beat' || g.type === 'count') {
          const amp = a * (g.type === 'beat' ? (g.size || 0.7) : 0.5) * (g.intensity || 0.6);
          if (g.lead === 'R') d.handR += amp;
          else d.handL += amp;
        }
      }
      return d;
    }
  }

  const API = { Gestures };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof window !== 'undefined') window.LisaGestures = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
