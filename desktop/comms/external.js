// comms/external.js — drain the inbound webhook feed into Kim's inbox as briefs.
// The Eddyverse webhook ingester appends one JSON line per inbound event to
// brain/comms/external.ndjson. This pump turns each new line into a brief so Kim
// surfaces it (and speaks it via desktopSend) on her next state refresh.
// Cursor-based: each line is announced exactly once, across restarts.
const fs = require('fs');
const path = require('path');

function toBrief(rec) {
  const ev = rec.event || {};
  const r = rec.result || {};
  const kind = ev.type || ev.kind || r.kind || 'event';
  let text;
  if (r.kind === 'payment') {
    text = r.counted
      ? `Money came in, babe — $${r.amount_usd} is verified revenue now (${r.event_id}).`
      : `A payment hit but it isn't paid yet — logged, not counted as revenue.`;
  } else if (r.kind === 'approval') {
    text = `Someone needs your call: ${ev.action || 'an action'}${ev.subject ? ` — ${ev.subject}` : ''}.`;
  } else if (r.kind === 'priority') {
    text = `New priority landed from inbound: ${ev.text || '(empty)'}.`;
  } else if (r.kind === 'context') {
    text = `Your context was updated from an inbound event.`;
  } else if (r.kind === 'decision') {
    text = `A decision came in: ${r.action || ev.action || ''}.`;
  } else {
    text = `Inbound ${kind} event${r.ok === false ? ' — but it failed to land' : ''}.`;
  }
  return {
    id: 'ext' + (rec.delivery_id || Date.now().toString(36)),
    runId: null, status: 'external', text, goal: text,
    verified: [], created: [], blocked: [], failed: [],
    at: rec.at ? (Date.parse(rec.at) || Date.now()) : Date.now(),
    evidence: [],
  };
}

function makeExternalPump({ brainDir, inbox, desktopSend = null, audit = () => {}, file = null } = {}) {
  const src = file || path.join(brainDir, 'comms', 'external.ndjson');
  const cursorFile = path.join(brainDir, 'comms', 'external.cursor');
  const send = typeof desktopSend === 'function' ? desktopSend : () => {};

  const readCursor = () => { try { return parseInt(fs.readFileSync(cursorFile, 'utf8'), 10) || 0; } catch { return 0; } };
  const writeCursor = (n) => { try { fs.mkdirSync(path.dirname(cursorFile), { recursive: true }); fs.writeFileSync(cursorFile, String(n)); } catch { /* ignore */ } };

  function pump() {
    let raw;
    try { raw = fs.readFileSync(src, 'utf8'); } catch { return []; }
    let off = readCursor();
    if (off > raw.length) off = 0; // file was rotated/truncated
    if (off >= raw.length) return [];
    const chunk = raw.slice(off);
    const complete = chunk.endsWith('\n');
    const lines = chunk.split('\n');
    const out = [];
    let consumed = off;
    for (let i = 0; i < lines.length; i++) {
      const isLast = i === lines.length - 1;
      if (isLast && (!complete || lines[i] === '')) break; // leave partial tail for next time
      const line = lines[i].trim();
      consumed += lines[i].length + 1;
      if (!line) continue;
      try {
        const rec = JSON.parse(line);
        const brief = toBrief(rec);
        inbox.add({
          kind: 'result',
          runId: 'ext:' + (rec.delivery_id || brief.id),
          brief, content: brief.text,
        });
        try { send(brief); } catch { /* channel error must not stall the pump */ }
        out.push(brief);
        audit('external_ingested', { delivery: rec.delivery_id, brief: brief.text.slice(0, 120) });
      } catch { /* skip malformed line */ }
    }
    writeCursor(consumed);
    return out;
  }

  return { pump };
}

module.exports = { makeExternalPump, toBrief };
