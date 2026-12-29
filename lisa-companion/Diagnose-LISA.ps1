param()
$Root=$PSScriptRoot; $VenvPython="$Root/.venv/Scripts/python.exe"
Write-Host "== Diagnose LISA ==" -ForegroundColor Cyan
& $VenvPython "$Root/tools/monitor_resources.py"
nvidia-smi --query-gpu=memory.used,memory.free,utilization.gpu,temperature.gpu --format=csv
ollama list
curl -s http://127.0.0.1:11434/api/ps | python -m json.tool
