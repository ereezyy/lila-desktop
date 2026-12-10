// routing.js — decide what kind of turn this is and which tools could serve it.
// Local model first (cheap, private, offline); keyword rules as the fallback so
// routing never depends on a network call succeeding.
const DOMAIN_RULES = [
  { domain: 'gmail', re: /\b(e-?mail|gmail|inbox|thread|reply|draft a reply|kevin|message from)\b/i },
  { domain: 'calendar', re: /\b(calendar|schedule|availability|free|busy|meeting|slot|invite|times?)\b/i },
  { domain: 'github', re: /\b(github|pull request|\bpr\b|check|ci\b|workflow|run log|issue|branch|commit)\b/i },
  { domain: 'files', re: /\b(file|folder|repo|codebase|project files?|read the project|search .* folder)\b/i },
  { domain: 'slack', re: /\b(slack|channel|team chat|standup|teams)\b/i },
  { domain: 'web', re: /\b(web|search the web|look up|website|page|url|article)\b/i },
  { domain: 'chrome', re: /\b(chrome|browser|tab|navigate|go to|open (a )?(website|site)|webpage|login to|log in to|sign in to|fill (in|out) the (form|field)|on the page)\b/i },
  { domain: 'computer', re: /\b(screen|capture the screen|screenshot|mouse|cursor|double-?click|right-?click|\bclick\b|\bdrag\b|\bscroll\b|keyboard|press (enter|escape|tab|ctrl|alt)|type (this|into|out)|paste|on (my |the )?screen)\b/i },
];

const TASK_SIGNALS = /\b(find|get|check|read|draft|summari[sz]e|compare|send|create|schedule|open|search|pull up|review|list|what('| i)?s in)\b/i;

// turn kinds: 'chat' (persona reply, no tools) | 'task' (tool work)
function keywordRoute(text) {
  const t = String(text || '');
  const domains = DOMAIN_RULES.filter(r => r.re.test(t)).map(r => r.domain);
  const taskish = TASK_SIGNALS.test(t) || domains.length > 0;
  return { kind: taskish ? 'task' : 'chat', domains, source: 'keywords' };
}

// Ask the local model to classify. Returns null when it is unavailable or
// produces something unusable — the caller then falls back to keywords.
async function localRoute(text, localChat, domains = DOMAIN_RULES.map(d => d.domain)) {
  if (typeof localChat !== 'function') return null;
  const prompt = [
    'Classify the user request. Reply with ONE JSON object, no prose.',
    'Schema: {"kind":"chat|task","domains":["gmail","calendar","github","files","slack","web"],"reason":"short"}',
    'kind=task when answering requires looking something up, reading, comparing, or creating anything.',
    'kind=chat when it is conversation, opinion, roleplay, or a question you can answer from context.',
    `Available domains: ${domains.join(', ')}.`,
    `USER: ${String(text).slice(0, 800)}`,
  ].join('\n');
  try {
    // hard cap: routing must never stall a spoken turn
    const raw = await Promise.race([
      localChat(prompt, { maxTokens: 120 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('routing timeout')), 4000)),
    ]);
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s === -1 || e <= s) return null;
    const obj = JSON.parse(raw.slice(s, e + 1));
    if (!obj || !['chat', 'task'].includes(obj.kind)) return null;
    const ds = Array.isArray(obj.domains) ? obj.domains.filter(d => domains.includes(d)) : [];
    return { kind: obj.kind, domains: ds, source: 'local-model', reason: obj.reason || '' };
  } catch { return null; }
}

async function route(text, opts = {}) {
  const kw = keywordRoute(text);
  // Fast path: a clear domain hit means we already know where to look. Asking a
  // 14B local model to confirm would cost seconds for no extra information.
  if (kw.kind === 'task' && kw.domains.length) return { ...kw, source: 'keywords' };

  const local = await localRoute(text, opts.localChat);
  if (local) {
    if (!local.domains.length) local.domains = kw.domains;
    if (local.kind === 'chat' && kw.kind === 'task' && kw.domains.length) {
      return { ...kw, source: 'keywords-override', reason: local.reason };
    }
    return local;
  }
  return kw;
}

// Which tool names belong to the routed domains (+ always-available core).
function toolsForDomains(domainMap, domains) {
  const names = new Set();
  for (const d of domains) for (const n of domainMap[d] || []) names.add(n);
  for (const n of domainMap.core || []) names.add(n);
  return [...names];
}

module.exports = { route, keywordRoute, localRoute, toolsForDomains, DOMAIN_RULES };
