// scripts/google-oauth.js â€” one-time Gmail + Calendar authorization.
// Installed-app OAuth (loopback). Writes brain/connectors/google.json with a
// refresh token; Lila then refreshes access tokens herself. Nothing is sent.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createHash, randomBytes } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const BRAIN = process.env.LILA_BRAIN_DIR || path.join(ROOT, 'desktop', 'brain');
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/userinfo.email',
];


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
  const { loadSecrets } = require('../desktop/vault');
  const vault = loadSecrets();
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
    if (!process.env[key] && vault[key]) process.env[key] = vault[key];
  }
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.log('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.');
    console.log('Create an OAuth client (type: Desktop app) at https://console.cloud.google.com/apis/credentials,');
    console.log('enable the Gmail API and Google Calendar API, then put both values in the desktop app vault:');
    console.log('Use credentials from a Google OAuth Desktop client. Do not paste the secret into chat.');
    process.exit(2);
  }

  const expectedEmail = String(process.env.LILA_GOOGLE_EXPECTED_EMAIL || '').trim().toLowerCase();
  if (!/^[^\s<>@]+@gmail\.com$/.test(expectedEmail)) {
    throw new Error('Set LILA_GOOGLE_EXPECTED_EMAIL to the personal Gmail account you intend to use.');
  }
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let redirect;
  const code = await new Promise((resolve, reject) => {
    let timer;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || u.pathname !== '/callback' || u.searchParams.get('state') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OAuth callback.');
        return;
      }
      const c = u.searchParams.get('code');
      res.writeHead(c ? 200 : 400, { 'Content-Type': 'text/plain' })
        .end(c ? 'Google replied. Return to Lilaâ€™s terminal to see the result.' : 'Google access was not granted.');
      clearTimeout(timer);
      srv.close();
      if (c && !u.searchParams.get('error')) resolve(c);
      else reject(new Error('Google access was not granted.'));
    });
    srv.once('error', (err) => { clearTimeout(timer); reject(err); });
    srv.listen(0, '127.0.0.1', () => {
      redirect = 'http://127.0.0.1:' + srv.address().port + '/callback';
      const params = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: 'code',
        scope: SCOPES.join(' '), access_type: 'offline', prompt: 'select_account consent',
        login_hint: expectedEmail, state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      console.log('Open in your regular browser (this link expires in five minutes):\nhttps://accounts.google.com/o/oauth2/v2/auth?' + params);
      timer = setTimeout(() => { srv.close(); reject(new Error('Timed out waiting for Google sign-in.')); }, 300000);
    });
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, code_verifier: verifier, grant_type: 'authorization_code' }).toString(),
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

  if (!email || email.trim().toLowerCase() !== expectedEmail) {
    throw new Error('The signed-in account did not match your selected Gmail. Nothing was saved.');
  }
  const scopes = String(tok.scope || '').split(/\s+/).filter(Boolean);
  if (SCOPES.some(scope => !scopes.includes(scope))) {
    throw new Error('Google returned a different set of permissions than requested. Nothing was saved.');
  }

  fs.mkdirSync(path.join(BRAIN, 'connectors'), { recursive: true });
  fs.writeFileSync(path.join(BRAIN, 'connectors', 'google.json'), JSON.stringify({
    email,
    refresh_token: tok.refresh_token,
    access_token: tok.access_token,
    expiry: Date.now() + (tok.expires_in || 3600) * 1000,
    scopes,
  }, null, 2));
  console.log(`\nAuthorized ${email || 'google account'}. Lila can now read Gmail and Calendar, and draft replies.`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });

