// providers/google.js — Gmail + Google Calendar over the official REST APIs.
//
// Auth model: an OAuth2 installed-app token in brain/connectors/google.json
// ({ email, refresh_token, scopes, access_token, expiry }). The refresh token is
// exchanged with GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (vault or env).
// No token on disk = capability reported as `pending_access`, never faked.
//
// Writes: drafts are allowed autonomously (nothing is sent); creating a calendar
// event is approval-gated. Neither is ever retried blindly — draft creation is
// idempotent on (to, subject), event creation verifies by (summary, start).
const path = require('path');
const { createHash } = require('node:crypto');
const { httpJson, readConnector, writeConnector, blocked, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function b64url(s) {
  return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeGoogle({ env, brainDir }) {
  const storeFile = () => path.join(brainDir, 'connectors', 'google.json');
  let cached = null;

  function token() {
    if (cached) return cached;
    cached = readConnector(brainDir, 'google');
    return cached;
  }

  function clientCreds() {
    return { id: env.GOOGLE_CLIENT_ID || '', secret: env.GOOGLE_CLIENT_SECRET || '' };
  }

  async function accessToken() {
    const t = token();
    if (!t || !t.refresh_token) {
      throw blocked('google', 'pending_access', 'No Google account is authorized for Gmail or Calendar.', 'authorize once with `npm run google:auth`');
    }
    if (t.access_token && t.expiry && t.expiry > Date.now() + 60000) return t.access_token;
    const { id, secret } = clientCreds();
    if (!id || !secret) {
      throw blocked('google', 'pending_access', 'Google tokens exist but the OAuth client is not configured.', 'set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET');
    }
    const r = await httpJson(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: t.refresh_token, grant_type: 'refresh_token' }).toString(),
    });
    if (!r.ok || !r.body || !r.body.access_token) {
      const reason = r.body && r.body.error ? r.body.error : `http ${r.status}`;
      throw blocked('google', 'expired_connection', `Google authorization is expired or revoked (${reason}). Gmail and Calendar are unavailable until you re-authorize.`, 'run `npm run google:auth`');
    }
    const updated = { ...t, access_token: r.body.access_token, expiry: Date.now() + ((r.body.expires_in || 3600) * 1000) };
    writeConnector(brainDir, 'google', updated);
    cached = updated;
    return updated.access_token;
  }

  async function api(url, init = {}, retried = false) {
    const at = await accessToken();
    const r = await httpJson(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' } });
    if (r.status === 401 && !retried) {
      cached = null;
      const t = token(); if (t) writeConnector(brainDir, 'google', { ...t, expiry: 0 });
      return api(url, init, true);
    }
    if (!r.ok) {
      const msg = (r.body && (r.body.error && (r.body.error.message || r.body.error)) ) || `http ${r.status}`;
      throw new ToolError('provider_error', `Google API: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, { status: STATUS.ERROR });
    }
    return r.body;
  }

  async function account() {
    const t = token();
    return t ? { email: t.email || 'unknown', scopes: t.scopes || [] } : null;
  }

  function header(msg, name) {
    const hs = (msg.payload && msg.payload.headers) || [];
    const h = hs.find(x => x.name.toLowerCase() === name.toLowerCase());
    return h ? h.value : '';
  }

  function bodyText(payload) {
    if (!payload) return '';
    if (payload.body && payload.body.data) return Buffer.from(payload.body.data, 'base64').toString('utf8');
    if (payload.parts) {
      for (const p of payload.parts) {
        const t = bodyText(p);
        if (t) return t;
      }
    }
    return '';
  }

  const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const messageId = /^<[^\s<>@]+@[^\s<>@]+>$/;
  const mailbox = /^[^\s<>,;@]+@[^\s<>,;@]+$/;

  function plainMailbox(value) {
    const address = (value.match(/<([^<>]+)>$/) || [null, value])[1].trim();
    return mailbox.test(address) ? address.toLowerCase() : '';
  }

  async function threadReply({ thread_id, to, subject, body }) {
    if (!mailbox.test(to) || /[\r\n]/.test(to + subject)) {
      throw new ToolError('draft_recipient', 'Use one confirmed email address for the reply.', { status: STATUS.NEEDS_INPUT });
    }
    const t = await api(gmail + '/threads/' + encodeURIComponent(thread_id) +
      '?format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References');
    const parent = (t.messages || []).filter(m => !(m.labelIds || []).some(l => l === 'DRAFT' || l === 'TRASH')).at(-1);
    const parentId = header(parent || {}, 'Message-ID').trim();
    const parentSubject = header(parent || {}, 'Subject');
    const recipient = plainMailbox(header(parent || {}, 'Reply-To') || header(parent || {}, 'From'));
    const normalizeSubject = (v) => v.replace(/^(?:re:\s*)+/i, '').trim();
    if (t.id !== thread_id || !messageId.test(parentId) || !parentSubject || /[\r\n]/.test(parentSubject) ||
        normalizeSubject(parentSubject) !== normalizeSubject(subject) || recipient !== to.toLowerCase()) {
      throw new ToolError('draft_thread_unconfirmed', 'The latest message, recipient, or subject does not match. Recheck the thread before drafting.', { status: STATUS.NEEDS_INPUT });
    }
    const refs = header(parent, 'References').match(/<[^\s<>@]+@[^\s<>@]+>/g) || [];
    const references = [...new Set([...refs.filter(id => id !== parentId).slice(-12), parentId])].join(' ');
    const marker = createHash('sha256').update(JSON.stringify([thread_id, parentId, recipient, parentSubject, body])).digest('hex');
    return { thread_id, parentId, parentSubject, references, recipient, marker, body };
  }

  async function readDraft(id) {
    return api(gmail + '/drafts/' + encodeURIComponent(id) + '?format=full');
  }

  function matchingDraft(d, reply) {
    const msg = d && d.message;
    return Boolean(d && d.id && msg && msg.threadId === reply.thread_id &&
      header(msg, 'X-Lila-Draft-Receipt') === reply.marker &&
      header(msg, 'In-Reply-To') === reply.parentId &&
      (header(msg, 'References').match(/<[^\s<>@]+@[^\s<>@]+>/g) || []).includes(reply.parentId) &&
      plainMailbox(header(msg, 'To')) === reply.recipient &&
      header(msg, 'Subject') === reply.parentSubject);
  }

  async function findThreadDraft(reply) {
    let next = '';
    for (let page = 0; page < 4; page++) {
      const list = await api(gmail + '/drafts?maxResults=100' + (next ? '&pageToken=' + encodeURIComponent(next) : ''));
      for (const d of list.drafts || []) {
        if (d.message && d.message.threadId && d.message.threadId !== reply.thread_id) continue;
        const full = await readDraft(d.id);
        if (matchingDraft(full, reply)) return full;
      }
      next = list.nextPageToken;
      if (!next) return null;
    }
    throw new ToolError('draft_check_incomplete', 'Could not finish checking existing drafts. No new draft was attempted.', { status: STATUS.BLOCKED });
  }

  function draftEvidence(d, reply) {
    return { draft_id: d.id, thread_id: reply.thread_id, provider_readback: true,
      url: 'https://mail.google.com/mail/u/0/#drafts/' + d.id, sent: false };
  }

  const tools = {
    gmail_search: {
      name: 'gmail_search',
      desc: 'search Gmail threads (Gmail query syntax, e.g. "from:kevin newer_than:30d") and list matching messages',
      domain: 'gmail',
      provider: 'google',
      mode: 'read',
      risk: 'read',
      timeoutMs: 25000,
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          max: { type: 'integer', description: 'max messages (default 5)' },
          account: { type: 'string', enum: ['personal', 'work'], description: 'which connected account to use' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      run: async ({ query, max }) => {
        const list = await api(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${max || 5}`);
        const ids = (list.messages || []).map(m => m.id);
        const acct = await account();
        if (!ids.length) return { account: acct && acct.email, query, messages: [], summary: 'no messages matched' };
        const messages = [];
        for (const id of ids) {
          const m = await api(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
          messages.push({
            id: m.id,
            thread_id: m.threadId,
            from: header(m, 'From'),
            subject: header(m, 'Subject'),
            date: header(m, 'Date'),
            snippet: truncate(m.snippet || '', 300),
            url: `https://mail.google.com/mail/u/0/#all/${m.id}`,
          });
        }
        return { account: acct && acct.email, query, messages, count: messages.length };
      },
    },

    gmail_read_thread: {
      name: 'gmail_read_thread',
      desc: 'read a full Gmail thread by thread id',
      domain: 'gmail',
      provider: 'google',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: { thread_id: { type: 'string' } },
        required: ['thread_id'],
        additionalProperties: false,
      },
      run: async ({ thread_id }) => {
        const t = await api(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${thread_id}?format=full`);
        const messages = (t.messages || []).map(m => ({
          id: m.id,
          from: header(m, 'From'),
          to: header(m, 'To'),
          subject: header(m, 'Subject'),
          date: header(m, 'Date'),
          body: truncate(bodyText(m.payload), 4000),
        }));
        return { thread_id, url: `https://mail.google.com/mail/u/0/#all/${thread_id}`, messages, subject: messages.length ? messages[0].subject : '' };
      },
    },

    gmail_create_draft: {
      name: 'gmail_create_draft',
      desc: 'save a reply as a Gmail draft (never sends) and return the draft id + link',
      domain: 'gmail',
      provider: 'google',
      mode: 'write',
      risk: 'draft',                 // drafts are allowed without approval — nothing leaves the machine
      requiresApproval: false,
      idempotent: true,
      schema: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          subject: { type: 'string' },
          body: { type: 'string' },
          thread_id: { type: 'string', description: 'reply in this thread (optional)' },
        },
        required: ['to', 'subject', 'body'],
        additionalProperties: false,
      },
      verify: async ({ to, subject, body, thread_id }) => {
        if (thread_id) {
          const reply = await threadReply({ to, subject, body, thread_id });
          const d = await findThreadDraft(reply);
          // A negative scan is not definitive after an interrupted POST.
          if (!d) throw new ToolError('draft_outcome_unknown', 'Gmail has not confirmed the draft. Check Gmail before retrying.', { status: STATUS.UNKNOWN });
          return { exists: true, id: d.id, evidence: draftEvidence(d, reply) };
        }
        const list = await api(`https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=10`);
        for (const d of list.drafts || []) {
          const full = await api(`https://gmail.googleapis.com/gmail/v1/users/me/drafts/${d.id}?format=metadata`);
          const msg = full.message || {};
          const h = (name) => ((msg.payload && msg.payload.headers) || []).find(x => x.name.toLowerCase() === name) || {};
          if ((h('subject').value || '') === subject && (h('to').value || '').includes(to)) {
            return { exists: true, id: d.id, evidence: { draft_id: d.id, url: `https://mail.google.com/mail/u/0/#drafts/${d.id}` } };
          }
        }
        return { exists: false };
      },
      run: async ({ to, subject, body, thread_id }) => {
        if (/[\r\n]/.test(to + subject)) throw new ToolError('invalid_draft_headers', 'Draft recipient and subject must be single-line values.', { status: STATUS.NEEDS_INPUT });
        if (thread_id) {
          const reply = await threadReply({ to, subject, body, thread_id });
          const seen = await findThreadDraft(reply);
          if (seen) return { created: false, duplicate_prevented: true, ...draftEvidence(seen, reply) };
          const mime = [
            'To: ' + reply.recipient, 'Subject: ' + reply.parentSubject,
            'In-Reply-To: ' + reply.parentId, 'References: ' + reply.references,
            'X-Lila-Draft-Receipt: ' + reply.marker,
            'Content-Type: text/plain; charset="UTF-8"', 'MIME-Version: 1.0', '', reply.body,
          ].join('\r\n');
          try {
            const d = await api(gmail + '/drafts', { method: 'POST', body: JSON.stringify({
              message: { raw: b64url(mime), threadId: reply.thread_id },
            }) });
            const full = d && d.id && await readDraft(d.id);
            if (matchingDraft(full, reply)) return { created: true, ...draftEvidence(full, reply) };
          } catch (_) {
            // An interrupted POST or readback can leave an existing draft.
          }
          throw new ToolError('draft_outcome_unknown', 'Gmail did not confirm the draft in the expected thread. Do not retry blindly.', { status: STATUS.UNKNOWN });
        }
        // idempotency: don't pile up duplicate drafts for the same reply
        try {
          const found = await tools.gmail_create_draft.verify({ to, subject });
          if (found.exists) return { created: false, duplicate_prevented: true, draft_id: found.id, ...found.evidence };
        } catch (_) { /* verify is best-effort before creating */ }

        const mime = [
          `To: ${to}`,
          `Subject: ${subject}`,
          'Content-Type: text/plain; charset="UTF-8"',
          'MIME-Version: 1.0',
          '',
          body,
        ].join('\r\n');
        const payload = { message: { raw: b64url(mime) } };
        const d = await api('https://gmail.googleapis.com/gmail/v1/users/me/drafts', { method: 'POST', body: JSON.stringify(payload) });
        return {
          created: true,
          draft_id: d.id,
          thread_id: d.message && d.message.threadId,
          url: `https://mail.google.com/mail/u/0/#drafts/${d.id}`,
          sent: false,
        };
      },
    },

    calendar_freebusy: {
      name: 'calendar_freebusy',
      desc: 'check busy/free blocks on the primary calendar between two ISO timestamps',
      domain: 'calendar',
      provider: 'google',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: {
          time_min: { type: 'string', description: 'ISO timestamp' },
          time_max: { type: 'string', description: 'ISO timestamp' },
          attendees: { type: 'array', items: { type: 'string' }, description: 'optional emails to also check' },
        },
        required: ['time_min', 'time_max'],
        additionalProperties: false,
      },
      run: async ({ time_min, time_max, attendees }) => {
        const acct = await account();
        const items = [{ id: 'primary' }, ...(attendees || []).map(id => ({ id }))];
        const r = await api('https://www.googleapis.com/calendar/v3/freeBusy', {
          method: 'POST',
          body: JSON.stringify({ timeMin: time_min, timeMax: time_max, items }),
        });
        const cals = (r && r.calendars) || {};
        const busy = items.map(({ id }) => {
          const entry = Object.hasOwn(cals, id) ? cals[id]
            : id === 'primary' && acct && Object.hasOwn(cals, acct.email) ? cals[acct.email] : null;
          if (!entry || !Array.isArray(entry.busy) || (entry.errors && entry.errors.length) ||
              entry.busy.some(b => !b || !Number.isFinite(Date.parse(b.start)) ||
                !Number.isFinite(Date.parse(b.end)) || Date.parse(b.start) >= Date.parse(b.end))) {
            throw new ToolError('calendar_unavailable', 'Availability could not be verified for a requested calendar. Do not propose times.', { status: STATUS.BLOCKED });
          }
          return { calendar: id, busy: entry.busy.map(b => ({ start: b.start, end: b.end })) };
        });
        return {
          account: acct && acct.email,
          calendar: 'primary',
          window: { time_min, time_max },
          busy,
        };
      },
    },

    calendar_find_slots: {
      name: 'calendar_find_slots',
      desc: 'find open meeting slots in the next N days, inside working hours, avoiding existing events',
      domain: 'calendar',
      provider: 'google',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: 'look-ahead window in days (default 3)' },
          duration_min: { type: 'integer', description: 'meeting length in minutes (default 30)' },
          count: { type: 'integer', description: 'how many slots to return (default 3)' },
          start_hour: { type: 'integer', description: 'working day start, 24h local (default 9)' },
          end_hour: { type: 'integer', description: 'working day end (default 18)' },
        },
        additionalProperties: false,
      },
      run: async ({ days, duration_min, count, start_hour, end_hour }) => {
        const dur = duration_min || 30;
        const want = count || 3;
        const now = new Date();
        const horizon = new Date(now.getTime() + (days || 3) * 86400000);
        const fb = await tools.calendar_freebusy.run({ time_min: now.toISOString(), time_max: horizon.toISOString() });
        const busy = ((fb.busy.find(b => b.calendar === 'primary') || {}).busy || []).map(b => [new Date(b.start), new Date(b.end)]);
        const slots = [];
        for (let d = 0; d < (days || 3) && slots.length < want; d++) {
          const day = new Date(now.getTime() + d * 86400000);
          if (day.getDay() === 0 || day.getDay() === 6) continue;
          for (let h = start_hour || 9; h <= (end_hour || 18) - 1 && slots.length < want; h++) {
            const s = new Date(day); s.setHours(h, 0, 0, 0);
            const e = new Date(s.getTime() + dur * 60000);
            if (s.getTime() < now.getTime() + 30 * 60000 || e > horizon) continue;
            const clash = busy.some(([bs, be]) => s < be && e > bs);
            if (!clash) slots.push({ start: s.toISOString(), end: e.toISOString(), label: s.toLocaleString() });
          }
        }
        return { account: (await account()).email, calendar: 'primary', duration_min: dur, slots, checked_window: fb.window };
      },
    },

    calendar_create_event: {
      name: 'calendar_create_event',
      desc: 'create a calendar event (approval required — this invites real people)',
      domain: 'calendar',
      provider: 'google',
      mode: 'write',
      risk: 'side-effect',
      requiresApproval: true,
      idempotent: true,
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          start: { type: 'string', description: 'ISO timestamp' },
          end: { type: 'string', description: 'ISO timestamp' },
          attendees: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
        },
        required: ['summary', 'start', 'end'],
        additionalProperties: false,
      },
      verify: async ({ summary, start }) => {
        const min = new Date(new Date(start).getTime() - 3600000).toISOString();
        const max = new Date(new Date(start).getTime() + 3600000).toISOString();
        const r = await api(`https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(min)}&timeMax=${encodeURIComponent(max)}&singleEvents=true`);
        const hit = (r.items || []).find(e => (e.summary || '') === summary);
        return hit ? { exists: true, id: hit.id, evidence: { event_id: hit.id, url: hit.htmlLink } } : { exists: false };
      },
      run: async ({ summary, start, end, attendees, description }) => {
        const pre = await tools.calendar_create_event.verify({ summary, start });
        if (pre.exists) return { created: false, duplicate_prevented: true, event_id: pre.id, ...pre.evidence };
        const body = {
          summary,
          description: description || '',
          start: { dateTime: start },
          end: { dateTime: end },
          attendees: (attendees || []).map(email => ({ email })),
        };
        const ev = await api('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all', { method: 'POST', body: JSON.stringify(body) });
        return { created: true, event_id: ev.id, url: ev.htmlLink, summary: ev.summary, start: ev.start };
      },
    },
  };

  return {
    id: 'google',
    label: 'Google (Gmail + Calendar)',
    tools,
    status: async () => {
      const t = token();
      if (!t || !t.refresh_token) return { status: 'pending_access', account: null, note: 'no authorized Google account — run `npm run google:auth`' };
      try { await accessToken(); return { status: 'verified', account: t.email || 'google account' }; }
      catch (e) { return { status: e.code === 'expired_connection' ? 'expired' : 'pending_access', account: t.email || null, note: e.message }; }
    },
  };
}

module.exports = { makeGoogle };
