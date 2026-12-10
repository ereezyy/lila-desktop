// providers/web.js — read pages and collect sources. Prefers the existing
// Tavily connector (already keyed) and falls back to a plain fetch + strip.
const { httpJson, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function makeWeb({ env, brainDir }) {
  const key = () => env.TAVILY_API_KEY;

  const tools = {
    web_read: {
      name: 'web_read',
      desc: 'read a web page and return its main text plus the source URL',
      domain: 'web',
      provider: 'cloud',
      mode: 'read',
      risk: 'read',
      cost: 0.001,
      timeoutMs: 25000,
      schema: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
        additionalProperties: false,
      },
      run: async ({ url }) => {
        if (!/^https?:\/\//i.test(url)) throw new ToolError('bad_url', 'only http(s) URLs can be read', { status: STATUS.ERROR });
        if (key()) {
          const r = await httpJson('https://api.tavily.com/extract', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: key(), urls: [url] }),
          });
          const item = r.body && r.body.results && r.body.results[0];
          if (item && item.raw_content) {
            return { url, title: item.title || '', text: truncate(item.raw_content, 10000), via: 'tavily' };
          }
        }
        const res = await fetch(url, { headers: { 'User-Agent': 'Lila/1.0 (+local assistant)' } });
        if (!res.ok) throw new ToolError('http_error', `${res.status} from ${url}`, { status: STATUS.ERROR });
        const html = await res.text();
        return { url, title: (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '', text: truncate(stripHtml(html), 10000), via: 'fetch' };
      },
    },
  };

  return {
    id: 'web',
    label: 'Web reader (Tavily)',
    tools,
    status: async () => ({ status: key() ? 'verified' : 'degraded', account: null, note: key() ? 'Tavily key present' : 'plain fetch only' }),
  };
}

module.exports = { makeWeb, stripHtml };
