# Runs the relay (orca-relay run, which reads relay.toml and .env from the repo root) and
# restarts it when it exits, with backoff:
# 5 s, doubling up to 60 s, back to 5 s once a run stayed up for 5 minutes. Each restart is
# logged to data/logs/relay-restarts.log.
#
# The relay runs in the foreground of this console, so closing the terminal (or Ctrl+C)
# ends both this loop and the relay: nothing is left behind.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logs = Join-Path $root 'data\logs'
New-Item -ItemType Directory -Force $logs | Out-Null
$logFile = Join-Path $logs 'relay-restarts.log'

$minDelay = 5
$maxDelay = 60
$healthySeconds = 300
$delay = $minDelay

$relay = @('bin\orca-relay.exe', 'target\release\orca-relay.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $relay) { $relay = 'orca-relay' }

function Write-Restart([string]$message) {
  $line = "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $message"
  Write-Host $line
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

while ($true) {
  $started = Get-Date
  & $relay run
  $code = $LASTEXITCODE
  $ran = [int]((Get-Date) - $started).TotalSeconds

  if ($ran -ge $healthySeconds) { $delay = $minDelay }
  Write-Restart "relay exited (code $code) after $ran s; restarting in $delay s"
  Start-Sleep -Seconds $delay
  $delay = [Math]::Min($delay * 2, $maxDelay)
}
