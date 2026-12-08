# Starts wa-bridge in the background (unless RELAY_WHATSAPP_ENABLED is false) and the relay
# inside a visible "Messenger relay" Orca terminal. The relay forwards WhatsApp/Telegram messages
# to the Orca bot's webhook and sends its answers back (scripts/relay-send.ps1). The terminal
# runs scripts/relay-loop.ps1, which restarts the relay when it exits.
#
# Every orca call is bounded: `orca open` is launched without waiting on it (at logon it can
# block while Orca starts), and the runtime is then polled for up to -OrcaTimeoutSeconds.
# Exits 1 when a step fails (build, Orca unreachable, terminal not created), so a Task
# Scheduler task with restart-on-failure tries again. Each phase is logged with a timestamp
# to data/logs/start-relay.log.
#
# -SkipTerminal is a dry run: it checks Orca and the existing terminals but starts nothing
# (no wa-bridge, no terminal).
#
# Register it to run at logon, without a window (conhost --headless), from the repo root:
#
#   $script   = Join-Path (Get-Location) 'scripts\start-relay.ps1'
#   $action   = New-ScheduledTaskAction -Execute 'conhost.exe' `
#                 -Argument "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
#   $trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
#   $trigger.Delay = 'PT1M'
#   $settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
#                 -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
#   Register-ScheduledTask -TaskName 'Orca Messenger Relay' -Action $action -Trigger $trigger -Settings $settings
#
param(
  # How long to wait for Orca's runtime to become reachable.
  [int]$OrcaTimeoutSeconds = 120,
  # Longest a single orca CLI call may take before it is killed.
  [int]$OrcaCallTimeoutSeconds = 20,
  [switch]$SkipTerminal
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logs = Join-Path $root 'data\logs'
New-Item -ItemType Directory -Force $logs | Out-Null
$logFile = Join-Path $logs 'start-relay.log'

function Write-Log([string]$message) {
  $line = "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $message"
  Write-Output $line
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

function Stop-WithError([string]$message) {
  Write-Log "ERROR: $message"
  exit 1
}

function ConvertTo-Arg([string]$value) {
  if ($value -match '[\s"]') { return '"' + ($value -replace '"', '\"') + '"' }
  return $value
}

# Runs orca and returns { Code, Out, TimedOut }; a call still running after the timeout is killed.
function Invoke-Orca([string[]]$OrcaArgs, [int]$TimeoutSeconds = $OrcaCallTimeoutSeconds) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $script:orcaExe
  $psi.Arguments = ($OrcaArgs | ForEach-Object { ConvertTo-Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $process = [Diagnostics.Process]::Start($psi)
  $out = $process.StandardOutput.ReadToEndAsync()
  $null = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    try { $process.Kill() } catch { }
    return [pscustomobject]@{ Code = $null; Out = ''; TimedOut = $true }
  }
  return [pscustomobject]@{ Code = $process.ExitCode; Out = $out.Result; TimedOut = $false }
}

# Runs orca and returns its stdout; exits 1 when it fails or times out.
function Invoke-OrcaChecked([string]$what, [string[]]$OrcaArgs) {
  $result = Invoke-Orca $OrcaArgs
  if ($result.TimedOut) { Stop-WithError "$what timed out after $OrcaCallTimeoutSeconds s" }
  if ($result.Code -ne 0) { Stop-WithError "$what failed (exit $($result.Code))" }
  return $result.Out
}

function Test-OrcaReachable {
  $result = Invoke-Orca @('status', '--json') 15
  if ($result.TimedOut -or $result.Code -ne 0 -or -not $result.Out) { return $false }
  try {
    $status = $result.Out | ConvertFrom-Json
    return [bool]($status.result.runtime.reachable -or $status.result.runtimeReachable)
  } catch { return $false }
}

try {
  Write-Log "start-relay begin$(if ($SkipTerminal) { ' (dry run: -SkipTerminal)' })"
  $script:orcaExe = (Get-Command orca -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $script:orcaExe) { Stop-WithError 'orca CLI not found on PATH' }

  if (-not (Test-Path 'dist\main.js')) {
    Write-Log 'dist\main.js missing: building'
    corepack pnpm build | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-WithError "build (corepack pnpm build) failed (exit $LASTEXITCODE)" }
  }

  # RELAY_WHATSAPP_ENABLED from the environment, else from .env; default on.
  $whatsapp = [Environment]::GetEnvironmentVariable('RELAY_WHATSAPP_ENABLED')
  if (-not $whatsapp -and (Test-Path -LiteralPath '.env')) {
    foreach ($line in Get-Content -LiteralPath '.env' -Encoding UTF8) {
      if ($line -match '^\s*RELAY_WHATSAPP_ENABLED\s*=\s*(.*)$') { $whatsapp = $Matches[1].Trim().Trim('"').Trim("'") }
    }
  }
  if ($whatsapp -and $whatsapp -match '^(false|0|no|off|n|disabled)$') {
    Write-Log 'WhatsApp is disabled (RELAY_WHATSAPP_ENABLED): wa-bridge not started.'
  } elseif ($SkipTerminal) {
    Write-Log 'dry run: wa-bridge not started.'
  } else {
    Start-Process -FilePath 'node' -ArgumentList 'scripts/bridge.mjs' -WorkingDirectory $root -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $logs 'bridge.out.log') -RedirectStandardError (Join-Path $logs 'bridge.err.log')
    Write-Log 'wa-bridge started.'
  }

  # Orca may still be starting (at logon), and `orca open` can block until it is up: send it
  # without waiting, then poll the runtime with a bounded wait.
  $waitStart = Get-Date
  if (Test-OrcaReachable) {
    Write-Log 'Orca runtime already reachable.'
  } else {
    Start-Process -FilePath $script:orcaExe -ArgumentList 'open', '--json' -WindowStyle Hidden
    Write-Log 'orca open sent (not waited on); waiting for the runtime to be reachable.'
    $deadline = $waitStart.AddSeconds($OrcaTimeoutSeconds)
    while (-not (Test-OrcaReachable)) {
      if ((Get-Date) -gt $deadline) { Stop-WithError "Orca runtime not reachable after $OrcaTimeoutSeconds s" }
      Start-Sleep -Seconds 3
    }
    Write-Log "Orca runtime reachable after $([int]((Get-Date) - $waitStart).TotalSeconds) s."
  }

  # One relay only: leave a running "Messenger relay" terminal alone.
  $raw = Invoke-OrcaChecked 'orca terminal list' @('terminal', 'list', '--worktree', "path:$root", '--json')
  $terminals = ($raw | ConvertFrom-Json).result.terminals
  $running = @($terminals | Where-Object { $_.title -eq 'Messenger relay' -and $_.connected })
  if ($running.Count -gt 0) {
    Write-Log "An 'Messenger relay' terminal is already running ($($running[0].handle)): not creating another."
    exit 0
  }
  if ($SkipTerminal) {
    Write-Log "dry run: no 'Messenger relay' terminal running; would create one now."
    exit 0
  }

  # --keep-open: when run from an Orca worker, the terminal must outlive that worker.
  $loop = 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts\relay-loop.ps1'
  Invoke-OrcaChecked 'orca terminal create' @(
    'terminal', 'create', '--worktree', "path:$root", '--title', 'Messenger relay', '--command', $loop, '--keep-open', '--json'
  ) | Out-Null
  Write-Log "'Messenger relay' terminal created."
} catch {
  Stop-WithError $_.Exception.Message
}
