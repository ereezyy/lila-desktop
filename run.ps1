#requires -Version 5
<#
  run.ps1 — ONE entrypoint for Lila.

    powershell -ExecutionPolicy Bypass -File .\run.ps1 -Check       # health report, starts nothing
    powershell -ExecutionPolicy Bypass -File .\run.ps1 -Bootstrap   # rebuild venv + python deps
    powershell -ExecutionPolicy Bypass -File .\run.ps1              # start voice runtime + desktop shell

  Everything resolves from $PSScriptRoot, so moving the folder no longer breaks it.
#>
param([switch]$Check, [switch]$Bootstrap, [switch]$NoDesktop, [switch]$DesktopOnly)

$ErrorActionPreference = "Continue"
$Root    = $PSScriptRoot
$Runtime = Join-Path $Root "lisa-companion"
$Desktop = Join-Path $Root "desktop"
$VenvPy  = Join-Path $Runtime ".venv\Scripts\python.exe"
$Models  = Join-Path $Runtime "models"
$OllamaRaw = if ($env:OLLAMA_HOST) { $env:OLLAMA_HOST } else { "127.0.0.1:11434" }
$Ollama    = ($OllamaRaw -replace '@url:','').Trim()
$Ollama    = $Ollama.Replace('0.0.0.0','127.0.0.1')
if ($Ollama -notmatch '^https?://') { $Ollama = "http://$Ollama" }
if ($Ollama -notmatch ':\d+$')       { $Ollama = "$($Ollama):11434" }
$Model   = "lisa-uncensored:latest"

function Step($name, $ok, $detail) {
    $tag = if ($ok) { "OK  " } else { "FAIL" }
    $col = if ($ok) { "Green" } else { "Red" }
    Write-Host ("[{0}] {1,-22} {2}" -f $tag, $name, $detail) -ForegroundColor $col
}

function Get-Health {
    $r = [ordered]@{}
    $r["root"]        = (Test-Path $Root) -and (Test-Path $Runtime) -and (Test-Path $Desktop)
    $r["venv"]        = Test-Path $VenvPy
    $r["pyproject"]   = Test-Path (Join-Path $Runtime "pyproject.toml")
    $r["asr_model"]   = Test-Path (Join-Path $Models "sherpa\sherpa-onnx-streaming-zipformer-en-20M-2023-02-17\tokens.txt")
    $r["tts_model"]   = Test-Path (Join-Path $Models "kokoro\kokoro-v1.0.onnx")
    $r["kim_vrm"]     = Test-Path (Join-Path $Desktop "models\kim.vrm")
    $r["desktop_npm"] = Test-Path (Join-Path $Desktop "node_modules")
    $ollamaOk = $false; $modelOk = $false; $ov = ""
    try {
        $v = Invoke-RestMethod "$Ollama/api/version" -TimeoutSec 4
        $ollamaOk = $true; $ov = $v.version
        $tags = (Invoke-RestMethod "$Ollama/api/tags" -TimeoutSec 6).models
        $modelOk = [bool]($tags | Where-Object { $_.name -like ($Model -replace ':.*','') + "*" })
    } catch { $ov = "unreachable at $Ollama" }
    $r["ollama"] = $ollamaOk
    $r["model"]  = $modelOk
    $r["_ollama_version"] = $ov
    return $r
}

if ($Bootstrap) {
    Write-Host "== bootstrap: venv + python deps ==" -ForegroundColor Cyan
    $py = Get-Command py -ErrorAction SilentlyContinue
    if (-not $py) { $py = Get-Command python -ErrorAction SilentlyContinue }
    if (-not $py) { Write-Host "no python launcher found"; exit 1 }
    Push-Location $Runtime
    & $py.Source -3.12 -m venv .venv
    if (Test-Path $VenvPy) {
        & $VenvPy -m pip install --upgrade pip
        & $VenvPy -m pip install -e .
    } else { Write-Host "venv creation failed" -ForegroundColor Red; Pop-Location; exit 1 }
    Pop-Location
    if (Test-Path (Join-Path $Desktop "package.json")) {
        Write-Host "-- npm ci in desktop (pulls electron) --" -ForegroundColor Cyan
        Push-Location $Desktop; npm ci; Pop-Location
    }
    Write-Host "bootstrap done" -ForegroundColor Green
}

$h = Get-Health
Write-Host "== Lila health ==" -ForegroundColor Cyan
Step "tree"           $h.root        "lila/ (desktop + lisa-companion)"
Step "python venv"    $h.venv        $(if ($h.venv) { ".venv\Scripts\python.exe" } else { "MISSING - run .\run.ps1 -Bootstrap" })
Step "asr model"      $h.asr_model   "sherpa zipformer en 20M"
Step "tts model"      $h.tts_model   "kokoro-v1.0.onnx"
Step "kim avatar"     $h.kim_vrm     "desktop/models/kim.vrm"
Step "ollama"         $h.ollama      $h["_ollama_version"]
Step "llm model"      $h.model       $Model
Step "desktop deps"   $h.desktop_npm "desktop/node_modules (npm ci)"

$hardFail = (-not $h.venv) -or (-not $h.ollama) -or (-not $h.asr_model) -or (-not $h.kim_vrm)
if ($Check) {
    if ($hardFail) { exit 2 } else { exit 0 }
}

if ($hardFail) {
    Write-Host "`nnot starting: fix the FAIL lines above (.\run.ps1 -Bootstrap for the venv)." -ForegroundColor Yellow
    exit 2
}

if (-not $DesktopOnly) {
    Write-Host "`n== starting voice runtime (lisa-companion) ==" -ForegroundColor Cyan
    $launcher = Join-Path $Runtime "Launch-LISA.ps1"
    if (Test-Path $launcher) {
        Start-Process powershell -ArgumentList "-NoProfile","-ExecutionPolicy","Bypass","-File",$launcher -WorkingDirectory $Runtime
        Start-Sleep -Seconds 3
    } else { Write-Host "Launch-LISA.ps1 not found" -ForegroundColor Yellow }
}

if (-not $NoDesktop) {
    Write-Host "== starting desktop shell (electron) ==" -ForegroundColor Cyan
    Push-Location $Desktop
    Start-Process npm -ArgumentList "start" -WorkingDirectory $Desktop
    Pop-Location
}

Write-Host "`nup. ctrl+shift+K quits the desktop shell." -ForegroundColor Green
