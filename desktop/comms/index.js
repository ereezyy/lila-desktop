// comms/index.js — the human interface layer.
// In:  his priorities and his decisions.
// Out: verified briefs, questions, and approval requests — over the desktop and
//      any configured channel, with the same evidence the run recorded.
const { buildBrief, headline } = require('./brief');
const { Priorities } = require('./priorities');
const { Inbox } = require('./inbox');
const { makeChannels } = require('./channels');
const { makeExternalPump } = require('./external');

class Comms {
  constructor({ brainDir, env = process.env, guard, runstore, orchestrator, audit = () => {}, desktopSend = null, fetchImpl = fetch }) {
    this.env = env;
    this.guard = guard;
    this.runstore = runstore;
    this.orchestrator = orchestrator;
    this.audit = audit;
    this.priorities = new Priorities(brainDir);
    this.channelsApi = makeChannels({ env, brainDir, desktopSend, fetchImpl });
    this.lastBrief = null;
    this.deliveries = [];

    this.inbox = new Inbox(brainDir, {
      onApprove: async (item) => {
        if (item.tool) this.guard.grantApproval(item.tool, 30);
        if (!item.runId) return { approved: true, note: 'no run attached' };
        const res = await this.orchestrator.resume(item.runId, 'approved');
        return { approved: true, runId: res && res.run && res.run.id, spoken: res && res.spoken };
      },
      onDeny: async (item) => {
        const run = item.runId ? this.runstore.get(item.runId) : null;
        if (run && ['waiting_approval', 'waiting_input', 'running'].includes(run.status)) {
          this.runstore.finish(run, { status: 'cancelled', spoken: 'Stopped — you denied that.' });
        }
        return { denied: true, runId: run ? run.id : null };
      },
    });
    this.externalPump = makeExternalPump({ brainDir, inbox: this.inbox, desktopSend, audit });
  }

  briefFor(run) {
    return buildBrief(run, { priorities: this.priorities.list() });
  }

  // Pull the human-relevant facts out of a blocked step so an approval request
  // shows the exact account, destination and content he is authorising.
  _approvalContext(run) {
    const step = (run.steps || []).find(s => s.status === 'blocked' && s.error && /approval/.test(s.error.code || ''));
    const args = (step && step.args) || {};
    return {
      tool: (step && step.tool) || null,
      effect: (step && step.error && step.error.effect) || null,
      account: args.account || args.repo || null,
      destination: args.to || args.channel || args.summary || args.repo || null,
      content: args.body || args.text || args.description || args.title || null,
    };
  }

  // Called for every finished run. Builds the brief, files the decision, and
  // delivers it — respecting quiet hours unless it's an approval request.
  async onRunDone(run, { force = false } = {}) {
    if (!run) return null;
    const brief = this.briefFor(run);
    this.lastBrief = brief;

    if (run.status === 'waiting_approval') {
      const ctx = this._approvalContext(run);
      this.inbox.add({ kind: 'approval', runId: run.id, brief, question: run.question, ...ctx });
    } else if (run.status === 'waiting_input') {
      this.inbox.add({ kind: 'question', runId: run.id, brief, question: run.question });
    } else {
      this.inbox.add({ kind: 'result', runId: run.id, brief });
    }

    const highPriority = run.status === 'waiting_approval' || run.status === 'waiting_input';
    if (!force && !highPriority && this.guard && typeof this.guard.shouldNotify === 'function' && !this.guard.shouldNotify(highPriority ? 'high' : 'normal')) {
      this.audit('brief_held', { runId: run.id, reason: 'quiet_hours' });
      return brief;
    }

    await this.deliver(brief, { highPriority });
    return brief;
  }

  // Which channels a brief is allowed to reach. Defaults to the local surfaces
  // (desktop + file archive); phone channels are opt-in, because a text per task
  // is spam and a text per approval is only useful if he asked for it.
  _channelsFor(highPriority) {
    const list = highPriority
      ? (this.env.LILA_BRIEF_ESCALATE || this.env.LILA_BRIEF_CHANNELS || 'desktop,file')
      : (this.env.LILA_BRIEF_CHANNELS || 'desktop,file');
    const allowed = new Set(String(list).split(',').map(s => s.trim()).filter(Boolean));
    return this.channelsApi.deliverable().filter(c => allowed.has(c.id));
  }

  async deliver(brief, { highPriority = false } = {}) {
    const sent = [];
    for (const ch of this._channelsFor(highPriority)) {
      try {
        const r = await ch.send(brief);
        sent.push({ channel: ch.id, ok: !!(r && r.ok), error: r && r.error, detail: r && (r.path || r.sid || r.message_id) });
      } catch (e) {
        sent.push({ channel: ch.id, ok: false, error: e.message });
      }
    }
    this.deliveries.unshift({ at: Date.now(), briefId: brief.id, sent });
    this.deliveries.length = Math.min(this.deliveries.length, 50);
    this.audit('brief_sent', { briefId: brief.id, runId: brief.runId, channels: sent.map(s => `${s.channel}:${s.ok ? 'ok' : 'fail'}`) });
    return sent;
  }

  async decide(itemId, action) {
    const res = await this.inbox.decide(itemId, action);
    this.audit('inbox_decision', { itemId, action, ok: res.ok, status: res.item && res.item.status });
    return res;
  }

  state() {
    try {
      const pumped = this.externalPump.pump();
      if (pumped && pumped.length) this.lastBrief = pumped[pumped.length - 1];
    } catch { /* never let inbound drain break the board */ }
    return {
      pending: this.inbox.pending().map(i => ({
        id: i.id, kind: i.kind, runId: i.runId, tool: i.tool, effect: i.effect,
        account: i.account, destination: i.destination, question: i.question,
        content: i.content, createdAt: i.createdAt, expiresAt: i.expiresAt,
      })),
      priorities: this.priorities.list(),
      channels: this.channelsApi.board(),
      lastBrief: this.lastBrief,
      headline: this.lastBrief ? headline(this.lastBrief) : null,
      deliveries: this.deliveries.slice(0, 5),
    };
  }
}

module.exports = { Comms };
