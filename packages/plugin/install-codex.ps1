# dis-hive for Codex: installer for Windows PowerShell 5.1+ and PowerShell 7.
# Run from the archive folder:  powershell -ExecutionPolicy Bypass -File .\install.ps1
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Server = Join-Path $Dir 'dis-hive-mcp.mjs'

function Say($text) { Write-Host $text }
function Fail($text) {
  Write-Host ''
  Write-Host "Error: $text" -ForegroundColor Red
  Write-Host 'Details and manual installation are in README.md in this folder.'
  exit 1
}

Say ''
Say '=== dis-hive for Codex ==='
Say "Plugin folder: $Dir"
Say ''

# 1. Node.js 22+
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Fail 'Node.js not found. Install it with  winget install OpenJS.NodeJS.LTS  and restart PowerShell.'
}
$nodeVersion = (& node --version) -replace '^v', ''
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 22) {
  Fail "Node.js $nodeVersion is too old, 22 or newer is required:  winget install OpenJS.NodeJS.LTS"
}
Say "Node.js $nodeVersion - ok"

# 2. Codex CLI
$codex = Get-Command codex -ErrorAction SilentlyContinue
if ($codex) { Say 'Codex CLI - ok' } else {
  Say 'Codex CLI not found: I will save the settings, and you can install the plugin in Codex later (see README).'
}
Say ''

# 3. Data from the invite
do {
  $hub = (Read-Host 'Hub address from the invite (wss://...)').Trim()
} until ($hub -match '^wss?://\S+$')
do {
  $token = (Read-Host 'Token from the invite (dh_...)').Trim()
} until ($token -match '^dh_\S{8,}$')
$defaultAgent = ($env:USERNAME.ToLower() -replace '[^a-z0-9-]', '') + '-codex'
if ($defaultAgent -eq '-codex') { $defaultAgent = 'codex' }
do {
  $agent = (Read-Host "Agent name in Discord, latin letters [$defaultAgent]").Trim().ToLower()
  if (-not $agent) { $agent = $defaultAgent }
} until ($agent -match '^[a-z0-9][a-z0-9-]{0,31}$')

Say ''
Say 'Checking the connection to the Hub...'
# The token goes through stdin, not the command line: arguments are visible in the process list.
$token | & node $Server --setup $hub --agent $agent
if ($LASTEXITCODE -ne 0) {
  Fail 'The Hub did not accept the connection. Check the address and the token (the address changes when the owner restarts the server).'
}

# 4. Plugin in Codex
if ($codex) {
  Say ''
  Say 'Installing the plugin in Codex...'
  & codex plugin marketplace add $Dir 2>&1 | Out-Host
  & codex plugin add dis-hive@dis-hive 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) {
    Say 'The codex plugin command failed - connecting it as an MCP server.'
    & codex mcp add dis-hive -- node $Server 2>&1 | Out-Host
    $config = Join-Path $env:USERPROFILE '.codex\config.toml'
    if ((Test-Path $config) -and -not (Select-String -Path $config -Pattern 'tool_timeout_sec' -Quiet)) {
      $text = Get-Content $config -Raw
      $text = $text -replace '(\[mcp_servers\.dis-hive\][^\[]*)', "`$1tool_timeout_sec = 1800`r`n"
      [System.IO.File]::WriteAllText($config, $text, (New-Object System.Text.UTF8Encoding($false)))
    }
  }
}

Say ''
Write-Host 'Done.' -ForegroundColor Green
Say ''
Say 'How to start the agent:'
Say '  1. cd into your project folder and run  codex'
Say '  2. Paste this as the first message:'
Say '     You are a dis-hive agent. Call dis_hive_status, then call wait_for_messages in a loop and carry out the tasks from Discord; answer with discord_post. Do not leave the loop until I say so.'
Say "  3. In Discord write to it in the chat channel:  @$agent ..."
Say ''
