// comms/inbound.js â€” opt-in inbound replies over Telegram.
// Long-polls getUpdates and maps text commands to comms decisions, so
// approving/denying works from the phone instead of only the desktop inbox.
// Outbound lives in comms/channels.js; this is the inbound half.
const DEFAULT_INTERVAL = 4000;

function parseCommand(text) {
  const t = String(text == null ? '' : text).trim();
  if (t.charAt(0) !== '/') return null;
  const parts = t.slice(1).split(' ').filter(Boolean);
  if (parts.length < 2) return null;
  const verb = parts[0].toLowerCase();
  if (['approve', 'deny', 'allow', 'block'].indexOf(verb) === -1) return null;
  const action = (verb === 'approve' || verb === 'allow') ? 'approve' : 'deny';
  return { action, id: parts[1] };
}

function makeInbound({ env, comms, audit = () => {}, fetchImpl = fetch, log = () => {} }) {
  const token = env.TELEGRAM_BOT_TOKEN;
  let running = false;
  let timer = null;
  let offset = 0;
  let lastError = null;
  let handled = 0;

  const api = token ? 'https://api.telegram.org/bot' + token : '';

  async function sendText(chatId, text) {
    if (!token) return { ok: false, error: 'no telegram token' };
    const res = await fetchImpl(api + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 3800) }),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: !!(res.ok && body.ok), error: body.description };
  }

  async function handleUpdate(update) {
    const msg = update && update.message;
    if (!msg || !msg.text) return;
    const text = String(msg.text).trim();
    const chatId = msg.chat && msg.chat.id;
    if (!chatId) return;
    const cmd = parseCommand(text);
    if (!cmd) return;

    const res = await comms.decide(cmd.id, cmd.action);
    handled++;
    audit('inbound_decision', { channel: 'telegram', action: cmd.action, itemId: cmd.id, ok: !!res.ok, status: res.item && res.item.status });
    let reply;
    if (res.ok && res.alreadyDecided) reply = 'Already decided (' + (res.status || 'ok') + ').';
    else if (res.ok) reply = (cmd.action === 'approve' ? 'Approved' : 'Denied') + ' ' + cmd.id + '.';
    else reply = 'Could not ' + cmd.action + ' ' + cmd.id + ': ' + (res.error || 'unknown') + '.';
    await sendText(chatId, reply).catch(() => {});
  }

  async function pollOnce() {
    if (!token) return;
    const res = await fetchImpl(api + '/getUpdates?timeout=25&offset=' + offset, { method: 'GET' });
    const body = await res.json().catch(() => ({}));
    if (!body.ok) { lastError = body.description || 'getUpdates failed'; return; }
    for (const u of body.result || []) {
      offset = Math.max(offset, u.update_id + 1);
      try { await handleUpdate(u); } catch (e) { lastError = e.message; }
    }
    lastError = null;
  }

  async function loop() {
    if (!running) return;
    try { await pollOnce(); } catch (e) { lastError = e.message; }
    timer = setTimeout(loop, DEFAULT_INTERVAL);
  }

  function start(intervalMs = DEFAULT_INTERVAL) {
    if (running || !token) return false;
    running = true;
    loop();
    return true;
  }

  function stop() {
    running = false;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function status() {
    return { id: 'telegram-inbound', enabled: running, configured: !!token, handled, lastError };
  }

  return { start, stop, status, pollOnce };
}

module.exports = { makeInbound, parseCommand };