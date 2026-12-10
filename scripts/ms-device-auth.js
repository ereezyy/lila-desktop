// scripts/ms-device-auth.js — Microsoft 365 device-code authorization.
// Public client flow: no secret needed, you sign in on any browser and the app
// polls. Writes brain/connectors/microsoft.json for Outlook + Calendar.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BRAIN = process.env.LILA_BRAIN_DIR || path.join(ROOT, 'desktop', 'brain');
const SCOPES = 'offline_access openid profile email Mail.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite';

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

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  loadEnv();
  const clientId = process.env.MS_CLIENT_ID;
  if (!clientId) {
    console.log('Missing MS_CLIENT_ID.');
    console.log('Register an app in Entra ID (Accounts in any org + personal, allow public client flows),');
    console.log('then store the application (client) id: scripts/vault.ps1 -Set MS_CLIENT_ID');
    process.exit(2);
  }
  const base = 'https://login.microsoftonline.com/common/oauth2/v2.0';
  const dc = await (await fetch(`${base}/devicecode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, scope: SCOPES }).toString(),
  })).json();
  if (!dc.device_code) { console.error('device code request failed:', dc.error_description || dc.error); process.exit(1); }

  console.log(`\nGo to ${dc.verification_uri} and enter code: ${dc.user_code}\n`);

  let tok = null;
  const deadline = Date.now() + (dc.expires_in || 900) * 1000;
  while (Date.now() < deadline) {
    await sleep((dc.interval || 5) * 1000);
    const r = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: dc.device_code }).toString(),
    });
    const body = await r.json();
    if (body.access_token) { tok = body; break; }
    if (body.error && !/authorization_pending|slow_down/.test(body.error)) {
      console.error('authorization failed:', body.error, body.error_description || '');
      process.exit(1);
    }
  }
  if (!tok) { console.error('timed out waiting for sign-in'); process.exit(1); }

  let email = null;
  try {
    const me = await (await fetch('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: `Bearer ${tok.access_token}` } })).json();
    email = me.mail || me.userPrincipalName || null;
  } catch (_) {}

  fs.mkdirSync(path.join(BRAIN, 'connectors'), { recursive: true });
  fs.writeFileSync(path.join(BRAIN, 'connectors', 'microsoft.json'), JSON.stringify({
    email,
    refresh_token: tok.refresh_token,
    access_token: tok.access_token,
    expiry: Date.now() + (tok.expires_in || 3600) * 1000,
    scopes: SCOPES.split(' '),
  }, null, 2));
  console.log(`\nAuthorized ${email || 'microsoft account'}. Outlook and Microsoft 365 calendar are available.`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
