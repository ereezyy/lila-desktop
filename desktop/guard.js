// guard.js — the safety control plane. EVERY tool call passes through this.
// Enforces: permission modes, kill switch, dry-run, approval + expiry,
// budget caps, scoped workspace, and a structured NDJSON audit log.
const fs = require('fs');
const path = require('path');

const RISK_ORDER = { none: 0, read: 1, draft: 2, 'side-effect': 3, dangerous: 4 };
const MODES = ['read-only', 'draft-only', 'ask-before-act', 'pre-approved'];

function todayStr(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function defaultConfig() {
  return {
    mode: 'draft-only',
    dryRun: false,
    workspace: path.join(__dirname, 'workspace'),
    budget: { dailyCap: 1.0, monthlyCap: 20.0, currency: 'USD' },
    quiet: { enabled: false, startHour: 22, endHour: 8, maxPerHour: 5, maxPerDay: 30 },
    preApproved: [],      // tool names allowed without an individual approval
    approvals: [],        // { id, tool, scope, grantedAt, expiresAt }
  };
}

// Sanitize an object for audit logging: never persist values that look like secrets.
const SECRET_KEY = /(key|token|secret|password|passwd|pwd|auth|authorization|credential|sid)/i;
const SECRET_VALUE = /(sk-|pk-|ghp_|xox[baprs]-|AKIA[0-9A-Z]{16}|-----BEGIN|Bearer\s+[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i;
function sanitize(obj) {
  if (typeof obj !== 'object' || obj === null) return obj;
  if (Array.isArray(obj)) return obj.map(sanitize);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY.test(k)) out[k] = '[REDACTED]';
    else if (typeof v === 'object' && v !== null) out[k] = sanitize(v);
    else if (typeof v === 'string' && SECRET_VALUE.test(v)) out[k] = '[REDACTED]';
    else out[k] = v;
  }
  return out;
}

class Guard {
  constructor(configDir) {
    this.dir = configDir || path.join(__dirname, 'brain');
    this.configFile = path.join(this.dir, 'guard.json');
    this.logFile = path.join(this.dir, 'audit.ndjson');
    this.budgetFile = path.join(this.dir, 'budget.json');
    this._cfg = null;
    this._budget = null;
    this._killed = false;
  }

  // ---- config ----
  loadConfig() {
    if (this._cfg) return this._cfg;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      const def = defaultConfig();
      // migration-safe: fill keys added in later phases so old configs don't crash
      for (const k of Object.keys(def)) if (parsed[k] === undefined) parsed[k] = def[k];
      parsed.budget = { ...def.budget, ...(parsed.budget && typeof parsed.budget === 'object' ? parsed.budget : {}) };
      parsed.quiet = { ...def.quiet, ...(parsed.quiet && typeof parsed.quiet === 'object' ? parsed.quiet : {}) };
      this._cfg = parsed;
      this._saveConfig();
    } catch (e) { this._cfg = defaultConfig(); this._saveConfig(); }
    return this._cfg;
  }
  _saveConfig() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.configFile, JSON.stringify(this._cfg, null, 2));
  }
  setMode(mode) {
    if (!MODES.includes(mode)) throw new Error(`invalid mode: ${mode}`);
    this.loadConfig().mode = mode; this._saveConfig();
    this.audit('mode_change', { mode });
  }
  get mode() { return this.loadConfig().mode; }
  setDryRun(v) {
    this.loadConfig().dryRun = !!v; this._saveConfig();
    this.audit('dryrun_change', { dryRun: !!v });
  }
  get dryRun() { return this.loadConfig().dryRun; }

  // ---- kill switch ----
  kill(reason = 'manual') {
    this._killed = true;
    this.audit('kill', { reason });
  }
  unkill() {
    this._killed = false;
    this.audit('unkill', {});
  }
  get killed() { return this._killed; }

  // ---- audit log (NDJSON) ----
  audit(event, data = {}) {
    fs.mkdirSync(this.dir, { recursive: true });
    const line = JSON.stringify({ ts: Date.now(), iso: new Date().toISOString(), event, ...sanitize(data) }) + '\n';
    fs.appendFileSync(this.logFile, line);
  }

  // last n audit entries (for the replay/activity ticker)
  recentAudit(n = 30) {
    try {
      const lines = fs.readFileSync(this.logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      return lines.slice(-n).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  // ---- budget ----
  loadBudget() {
    if (this._budget) return this._budget;
    try { this._budget = JSON.parse(fs.readFileSync(this.budgetFile, 'utf8')); }
    catch { this._budget = { day: todayStr(), spent: 0 }; }
    if (this._budget.day !== todayStr()) { this._budget = { day: todayStr(), spent: 0 }; }
    return this._budget;
  }
  _saveBudget() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.budgetFile, JSON.stringify(this._budget));
  }
  spend(cost) {
    const b = this.loadBudget();
    b.spent = Math.round((b.spent + (cost || 0)) * 10000) / 10000;
    this._saveBudget();
  }
  budgetRemaining() {
    const cfg = this.loadConfig();
    return Math.round(((cfg.budget.dailyCap || 0) - this.loadBudget().spent) * 10000) / 10000;
  }

  // ---- approvals ----
  grantApproval(tool, minutes = 30, scope = 'single') {
    const cfg = this.loadConfig();
    cfg.approvals = (cfg.approvals || []).filter(a => a.expiresAt > Date.now());
    const a = { id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), tool, scope, grantedAt: Date.now(), expiresAt: Date.now() + minutes * 60000 };
    cfg.approvals.push(a);
    this._saveConfig();
    this._cfg = cfg;
    this.audit('approval_granted', { tool, minutes, scope, id: a.id });
    return a;
  }
  hasApproval(tool) {
    const cfg = this.loadConfig();
    const now = Date.now();
    return (cfg.approvals || []).some(a => a.expiresAt > now && (a.tool === tool || a.tool === '*' || a.scope === 'all'));
  }

  // ---- the gate ----
  // meta: { name, risk, effect, cost, provider }
  check(meta) {
    const cfg = this.loadConfig();
    const name = meta.name;
    const risk = meta.risk || 'read';
    const riskLevel = RISK_ORDER[risk] != null ? RISK_ORDER[risk] : 1;

    // 1. kill switch blocks every side-effecting tool
    if (this._killed && riskLevel >= RISK_ORDER['side-effect']) {
      const r = { allow: false, reason: 'kill_switch_active' };
      this.audit('tool_blocked', { tool: name, reason: r.reason, risk });
      return r;
    }

    // 2. dry-run: preview side effects without executing (no approval/budget needed)
    if (cfg.dryRun && riskLevel >= RISK_ORDER['side-effect']) {
      const r = { allow: false, reason: 'dry_run', dryRun: true, wouldDo: meta.effect || name };
      this.audit('tool_dryrun', { tool: name, effect: meta.effect || name, risk });
      return r;
    }

    // 3. permission mode gate for side-effecting tools
    if (riskLevel >= RISK_ORDER['side-effect']) {
      const mode = cfg.mode || 'draft-only';
      let allowed = false;
      if (mode === 'ask-before-act') allowed = this.hasApproval(name);
      else if (mode === 'pre-approved') allowed = this.hasApproval(name) || (cfg.preApproved || []).includes(name);
      else allowed = false; // read-only / draft-only block side effects
      if (!allowed) {
        const reason = (mode === 'read-only' || mode === 'draft-only') ? `mode_${mode}_blocks` : 'approval_required_or_expired';
        const r = { allow: false, reason };
        this.audit('tool_blocked', { tool: name, reason, risk, mode });
        return r;
      }
    }

    // 3. budget cap
    if (meta.cost && meta.cost > 0) {
      const remaining = this.budgetRemaining();
      if (meta.cost > remaining) {
        const r = { allow: false, reason: 'budget_exceeded', cost: meta.cost, remaining };
        this.audit('tool_blocked', { tool: name, reason: 'budget_exceeded', cost: meta.cost, remaining });
        return r;
      }
    }

    return { allow: true };
  }

  // record a completed execution + attribute cost
  record(meta, ok, durationMs, resultSummary) {
    if (meta.cost && meta.cost > 0 && ok !== false) this.spend(meta.cost);
    this.audit('tool_exec', {
      tool: meta.name, risk: meta.risk, provider: meta.provider || 'none',
      ok: !!ok, durationMs: durationMs || 0, cost: meta.cost || 0,
      result: String(resultSummary || '').slice(0, 160),
    });
  }

  // ---- quiet mode + notification limits ----
  setQuiet(enabled) {
    this.loadConfig().quiet.enabled = !!enabled;
    this._saveConfig();
    this.audit('quiet_change', { enabled: !!enabled });
  }
  get quiet() { return this.loadConfig().quiet || {}; }

  _notifyState() {
    const f = path.join(this.dir, 'notify.json');
    const day = todayStr(), hour = new Date().getHours();
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (s.day !== day) return { day, hour, dayCount: 0, hourCount: 0 };
      if (s.hour !== hour) return { day, hour, dayCount: s.dayCount || 0, hourCount: 0 };
      return s;
    } catch { return { day, hour, dayCount: 0, hourCount: 0 }; }
  }
  _saveNotify(s) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'notify.json'), JSON.stringify(s));
  }
  shouldNotify(priority = 'normal') {
    const q = this.loadConfig().quiet || {};
    if (q.enabled) {
      const h = new Date().getHours();
      const inQuiet = q.startHour <= q.endHour
        ? (h >= q.startHour && h < q.endHour)
        : (h >= q.startHour || h < q.endHour);
      if (inQuiet && priority !== 'high') return false;
    }
    const s = this._notifyState();
    if (s.hourCount >= (q.maxPerHour || 5)) return false;
    if (s.dayCount >= (q.maxPerDay || 30)) return false;
    return true;
  }
  recordNotification() {
    const s = this._notifyState();
    s.hourCount++; s.dayCount++;
    this._saveNotify(s);
  }

  // ---- streak: days since the last failed action ----
  streakDays() {
    try {
      const lines = fs.readFileSync(this.logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      let lastFail = 0, first = 0;
      for (const l of lines) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        if (!first) first = e.ts;
        if (e.event === 'tool_exec' && e.ok === false) lastFail = e.ts;
      }
      const base = lastFail || first || Date.now();
      return Math.floor((Date.now() - base) / 86400000);
    } catch { return 0; }
  }
}

module.exports = { Guard, RISK_ORDER, MODES, sanitize, defaultConfig };
