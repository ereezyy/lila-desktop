param([switch]$Diagnostics,[switch]$PushToTalk,[switch]$NoAEC)
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$VenvPython = "$Root/.venv/Scripts/python.exe"
$Runtime = "$Root/run_lisa.py"
# Set PYTHONPATH early (before the dep-check below) so a polluted inherited
# PYTHONPATH (e.g. a Hermes-sandbox 3.14 site-packages) can't shadow the venv's
# numpy and make `import sounddevice` fail spuriously.
$env:PYTHONPATH = "$Root;$Root/src"
if ($env:OLLAMA_HOST) { $env:OLLAMA_HOST = $env:OLLAMA_HOST.Replace('@url:','').Replace('`','').Trim().Replace('0.0.0.0','127.0.0.1') }
if (-not $env:OLLAMA_HOST) { $env:OLLAMA_HOST = "http://127.0.0.1:11434" }
$OllamaHost = $env:OLLAMA_HOST
Write-Host "== LISA Launch - checking dependencies ==" -ForegroundColor Cyan
if (-not (Test-Path $VenvPython)) { Write-Error "venv missing: $VenvPython"; exit 1 }
& $VenvPython -c "import httpx, psutil, sounddevice, soundfile" 2>$null
if ($LASTEXITCODE -ne 0) { Write-Error "venv deps missing - run uv sync"; exit 1 }
try {
  $v = Invoke-RestMethod "$OllamaHost/api/version" -TimeoutSec 5
  Write-Host "Ollama $($v.version) @ $OllamaHost" -ForegroundColor Green
} catch { Write-Error "Ollama not reachable at $OllamaHost"; exit 1 }
$models = (Invoke-RestMethod "$OllamaHost/api/tags" -TimeoutSec 10).models | Where-Object { $_.name -like "lisa-uncensored*" }
if (-not $models) { Write-Error "lisa-uncensored:latest not in /api/tags"; exit 1 }
Write-Host "Model: $($models[0].name) $($models[0].digest.Substring(0,12))" -ForegroundColor Green
$freeVRAM = (nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
if ($freeVRAM -and [int]$freeVRAM -lt 1500) { Write-Warning "VRAM free ${freeVRAM}MB < 1500MB headroom" }
Write-Host "Devices: MIC WASAPI 1 (Logi C270 @ 44.1kHz) / SPEAKER WASAPI 12 - explicit, not default" -ForegroundColor Cyan
& $VenvPython -c "import sounddevice as sd; print('MIC: ' + sd.query_devices(1)['name']); print('SPEAKER: ' + sd.query_devices(12)['name'])"
Write-Host "Warming lisa-uncensored 4096 think=false (keep_alive 10m)..." -ForegroundColor Yellow
$warm = @{model="lisa-uncensored:latest"; messages=@(@{role="user"; content="hi"}); stream=$false; think=$false; keep_alive="10m"; options=@{num_ctx=4096; num_predict=1}} | ConvertTo-Json -Depth 4
try { Invoke-RestMethod -Uri "$OllamaHost/api/chat" -Method Post -Body $warm -ContentType "application/json" -TimeoutSec 60 | Out-Null; Write-Host "Warm residency locked (4K)" -ForegroundColor Green } catch { Write-Warning "Warm failed: $_" }
if ($Diagnostics) {
  $env:PYTHONPATH = "$Root;$Root/src"
  & $VenvPython "$Root/tools/monitor_resources.py"
  & $VenvPython "$Root/tools/bench_ollama.py" --profiles "$Root/config/benchmark_profiles.toml" --reps 1
  exit 0
}
Write-Host ""
Write-Host "Starting LISA voice runtime - continuous listening, interruptible" -ForegroundColor Green
if ($PushToTalk) { Write-Host "Mode: PUSH-TO-TALK (SPACE to talk) - AEC bypassed" -ForegroundColor Yellow }
elseif ($NoAEC) { Write-Host "Mode: AEC disabled - mic muted during playback" -ForegroundColor Yellow }
else { Write-Host "Mode: Full-duplex with WebRTC AEC (playback ref)" -ForegroundColor Green }
Write-Host "Say 'Hey Lisa, can you hear me?' - Ctrl+C to stop" -ForegroundColor Cyan
$env:PYTHONPATH = "$Root;$Root/src"
$env:LISA_PTT = if ($PushToTalk) {"1"} else {"0"}
$env:LISA_NO_AEC = if ($NoAEC) {"1"} else {"0"}
& $VenvPython $Runtime
if ($LASTEXITCODE -ne 0) { Write-Error "Runtime exit $LASTEXITCODE - see logs. Diagnostics: .\Diagnose-LISA.ps1" }
