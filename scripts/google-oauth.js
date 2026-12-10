// scripts/google-oauth.js — one-time Gmail + Calendar authorization.
// Installed-app OAuth (loopback). Writes brain/connectors/google.json with a
// refresh token; Lila then refreshes access tokens herself. Nothing is sent.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BRAIN = process.env.LILA_BRAIN_DIR || path.join(ROOT, 'desktop', 'brain');
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/userinfo.email',
];
const PORT = 53682;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;

function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i > 0 && !process.env[s.slice(0, i).trim()]) process.env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
}

async function main() {
  loadEnv();
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.log('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.');
    console.log('Create an OAuth client (type: Desktop app) at https://console.cloud.google.com/apis/credentials,');
    console.log('enable the Gmail API and Google Calendar API, then put both values in the desktop app vault:');
    console.log('  scripts/vault.ps1 -Set GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET');
    process.exit(2);
  }

  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
  }).toString();

  console.log('\nOpen this URL and approve access:\n\n' + authUrl + '\n');
  exec(`cmd /c start "" "${authUrl}"`, () => {});

  const code = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, REDIRECT);
      if (u.pathname !== '/callback') { res.end('waiting'); return; }
      const c = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.end(err ? `error: ${err}` : 'Authorized. You can close this tab.');
      srv.close();
      if (err) reject(new Error(err)); else resolve(c);
    });
    srv.listen(PORT, '127.0.0.1');
    setTimeout(() => { srv.close(); reject(new Error('timed out waiting for the browser callback')); }, 300000);
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: REDIRECT, grant_type: 'authorization_code' }).toString(),
  });
  const tok = await tokenRes.json();
  if (!tokenRes.ok || !tok.refresh_token) {
    console.error('Token exchange failed:', tok.error || tokenRes.status, tok.error_description || '');
    process.exit(1);
  }

  let email = null;
  try {
    const ui = await (await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${tok.access_token}` } })).json();
    email = ui.email || null;
  } catch (_) {}

  fs.mkdirSync(path.join(BRAIN, 'connectors'), { recursive: true });
  fs.writeFileSync(path.join(BRAIN, 'connectors', 'google.json'), JSON.stringify({
    email,
    refresh_token: tok.refresh_token,
    access_token: tok.access_token,
    expiry: Date.now() + (tok.expires_in || 3600) * 1000,
    scopes: SCOPES,
  }, null, 2));
  console.log(`\nAuthorized ${email || 'google account'}. Lila can now read Gmail and Calendar, and draft replies.`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
