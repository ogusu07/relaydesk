<#
.SYNOPSIS
  RelayDesk をローカルPCで一括起動します（.env自動生成 → バックエンド起動 → Windows通知リスナー起動 → ブラウザ自動接続）。
#>
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

if (-not (Test-Path (Join-Path $root "server\.env"))) {
  Write-Host "初回セットアップ: server/.env（VAPID鍵・認証トークン）を自動生成します..." -ForegroundColor Cyan
  node (Join-Path $root "server\scripts\setup-env.mjs")
}

# server/.env からトークンを読み取り
$envLines = Get-Content (Join-Path $root "server\.env")
$apiToken = ($envLines | Where-Object { $_ -match '^DEMO_API_TOKEN=' } | Select-Object -First 1) -replace '^DEMO_API_TOKEN=', ''
$agentToken = ($envLines | Where-Object { $_ -match '^WINDOWS_AGENT_TOKEN=' } | Select-Object -First 1) -replace '^WINDOWS_AGENT_TOKEN=', ''

Write-Host "1. バックエンドサーバーを起動します (http://localhost:8787)..." -ForegroundColor Green
Start-Process -FilePath "node" -ArgumentList "src/index.js" -WorkingDirectory (Join-Path $root "server")

Write-Host "2. Windows通知リスナー（LINE/Slack/Discord）を起動します..." -ForegroundColor Green
Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$root\windows-agent\verify-line-notifications.ps1`" -ServerUrl `"http://localhost:8787`" -AgentToken `"$agentToken`""

Start-Sleep -Seconds 2
$pairUrl = "https://ogusu07.github.io/relaydesk/?server=http://localhost:8787&token=$apiToken"
Write-Host "3. ブラウザで自動接続URLを開きます..." -ForegroundColor Cyan
Write-Host "   $pairUrl" -ForegroundColor Gray
Start-Process $pairUrl
