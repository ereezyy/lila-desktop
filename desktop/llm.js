// llm.js — model adapters for the agent loop.
// Native structured tool calls when the model supports them; otherwise plain
// text, where the orchestrator's JSON action protocol takes over.
function makeVeniceLLM({ apiKey, model, endpoint = 'https://api.venice.ai/api/v1/chat/completions', fetchImpl = fetch }) {
  return async function llm(messages, { tools, maxTokens = 900, temperature = 0.35, signal } = {}) {
    const call = async (withTools) => {
      const body = { model, messages, max_tokens: maxTokens, temperature };
      if (withTools && tools && tools.length) {
        body.tools = tools;
        body.tool_choice = 'auto';
        body.parallel_tool_calls = true;
      }
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const text = await res.text();
        const err = new Error(`venice ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    };

    let data;
    try {
      data = await call(!!(tools && tools.length));
    } catch (e) {
      // model or endpoint rejected the tools payload -> fall back to text mode
      if (tools && tools.length && e.status && e.status >= 400 && e.status < 500) data = await call(false);
      else throw e;
    }
    const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map(tc => ({ name: tc.function && tc.function.name, args: (() => { try { return JSON.parse(tc.function.arguments || '{}'); } catch { return {}; } })() }))
      : null;
    return { text: (msg.content || '').trim(), toolCalls: toolCalls && toolCalls.length ? toolCalls : null, raw: msg };
  };
}

// Local model (Ollama) adapter. No native tools — the JSON action protocol in
// the system prompt is what makes this work offline.
function makeOllamaLLM({ url = process.env.OLLAMA_URL || 'http://127.0.0.1:11434', model, fetchImpl = fetch } = {}) {
  return async function llm(messages, { maxTokens = 900, temperature = 0.2 } = {}) {
    const res = await fetchImpl(`${url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: false, options: { num_predict: maxTokens, temperature } }),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return { text: ((data.message && data.message.content) || '').trim(), toolCalls: null };
  };
}

module.exports = { makeVeniceLLM, makeOllamaLLM };
