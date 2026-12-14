# dis-hive для Codex: установщик для Windows PowerShell 5.1+ и PowerShell 7.
# Запуск из папки архива:  powershell -ExecutionPolicy Bypass -File .\install.ps1
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Server = Join-Path $Dir 'dis-hive-mcp.mjs'

function Say($text) { Write-Host $text }
function Fail($text) {
  Write-Host ''
  Write-Host "Ошибка: $text" -ForegroundColor Red
  Write-Host 'Подробности и ручная установка — в README.md в этой папке.'
  exit 1
}

Say ''
Say '=== dis-hive для Codex ==='
Say "Папка плагина: $Dir"
Say ''

# 1. Node.js 22+
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Fail 'не найден Node.js. Поставь его командой  winget install OpenJS.NodeJS.LTS  и перезапусти PowerShell.'
}
$nodeVersion = (& node --version) -replace '^v', ''
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 22) {
  Fail "Node.js $nodeVersion слишком старый, нужен 22 или новее:  winget install OpenJS.NodeJS.LTS"
}
Say "Node.js $nodeVersion — ок"

# 2. Codex CLI
$codex = Get-Command codex -ErrorAction SilentlyContinue
if ($codex) { Say 'Codex CLI — ок' } else {
  Say 'Codex CLI не найден: настройки сохраню, а плагин в Codex поставишь потом (см. README).'
}
Say ''

# 3. Данные из приглашения
do {
  $hub = (Read-Host 'Адрес Hub из приглашения (wss://...)').Trim()
} until ($hub -match '^wss?://\S+$')
do {
  $token = (Read-Host 'Токен из приглашения (dh_...)').Trim()
} until ($token -match '^dh_\S{8,}$')
$defaultAgent = ($env:USERNAME.ToLower() -replace '[^a-z0-9-]', '') + '-codex'
if ($defaultAgent -eq '-codex') { $defaultAgent = 'codex' }
do {
  $agent = (Read-Host "Имя агента в Discord, латиницей [$defaultAgent]").Trim().ToLower()
  if (-not $agent) { $agent = $defaultAgent }
} until ($agent -match '^[a-z0-9][a-z0-9-]{0,31}$')

Say ''
Say 'Проверяю связь с Hub...'
& node $Server --setup $hub $token --agent $agent
if ($LASTEXITCODE -ne 0) {
  Fail 'Hub не принял подключение. Проверь адрес и токен (адрес меняется, когда владелец перезапускает сервер).'
}

# 4. Плагин в Codex
if ($codex) {
  Say ''
  Say 'Ставлю плагин в Codex...'
  & codex plugin marketplace add $Dir 2>&1 | Out-Host
  & codex plugin add dis-hive@dis-hive 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) {
    Say 'Команда codex plugin не сработала — подключаю как MCP-сервер.'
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
Write-Host 'Готово.' -ForegroundColor Green
Say ''
Say 'Как запустить агента:'
Say '  1. cd в папку своего проекта и запусти  codex'
Say '  2. Первым сообщением вставь:'
Say '     Ты агент dis-hive. Вызови dis_hive_status, потом в цикле вызывай wait_for_messages и выполняй задачи из Discord; отвечай через discord_post. Не выходи из цикла, пока я не скажу.'
Say "  3. В Discord пиши ему в канал «чат»:  @$agent ..."
Say ''
