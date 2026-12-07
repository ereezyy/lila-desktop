# vault.ps1 — DPAPI encrypt/decrypt for Kim's secrets (Windows CurrentUser scope).
# -Encrypt : read .env, DPAPI-encrypt secret values -> desktop\brain\vault.json, strip secrets from .env
# -Decrypt : read desktop\brain\vault.json, output decrypted JSON to stdout (for the Node runtime)
param([switch]$Encrypt, [switch]$Decrypt)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$root = Split-Path $PSScriptRoot -Parent          # lila/  (scripts\ lives under lila\scripts)
$envFile = Join-Path $root '.env'
$vaultFile = Join-Path $root 'desktop\brain\vault.json'

# Keys whose VALUES are secrets (DPAPI-encrypted). Everything else stays in .env as plain config.
$secretKeys = @(
  'DEEPGRAM_API_KEY','FAL_KEY','OPENCLAW_GATEWAY_TOKEN','TAVILY_API_KEY',
  'TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID','TWILIO_FROM','TWILIO_SID','TWILIO_TO','TWILIO_TOKEN',
  'VENICE_API_KEY'
)

function Protect-Value([string]$plain) {
  $b = [System.Text.Encoding]::UTF8.GetBytes($plain)
  $e = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Convert]::ToBase64String($e)
}
function Unprotect-Value([string]$b64) {
  $e = [Convert]::FromBase64String($b64)
  $b = [System.Security.Cryptography.ProtectedData]::Unprotect($e, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [System.Text.Encoding]::UTF8.GetString($b)
}

if ($Encrypt) {
  if (-not (Test-Path $envFile)) { Write-Error '.env not found'; exit 1 }
  $lines = Get-Content $envFile
  $vault = @{}
  $kept = New-Object System.Collections.Generic.List[string]
  $count = 0
  foreach ($line in $lines) {
    $s = $line.Trim()
    if (-not $s -or $s.StartsWith('#')) { $kept.Add($line); continue }
    $i = $s.IndexOf('=')
    if ($i -le 0) { $kept.Add($line); continue }
    $k = $s.Substring(0, $i).Trim()
    $v = $s.Substring($i + 1).Trim()
    if ($secretKeys -contains $k) {
      $vault[$k] = Protect-Value $v
      $count++
    } else {
      $kept.Add($line)
    }
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $vaultFile) | Out-Null
  $vault | ConvertTo-Json | Set-Content -Path $vaultFile -Encoding UTF8
  # rewrite .env WITHOUT secrets (UTF-8, no BOM)
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($envFile, (($kept -join "`r`n") + "`r`n"), $utf8)
  Write-Output ("encrypted $count secrets -> $vaultFile")
}
elseif ($Decrypt) {
  if (-not (Test-Path $vaultFile)) { Write-Output '{}'; exit 0 }
  $vault = Get-Content $vaultFile -Raw | ConvertFrom-Json
  $out = @{}
  foreach ($p in $vault.PSObject.Properties) {
    $out[$p.Name] = Unprotect-Value ([string]$p.Value)
  }
  $out | ConvertTo-Json -Compress
}
else {
  Write-Output 'usage: vault.ps1 -Encrypt | -Decrypt'
}
