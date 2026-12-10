# computer.ps1 — screen capture + mouse/keyboard input for the desktop agent.
# Called by providers/computer.js. No Electron, no native npm modules: pure
# Windows API (P/Invoke to user32) + System.Windows.Forms/.Drawing. Each op
# prints ONE compact JSON line to stdout; the JS provider parses it.
param(
  [Parameter(Mandatory=$true)][string]$Op,
  [int]$X, [int]$Y, [int]$X2, [int]$Y2,
  [string]$Text, [string]$Keys, [string]$Button, [int]$Times,
  [string]$Path, [int]$W, [int]$H, [int]$Amount
)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class NativeInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
}
"@
# Per-process DPI awareness so screen pixels and cursor coordinates agree
# (otherwise a 150% display makes CopyFromScreen and SetCursorPos disagree).
[void][NativeInput]::SetProcessDPIAware()

function Out-Json($obj) { $obj | ConvertTo-Json -Compress }

switch ($Op) {
  'screen_size' {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    Out-Json @{ width = $b.Width; height = $b.Height; left = $b.Left; top = $b.Top }
  }

  'screenshot' {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $x0 = $b.Left; $y0 = $b.Top
    $w = $b.Width; $h = $b.Height
    if ($W -gt 0 -and $H -gt 0) { $w = $W; $h = $H }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x0, $y0, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $g.Dispose()
    $outPath = $Path
    if (-not $outPath) { $outPath = Join-Path $env:TEMP ("shot-" + [DateTime]::Now.Ticks + ".png") }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Out-Json @{ path = $outPath; width = $w; height = $h; bytes = (Get-Item $outPath).Length }
  }

  'move' {
    [void][NativeInput]::SetCursorPos($X, $Y)
    Out-Json @{ moved = @($X, $Y) }
  }

  'click' {
    [void][NativeInput]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 30
    $n = if ($Times -ge 1) { $Times } else { 1 }
    $btn = if ($Button) { $Button.ToLowerInvariant() } else { 'left' }
    for ($i = 0; $i -lt $n; $i++) {
      if ($btn -eq 'right') {
        [NativeInput]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero); [NativeInput]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero)
      } elseif ($btn -eq 'middle') {
        [NativeInput]::mouse_event(0x20,0,0,0,[UIntPtr]::Zero); [NativeInput]::mouse_event(0x40,0,0,0,[UIntPtr]::Zero)
      } else {
        [NativeInput]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [NativeInput]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)
      }
      Start-Sleep -Milliseconds 60
    }
    Out-Json @{ clicked = @($X, $Y); button = $btn; times = $n }
  }

  'drag' {
    [void][NativeInput]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 30
    [NativeInput]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero)
    [NativeInput]::SetCursorPos($X2, $Y2)
    Start-Sleep -Milliseconds 40
    [NativeInput]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)
    Out-Json @{ dragged = @($X, $Y, $X2, $Y2) }
  }

  'scroll' {
    [void][NativeInput]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 20
    # dwData = signed wheel delta; positive scrolls up, negative scrolls down.
    [NativeInput]::mouse_event(0x0800, 0, 0, [uint32]([int64]$Amount -band 0xFFFFFFFF), [UIntPtr]::Zero)
    Out-Json @{ scrolled = $Amount; at = @($X, $Y) }
  }

  'type' {
    $escaped = ''
    foreach ($ch in $Text.ToCharArray()) {
      switch ($ch) {
        '{' { $escaped += '{{}' }
        '}' { $escaped += '{}}' }
        '+' { $escaped += '{+}' }
        '^' { $escaped += '{^}' }
        '%' { $escaped += '{%}' }
        '~' { $escaped += '{~}' }
        '(' { $escaped += '{(}' }
        ')' { $escaped += '{)}' }
        default { $escaped += $ch }
      }
    }
    [System.Windows.Forms.SendKeys]::SendWait($escaped)
    Out-Json @{ typed = $Text.Length }
  }

  'sendkeys' {
    [System.Windows.Forms.SendKeys]::SendWait($Keys)
    Out-Json @{ sent = $Keys }
  }

  default { Out-Json @{ error = "unknown op: $Op" } }
}
