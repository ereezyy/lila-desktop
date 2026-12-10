// providers/slack.js — find conversations, summarize decisions, draft updates.
// Reads use a user token (search:read / channels:history). Posting is a write and
// requires approval. Without a token the capability is pending_access.
const { httpJson, readConnector, blocked, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const API = 'https://slack.com/api';

function makeSlack({ env, brainDir }) {
  const token = () => (env.SLACK_TOKEN || (readConnector(brainDir, 'slack') || {}).token || '');

  async function call(method, body) {
    const t = token();
    if (!t) throw blocked('slack', 'pending_access', 'No Slack workspace is authorized.', 'add SLACK_TOKEN (user token with search:read) or authorize in the control panel');
    const url = body ? `${API}/${method}` : `${API}/${method}`;
    const r = await httpJson(url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.body || r.body.ok === false) {
      const err = (r.body && r.body.error) || `http ${r.status}`;
      if (err === 'invalid_auth' || err === 'token_revoked' || err === 'not_authed') {
        throw blocked('slack', 'expired_connection', `Slack authorization is no longer valid (${err}).`, 're-authorize the workspace');
      }
      if (err === 'missing_scope') {
        throw new ToolError('blocked_scope', `Slack token is missing a scope for ${method}.`, { status: STATUS.BLOCKED, detail: r.body && r.body.needed });
      }
      throw new ToolError('provider_error', `Slack ${method}: ${err}`, { status: STATUS.ERROR });
    }
    return r.body;
  }

  const tools = {
    slack_search: {
      name: 'slack_search',
      desc: 'search Slack messages (e.g. "deploy decision in:#eng") and list matches',
      domain: 'slack',
      provider: 'slack',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { query: { type: 'string' }, max: { type: 'integer' } }, required: ['query'], additionalProperties: false },
      run: async ({ query, max }) => {
        const r = await call(`search.messages?query=${encodeURIComponent(query)}&count=${max || 8}`);
        const matches = ((r.messages && r.messages.matches) || []).map(m => ({
          channel: m.channel && m.channel.name, user: m.username, ts: m.ts,
          text: truncate(String(m.text || '').replace(/<[^>]+>/g, ''), 500),
          permalink: m.permalink,
        }));
        return { query, matches, count: matches.length };
      },
    },
    slack_read_thread: {
      name: 'slack_read_thread',
      desc: 'read a Slack thread (channel id + thread ts)',
      domain: 'slack',
      provider: 'slack',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { channel: { type: 'string' }, ts: { type: 'string' } }, required: ['channel', 'ts'], additionalProperties: false },
      run: async ({ channel, ts }) => {
        const r = await call(`conversations.replies?channel=${encodeURIComponent(channel)}&ts=${encodeURIComponent(ts)}`);
        return { messages: (r.messages || []).map(m => ({ user: m.user, ts: m.ts, text: truncate(m.text, 1500) })) };
      },
    },
    // Drafting an update is local text; sending is a write that needs approval.
    slack_send_message: {
      name: 'slack_send_message',
      desc: 'post a message to a Slack channel (approval required — this is visible to people)',
      domain: 'slack',
      provider: 'slack',
      mode: 'write',
      risk: 'side-effect',
      requiresApproval: true,
      idempotent: false,
      schema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'], additionalProperties: false },
      verify: async ({ channel, text }) => {
        const r = await call(`conversations.history?channel=${encodeURIComponent(channel)}&limit=5`);
        const hit = (r.messages || []).find(m => (m.text || '') === text);
        return hit ? { exists: true, id: hit.ts, evidence: { ts: hit.ts } } : { exists: false };
      },
      run: async ({ channel, text }) => {
        const r = await call('chat.postMessage', { channel, text });
        return { created: true, ts: r.ts, channel: r.channel, url: r.message && r.message.permalink };
      },
    },
  };

  return {
    id: 'slack',
    label: 'Slack',
    tools,
    status: async () => (token() ? { status: 'verified', account: 'workspace token' } : { status: 'pending_access', account: null, note: 'no Slack token' }),
  };
}

module.exports = { makeSlack };
