// comms/brief.js — the result object that crosses every channel.
// A brief is what Eddy actually reads: what was verified (with links), what was
// created, what is blocked and why, and what needs his decision. Same shape on
// the desktop, in a Telegram message, or in a file he can pick up later.
const { oneLine } = require('../orchestrator');

const MAX_TEXT = 1200;

function scopeFor(run, priorities = []) {
  // a scope is only claimed when something actually says so
  const text = `${run.goal} ${(run.domains || []).join(' ')}`.toLowerCase();
  for (const p of priorities) {
    if (!p.scope || p.scope === 'all') continue;
    const words = String(p.text || '').toLowerCase().split(/\W+/).filter(w => w.length > 3);
    if (words.some(w => text.includes(w))) return p.scope;
  }
  return 'unscoped';
}

function focusFor(run, priorities = []) {
  const best = priorities
    .map(p => ({ p, score: scoreFor(run.goal, p) }))
    .sort((a, b) => b.score - a.score)[0];
  return best && best.score > 0 ? best.p.text : null;
}

function scoreFor(text, priority) {
  const words = String(priority.text || '').toLowerCase().split(/\W+/).filter(w => w.length > 3);
  if (!words.length) return 0;
  const hay = String(text || '').toLowerCase();
  const hits = words.filter(w => hay.includes(w)).length;
  return (hits / words.length) * (priority.weight || 1);
}

function evidenceLine(ev) {
  if (!ev) return '';
  const id = ev.id != null ? `#${ev.id}` : '';
  return ev.url ? `${id} ${ev.url}`.trim() : id;
}

function buildBrief(run, { priorities = [], now = Date.now() } = {}) {
  if (!run) return null;
  const verified = run.steps
    .filter(s => s.status === 'ok')
    .map(s => ({
      tool: s.tool,
      what: oneLine(s.result),
      evidence: s.evidence || null,
      reused: /reused result/.test(s.note || '') ? s.note : null,
    }));
  const created = run.steps
    .filter(s => s.status === 'ok' && s.mode === 'write' && s.result && s.result.created)
    .map(s => ({ tool: s.tool, evidence: s.evidence || null, what: oneLine(s.result) }));
  const blocked = [
    ...run.steps.filter(s => ['blocked', 'needs_input'].includes(s.status)).map(s => ({
      tool: s.tool,
      code: (s.error && s.error.code) || 'blocked',
      message: (s.error && s.error.message) || s.note || 'blocked',
      hint: (s.error && s.error.hint) || null,
    })),
    ...(run.blocked_capabilities || []).map(c => ({ tool: c.provider, code: c.status, message: c.note || c.status, hint: null })),
  ];
  const failed = run.steps
    .filter(s => ['error', 'unknown'].includes(s.status))
    .map(s => ({ tool: s.tool, code: (s.error && s.error.code) || s.status, message: (s.error && s.error.message) || '', note: s.note || null }));

  const approval = run.status === 'waiting_approval' && run.question
    ? { question: run.question, runId: run.id }
    : null;

  const brief = {
    id: 'b' + run.id,
    runId: run.id,
    goal: run.goal,
    status: run.status,
    scope: scopeFor(run, priorities),
    focus: focusFor(run, priorities),
    at: now,
    verified,
    created,
    blocked,
    failed,
    approval,
    question: run.status === 'waiting_input' ? run.question : null,
    spoken: run.spoken || null,
  };
  brief.text = renderBrief(brief);
  return brief;
}

function renderBrief(brief) {
  const lines = [];
  const head = brief.scope && brief.scope !== 'unscoped' ? `[${brief.scope}] ` : '';
  const status = { done: 'done', partial: 'partly done', interrupted: 'stopped', failed: 'failed', waiting_approval: 'needs approval', waiting_input: 'needs an answer' }[brief.status] || brief.status;
  lines.push(`${head}${brief.goal} — ${status}`);
  if (brief.focus) lines.push(`serving: ${brief.focus}`);
  if (brief.verified.length) {
    lines.push('verified:');
    for (const v of brief.verified.slice(0, 6)) {
      const ev = evidenceLine(v.evidence);
      lines.push(`  · ${v.tool} — ${v.what}${ev ? `\n    ${ev}` : ''}`);
    }
  }
  if (brief.created.length) {
    lines.push('created:');
    for (const c of brief.created.slice(0, 6)) lines.push(`  · ${c.tool} ${evidenceLine(c.evidence)}`.trimEnd());
  }
  if (brief.blocked.length) {
    lines.push('blocked:');
    for (const b of brief.blocked.slice(0, 5)) lines.push(`  · ${b.tool}: ${b.message}${b.hint ? ` (${b.hint})` : ''}`);
  }
  if (brief.failed.length) {
    lines.push('failed:');
    for (const f of brief.failed.slice(0, 5)) lines.push(`  · ${f.tool}: ${f.message}${f.note ? ` — ${f.note}` : ''}`);
  }
  if (brief.approval) lines.push(`decision needed: ${brief.approval.question}`);
  if (brief.question) lines.push(`question: ${brief.question}`);
  let text = lines.join('\n');
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '\n…';
  return text;
}

// one short line per brief, for notifications and the activity ticker
function headline(brief) {
  if (!brief) return '';
  const bits = [];
  if (brief.verified.length) bits.push(`${brief.verified.length} verified`);
  if (brief.created.length) bits.push(`${brief.created.length} created`);
  if (brief.blocked.length) bits.push(`${brief.blocked.length} blocked`);
  if (brief.failed.length) bits.push(`${brief.failed.length} failed`);
  return `${brief.goal.slice(0, 70)} — ${bits.join(' · ') || brief.status}`;
}

module.exports = { buildBrief, renderBrief, headline, scopeFor, focusFor, scoreFor };
