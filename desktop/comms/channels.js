// comms/channels.js — where a brief can go. Every channel is optional, reports
// its own health, and fails soft: a dead channel never loses the brief, it just
// shows up as `error` on the delivery record.
const fs = require('fs');
const path = require('path');

function truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function makeChannels({ env = process.env, brainDir, fetchImpl = fetch, desktopSend = null }) {
  const briefsDir = path.join(brainDir, 'briefs');

  const channels = [
    {
      id: 'desktop',
      label: 'Desktop window',
      status: () => (desktopSend ? { status: 'verified', note: 'in-app inbox' } : { status: 'unavailable', note: 'no renderer attached' }),
      send: async (brief) => {
        if (!desktopSend) return { ok: false, error: 'no renderer attached' };
        desktopSend(brief);
        return { ok: true };
      },
    },
    {
      id: 'file',
      label: 'Local brief archive',
      status: () => ({ status: 'verified', note: briefsDir }),
      send: async (brief) => {
        fs.mkdirSync(briefsDir, { recursive: true });
        const day = new Date(brief.at).toISOString().slice(0, 10);
        fs.appendFileSync(path.join(briefsDir, `${day}.ndjson`), JSON.stringify({ id: brief.id, runId: brief.runId, status: brief.status, at: brief.at, text: brief.text }) + '\n');
        fs.writeFileSync(path.join(briefsDir, 'latest.md'), `# ${brief.goal}\n\n_${new Date(brief.at).toISOString()} · ${brief.status}${brief.scope !== 'unscoped' ? ` · ${brief.scope}` : ''}_\n\n${brief.text}\n`);
        return { ok: true, path: path.join(briefsDir, 'latest.md') };
      },
    },
    {
      id: 'telegram',
      label: 'Telegram',
      status: () => (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
        ? { status: 'verified', account: `chat ${String(env.TELEGRAM_CHAT_ID).slice(0, 4)}…` }
        : { status: 'pending_access', note: 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set' }),
      send: async (brief) => {
        if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { ok: false, error: 'telegram not configured' };
        const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: truncate(brief.text, 3900), disable_web_page_preview: 'true' }),
        });
        const body = await res.json().catch(() => ({}));
        return body && body.ok ? { ok: true, message_id: body.result && body.result.message_id } : { ok: false, error: (body && body.description) || `http ${res.status}` };
      },
    },
    {
      id: 'sms',
      label: 'SMS (Twilio)',
      status: () => (env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM && env.TWILIO_TO
        ? { status: 'verified', account: `…${String(env.TWILIO_TO).slice(-4)}` }
        : { status: 'pending_access', note: 'Twilio not configured' }),
      send: async (brief) => {
        if (!env.TWILIO_SID || !env.TWILIO_TOKEN || !env.TWILIO_FROM || !env.TWILIO_TO) return { ok: false, error: 'twilio not configured' };
        const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_SID}/Messages.json`, {
          method: 'POST',
          headers: {
            Authorization: 'Basic ' + Buffer.from(`${env.TWILIO_SID}:${env.TWILIO_TOKEN}`).toString('base64'),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ To: env.TWILIO_TO, From: env.TWILIO_FROM, Body: truncate(brief.text, 600) }).toString(),
        });
        const body = await res.json().catch(() => ({}));
        return res.ok ? { ok: true, sid: body.sid } : { ok: false, error: body.message || `http ${res.status}` };
      },
    },
  ];

  return {
    channels,
    board: () => channels.map(c => {
      let s; try { s = c.status(); } catch (e) { s = { status: 'error', note: e.message }; }
      return { id: c.id, label: c.label, ...s };
    }),
    deliverable: () => channels.filter(c => {
      try { return c.status().status === 'verified'; } catch { return false; }
    }),
  };
}

module.exports = { makeChannels, truncate };
