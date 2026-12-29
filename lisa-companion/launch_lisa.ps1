<#
  launch_lisa.ps1 — one-command launcher for the LISA voice runtime.

  What it does:
    1. Clears PYTHONPATH (and PYTHONHOME) so a polluted inherited environment
       cannot shadow the venv's packages.
    2. Verifies the venv, Ollama, and the lisa-uncensored model.
    3. Warms lisa-uncensored:latest @ num_ctx 4096 with a one-token keep_alive
       chat (keep_alive "10m") so the 18.7GB model is resident before the mic
       turns on — avoiding a ~16s cold reload mid-turn.
    4. Starts run_lisa.py with the venv python.

  Exact command to run (from the project root):
      powershell -ExecutionPolicy Bypass -File .\launch_lisa.ps1
  or, from a git-bash shell:
      powershell.exe -ExecutionPolicy Bypass -File launch_lisa.ps1

  Optional switches:
      -PushToTalk   diagnostic text loop instead of the mic
      -NoAEC        disable echo cancellation (isolated acoustic measurement)
      -SkipWarm     skip the warm-up request (runtime still keeps it warm)
#>
param(
    [switch]$PushToTalk,
    [switch]$NoAEC,
    [switch]$SkipWarm
)
$ErrorActionPreference = "Stop"

# Resolve the project root from this script's location (relocatable).
$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }
$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$Runtime = Join-Path $Root "run_lisa.py"

# 1. Clear PYTHONPATH / PYTHONHOME so the venv is authoritative.
Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue
Remove-Item Env:\PYTHONHOME  -ErrorAction SilentlyContinue
$env:PYTHONPATH = ""

# Normalize the Ollama endpoint (env override allowed, local-only default).
$OllamaHost = if ($env:OLLAMA_HOST) { $env:OLLAMA_HOST } else { "http://127.0.0.1:11434" }
$OllamaHost = $OllamaHost -replace '@url:', '' -replace '`', ''
$OllamaHost = $OllamaHost.Trim()
$OllamaHost = $OllamaHost -replace '0\.0\.0\.0', '127.0.0.1'
if (-not $OllamaHost.StartsWith('http')) { $OllamaHost = "http://$OllamaHost" }
$env:OLLAMA_HOST = $OllamaHost

Write-Host "== LISA launch ==" -ForegroundColor Cyan

# 2. Dependency + endpoint checks (fail fast, no cloud).
if (-not (Test-Path $VenvPython)) {
    Write-Error "venv missing: $VenvPython"
    exit 1
}
& $VenvPython -c "import httpx, psutil, sounddevice, soundfile" 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Error "venv deps missing - run 'uv sync' in $Root"
    exit 1
}
try {
    $v = Invoke-RestMethod "$OllamaHost/api/version" -TimeoutSec 5
    Write-Host "Ollama $($v.version) @ $OllamaHost" -ForegroundColor Green
} catch {
    Write-Error "Ollama not reachable at $OllamaHost"
    exit 1
}
$tags = Invoke-RestMethod "$OllamaHost/api/tags" -TimeoutSec 15
$lisa = $tags.models | Where-Object { $_.name -eq "lisa-uncensored:latest" } | Select-Object -First 1
if (-not $lisa) {
    Write-Error "lisa-uncensored:latest not found in /api/tags — no model substitution allowed."
    exit 1
}
$sizeGB = [math]::Round([double]$lisa.size / 1073741824, 1)
Write-Host "Model: lisa-uncensored:latest ($sizeGB GB)" -ForegroundColor Green

# 3. Warm the model (one-token keep_alive chat).
if (-not $SkipWarm) {
    Write-Host "Warming lisa-uncensored:latest @ num_ctx 4096 (keep_alive 10m)..." -ForegroundColor Yellow
    $warmBody = @{
        model      = "lisa-uncensored:latest"
        messages   = @(@{ role = "user"; content = "hi" })
        stream     = $false
        think      = $false
        keep_alive = "10m"
        options    = @{ num_ctx = 4096; num_predict = 1 }
    } | ConvertTo-Json -Depth 5
    try {
        $warm = Invoke-RestMethod -Uri "$OllamaHost/api/chat" -Method Post -Body $warmBody -ContentType "application/json" -TimeoutSec 180
        Write-Host "Warm residency ready: '$($warm.message.content)'" -ForegroundColor Green
    } catch {
        Write-Warning "Warm-up failed ($_) — the runtime retries + keeps the model warm, continuing."
    }
}

# 4. Start the runtime.
$env:LISA_PTT    = if ($PushToTalk) { "1" } else { "0" }
$env:LISA_NO_AEC = if ($NoAEC)     { "1" } else { "0" }

Write-Host ""
Write-Host "Starting LISA voice runtime (continuous listening, interruptible)" -ForegroundColor Green
if ($PushToTalk)     { Write-Host "Mode: PUSH-TO-TALK" -ForegroundColor Yellow }
elseif ($NoAEC)      { Write-Host "Mode: AEC disabled"  -ForegroundColor Yellow }
else                 { Write-Host "Mode: full-duplex + NLMS AEC" -ForegroundColor Green }
Write-Host "Say 'Hey Lisa, can you hear me?' - Ctrl+C to stop" -ForegroundColor Cyan

& $VenvPython $Runtime
exit $LASTEXITCODE
