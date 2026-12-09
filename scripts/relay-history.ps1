<#
.SYNOPSIS
  Prints a chat's recent history from the relay.

.DESCRIPTION
  Kept for existing Windows setups; `orca-relay history --text` does the same on every OS.

  Calls the relay's loopback API (GET /internal/history) with the bearer token
  RELAY_API_TOKEN, read from the environment or from the repo's .env, and prints one
  compact line per message, oldest first:

    [2026-11-23 18:05] owner: look at this [file: shot.jpg]
    [2026-11-23 18:06] bot (re 10): Done.

  -Json prints the relay's JSON answer instead. Exits 1 on failure.

.EXAMPLE
  relay-history.ps1 -Channel telegram -ChatId 42
.EXAMPLE
  relay-history.ps1 -Channel telegram -ChatId 42 -Limit 50 -Before 120
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('whatsapp', 'telegram')][string]$Channel,
  [Parameter(Mandatory = $true)][string]$ChatId,
  [ValidateRange(1, 500)][int]$Limit = 20,
  # Only messages older than this message id, ISO 8601 time or epoch milliseconds.
  [string]$Before,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Read-DotEnv([string]$path) {
  $vars = @{}
  if (Test-Path -LiteralPath $path) {
    foreach ($line in Get-Content -LiteralPath $path -Encoding UTF8) {
      if ($line -match '^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$') {
        $vars[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
      }
    }
  }
  return $vars
}

function Get-Setting([hashtable]$dotEnv, [string]$name, [string]$fallback) {
  $value = [Environment]::GetEnvironmentVariable($name)
  if (-not $value) { $value = $dotEnv[$name] }
  if (-not $value) { $value = $fallback }
  return $value
}

$dotEnv = Read-DotEnv (Join-Path $root '.env')
$token = Get-Setting $dotEnv 'RELAY_API_TOKEN' ''
if (-not $token) { throw 'RELAY_API_TOKEN is not set (environment or .env).' }
$port = Get-Setting $dotEnv 'RELAY_PORT' '7780'
$base = Get-Setting $dotEnv 'RELAY_API_URL' "http://127.0.0.1:$port"

$query = "channel=$Channel&chatId=$([Uri]::EscapeDataString($ChatId))&limit=$Limit"
if ($Before) { $query += "&before=$([Uri]::EscapeDataString($Before))" }

try {
  # Read the raw bytes: Windows PowerShell 5.1 may decode the body with the wrong code page.
  $response = Invoke-WebRequest -UseBasicParsing -Method Get -Uri "$base/internal/history?$query" `
    -Headers @{ Authorization = "Bearer $token" }
  $stream = $response.RawContentStream
  $stream.Position = 0
  $body = (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)).ReadToEnd()
} catch {
  $detail = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
  [Console]::Error.WriteLine("relay-history failed: $detail")
  exit 1
}

[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($Json) {
  Write-Output $body
  exit 0
}

$answer = ConvertFrom-Json -InputObject $body
foreach ($m in $answer.messages) {
  $when = ([DateTimeOffset]::Parse($m.ts)).ToLocalTime().ToString('yyyy-MM-dd HH:mm')
  $who = $m.from
  if ($m.replyTo) { $who += " (re $($m.replyTo))" }
  $parts = @()
  if ($m.text) { $parts += ($m.text -replace '\s*\r?\n\s*', ' / ') }
  if ($m.transcript) { $parts += "[voice] $($m.transcript -replace '\s*\r?\n\s*', ' / ')" }
  foreach ($path in $m.attachments) { $parts += "[file: $(Split-Path -Leaf $path)]" }
  Write-Output "[$when] ${who}: $($parts -join ' ')"
}
