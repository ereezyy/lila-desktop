// vault.js — load secrets from DPAPI-encrypted brain/vault.json via PowerShell.
// Values are decrypted in-memory for the current Windows user only. Never logged.
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

function loadSecrets() {
  const vaultFile = path.join(__dirname, 'brain', 'vault.json');
  if (!fs.existsSync(vaultFile)) return {};
  try {
    const script = path.join(__dirname, '..', 'scripts', 'vault.ps1');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Decrypt'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true }
    ).trim();
    if (!out || out === '{}') return {};
    return JSON.parse(out);
  } catch (e) {
    console.error('[vault] failed to decrypt secrets:', e.message);
    return {};
  }
}

module.exports = { loadSecrets };
