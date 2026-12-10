// providers/msgraph.js — Outlook mail + Microsoft 365 calendar over Microsoft Graph.
// Same permission/execution model as Google. Without a token the capability is
// reported as pending_access (and admin-blocked scopes surface as blocked_scope).
const path = require('path');
const { httpJson, readConnector, writeConnector, blocked, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

function makeGraph({ env, brainDir }) {
  let cached = null;
  const token = () => (cached = cached || readConnector(brainDir, 'microsoft'));

  async function accessToken() {
    const t = token();
    if (!t || !t.refresh_token) {
      throw blocked('microsoft', 'pending_access', 'No Microsoft 365 account is authorized.', 'run `npm run ms:auth` (device code)');
    }
    if (t.access_token && t.expiry && t.expiry > Date.now() + 60000) return t.access_token;
    const id = env.MS_CLIENT_ID;
    if (!id) throw blocked('microsoft', 'pending_access', 'Microsoft tokens exist but MS_CLIENT_ID is not configured.');
    const r = await httpJson(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, grant_type: 'refresh_token', refresh_token: t.refresh_token, scope: 'offline_access mail.read mail.send calendars.readwrite' }).toString(),
    });
    if (!r.ok || !r.body || !r.body.access_token) {
      const err = r.body && (r.body.error_description || r.body.error);
      throw blocked('microsoft', 'expired_connection', `Microsoft authorization is expired (${truncate(err, 160)}).`, 're-run `npm run ms:auth`');
    }
    const updated = { ...t, access_token: r.body.access_token, expiry: Date.now() + ((r.body.expires_in || 3600) * 1000) };
    writeConnector(brainDir, 'microsoft', updated);
    cached = updated;
    return updated.access_token;
  }

  async function api(url, init = {}) {
    const at = await accessToken();
    const r = await httpJson(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' } });
    if (r.status === 403) {
      throw new ToolError('blocked_scope', 'Your administrator has not granted this app access to that mailbox/calendar.', { status: STATUS.BLOCKED, hint: 'ask IT for Mail.Read / Calendars.Read consent', detail: r.body });
    }
    if (!r.ok) throw new ToolError('provider_error', `Graph: ${(r.body && (r.body.error && r.body.error.message)) || r.status}`, { status: STATUS.ERROR });
    return r.body;
  }

  const tools = {
    outlook_search: {
      name: 'outlook_search',
      desc: 'search Outlook mail with a Graph search phrase',
      domain: 'outlook',
      provider: 'microsoft',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { query: { type: 'string' }, max: { type: 'integer' } }, required: ['query'], additionalProperties: false },
      run: async ({ query, max }) => {
        const r = await api(`${GRAPH}/me/messages?$search="${encodeURIComponent(query)}"&$top=${max || 5}&$select=id,subject,from,receivedDateTime,bodyPreview,webLink,conversationId`);
        return {
          messages: (r.value || []).map(m => ({
            id: m.id, subject: m.subject, from: m.from && m.from.emailAddress && m.from.emailAddress.address,
            date: m.receivedDateTime, snippet: truncate(m.bodyPreview, 300), url: m.webLink, thread_id: m.conversationId,
          })),
        };
      },
    },
    outlook_read_thread: {
      name: 'outlook_read_thread',
      desc: 'read an Outlook conversation by id',
      domain: 'outlook',
      provider: 'microsoft',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { thread_id: { type: 'string' }, max: { type: 'integer' } }, required: ['thread_id'], additionalProperties: false },
      run: async ({ thread_id, max }) => {
        const r = await api(`${GRAPH}/me/messages?$filter=conversationId eq '${encodeURIComponent(thread_id)}'&$top=${max || 5}&$select=subject,from,receivedDateTime,body,webLink`);
        return { messages: (r.value || []).map(m => ({ subject: m.subject, from: m.from && m.from.emailAddress && m.from.emailAddress.address, date: m.receivedDateTime, body: truncate((m.body && m.body.content || '').replace(/<[^>]+>/g, ' '), 4000), url: m.webLink })) };
      },
    },
    outlook_create_draft: {
      name: 'outlook_create_draft',
      desc: 'save an Outlook reply as a draft (never sends)',
      domain: 'outlook',
      provider: 'microsoft',
      mode: 'write',
      risk: 'draft',
      requiresApproval: false,
      idempotent: true,
      schema: {
        type: 'object',
        properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } },
        required: ['to', 'subject', 'body'],
        additionalProperties: false,
      },
      run: async ({ to, subject, body }) => {
        const d = await api(`${GRAPH}/me/messages`, {
          method: 'POST',
          body: JSON.stringify({ subject, body: { contentType: 'Text', content: body }, toRecipients: [{ emailAddress: { address: to } }], isDraft: true }),
        });
        return { created: true, draft_id: d.id, url: d.webLink, sent: false };
      },
    },
    ms_calendar_freebusy: {
      name: 'ms_calendar_freebusy',
      desc: 'read Microsoft 365 calendar busy blocks in a window',
      domain: 'calendar_ms',
      provider: 'microsoft',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { time_min: { type: 'string' }, time_max: { type: 'string' } }, required: ['time_min', 'time_max'], additionalProperties: false },
      run: async ({ time_min, time_max }) => {
        const r = await api(`${GRAPH}/me/calendarView?startDateTime=${encodeURIComponent(time_min)}&endDateTime=${encodeURIComponent(time_max)}&$select=subject,start,end,showAs&$top=50`);
        return { events: (r.value || []).map(e => ({ subject: e.subject, start: e.start && e.start.dateTime, end: e.end && e.end.dateTime, showAs: e.showAs })) };
      },
    },
  };

  return {
    id: 'microsoft',
    label: 'Microsoft 365 (Outlook + Calendar)',
    tools,
    status: async () => {
      const t = token();
      if (!t || !t.refresh_token) return { status: 'pending_access', account: null, note: 'no authorized Microsoft account — run `npm run ms:auth`' };
      try { await accessToken(); return { status: 'verified', account: t.email || 'microsoft account' }; }
      catch (e) { return { status: 'blocked', account: t.email || null, note: e.message }; }
    },
  };
}

module.exports = { makeGraph };
