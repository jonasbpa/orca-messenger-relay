<#
.SYNOPSIS
  Sends a message, files, a question (buttons, poll, force reply), a reaction or a typing
  indicator through the relay. Run with -Help for a short usage.

.DESCRIPTION
  Kept for existing Windows setups; `orca-relay send` does the same on every OS.

  Calls the relay's loopback API (POST /internal/send, /internal/react, /internal/typing)
  with the bearer token RELAY_API_TOKEN, read from the environment or from the repo's .env.
  Prints the relay's JSON answer ({ ok, messageId, messageIds }) and exits 1 on failure.

.EXAMPLE
  relay-send.ps1 -Channel whatsapp -ChatId 15551234567@s.whatsapp.net -Text 'Done.'
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -TextFile C:\tmp\reply.md -File C:\tmp\shot.png -ReplyTo 10
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -React '<emoji>' -MessageId 10
.EXAMPLE
  relay-send.ps1 -Channel whatsapp -ChatId 15551234567@s.whatsapp.net -Typing on
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Merge PR #12?' -Buttons 'Yes, merge*|No'
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Two questions' -Buttons 'Merge?:Yes*|No;Deploy now?:Yes|Later*' -AllRecommended
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -Poll 'Where?' -Options home,office,beach -Multi
.EXAMPLE
  relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Which branch name?' -ForceReply -Placeholder 'feat/...'
#>
[CmdletBinding()]
param(
  [ValidateSet('whatsapp', 'telegram')][string]$Channel,
  [string]$ChatId,
  # Message text. For multi-line text prefer -TextFile (UTF-8).
  [string]$Text,
  [string]$TextFile,
  # Files to send after the text (absolute or relative to the current folder).
  [string[]]$File,
  # Id of the message to reply to (quote).
  [string]$ReplyTo,
  # Emoji to react to -MessageId with ('' removes the reaction).
  [string]$React,
  [string]$MessageId,
  [ValidateSet('on', 'off')][string]$Typing,
  # Telegram: inline buttons. Short form 'Q1:opt A|opt B*;Q2:Yes*|No' (* = recommended; one
  # question may be just 'opt A|opt B') or JSON ('[{"text":"Q1","options":["a*","b"]}]').
  [string]$Buttons,
  # Adds a button answering every open question with its recommended option.
  [switch]$AllRecommended,
  # Label of that button (default: the relay's RELAY_TELEGRAM_ALL_LABEL).
  [string]$AllLabel,
  # Telegram: a native poll with -Options (2-10; 'a,b,c' or 'a|b|c' in one string also works).
  [string]$Poll,
  [string[]]$Options,
  [switch]$Multi,
  # Telegram: the owner's free-text answer comes back as a reply to this message.
  [switch]$ForceReply,
  [string]$Placeholder,
  [switch]$Help
)

$usage = @'
relay-send.ps1 -Channel whatsapp|telegram -ChatId <id> <what>

  -Text <text> | -TextFile <utf8 file>   message text (Markdown-ish: *bold* _italic_ `code`)
  -File <path>[,<path>...]               files after the text
  -ReplyTo <messageId>                   quote a message
  -React <emoji> -MessageId <id>         react ('' removes)
  -Typing on|off                         typing indicator

Telegram questions (the owner's answer reaches the bot's webhook):
  -Buttons 'Q1:opt A|opt B*;Q2:Yes*|No'  inline buttons, one block per question, * = recommended
           'opt A|opt B'                 one question asked by -Text
           '[{"text":"Q1","options":["a*","b"]}]'   JSON form
    [-AllRecommended [-AllLabel <label>]]  extra button answering all with the recommended
  -Poll <question> -Options a,b,c [-Multi]  native poll (single or multiple choice)
  -Text <question> -ForceReply [-Placeholder <hint>]  ask for a free-text reply

Prints the relay's JSON answer ({ ok, messageId, messageIds }); exits 1 on failure.
'@

if ($Help) {
  Write-Output $usage
  exit 0
}
if (-not $Channel -or -not $ChatId) {
  [Console]::Error.WriteLine("-Channel and -ChatId are required.`n`n$usage")
  exit 1
}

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

$body = [ordered]@{ channel = $Channel; chatId = $ChatId }
if ($PSBoundParameters.ContainsKey('React')) {
  if (-not $MessageId) { throw '-React needs -MessageId.' }
  $path = '/internal/react'
  $body.messageId = $MessageId
  $body.emoji = $React
} elseif ($Typing) {
  $path = '/internal/typing'
  $body.on = ($Typing -eq 'on')
} else {
  $path = '/internal/send'
  if ($TextFile) { $Text = Get-Content -LiteralPath $TextFile -Raw -Encoding UTF8 }
  if ($Text) { $body.text = $Text }
  if ($File) {
    $body.files = @($File | ForEach-Object { (Resolve-Path -LiteralPath $_).ProviderPath })
  }
  if ($ReplyTo) { $body.replyTo = $ReplyTo }
  if ($Buttons) {
    if ($AllRecommended -or $AllLabel) {
      $spec = [ordered]@{ questions = $Buttons; allRecommended = [bool]$AllRecommended }
      if ($AllLabel) { $spec.allLabel = $AllLabel }
      $body.buttons = $spec
    } else {
      $body.buttons = $Buttons
    }
  }
  if ($Poll) {
    $list = @($Options)
    # powershell -File passes 'a,b,c' as one string.
    if ($list.Count -eq 1) {
      $sep = if ($list[0].Contains('|')) { '|' } else { ',' }
      $list = @($list[0].Split($sep) | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
    if ($list.Count -lt 2) { throw '-Poll needs at least 2 -Options.' }
    $body.poll = [ordered]@{ question = $Poll; options = $list; multi = [bool]$Multi }
  }
  if ($ForceReply) {
    $body.forceReply = if ($Placeholder) { [ordered]@{ placeholder = $Placeholder } } else { $true }
  }
  if (-not $body.Contains('text') -and -not $body.Contains('files') -and -not $body.Contains('buttons') -and -not $body.Contains('poll')) {
    throw 'Give -Text, -TextFile, -File, -Buttons or -Poll.'
  }
}

$json = ConvertTo-Json -InputObject $body -Depth 4 -Compress
try {
  $answer = Invoke-RestMethod -Method Post -Uri "$base$path" `
    -Headers @{ Authorization = "Bearer $token" } `
    -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($json))
  ConvertTo-Json -InputObject $answer -Depth 4 -Compress
} catch {
  $detail = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
  [Console]::Error.WriteLine("relay-send failed: $detail")
  exit 1
}
