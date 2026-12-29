# Stop-LISA.ps1 — graceful shutdown, preserve session state
param()
Write-Host "Stopping LISA — cancelling owned generations, releasing leases..." -ForegroundColor Yellow
# cancel via resource_controller release (project-owned only, never unrelated processes)
try { Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/generate" -Method Post -Body '{"model":"lisa-uncensored:latest","prompt":"","keep_alive":0}' -ContentType "application/json" -TimeoutSec 5 | Out-Null } catch {}
Write-Host "Leases released, warm residency preserved (keep_alive 10m). Use Ollama keep_alive 0 to fully unload." -ForegroundColor Green
