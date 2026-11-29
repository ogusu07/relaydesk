<#
.SYNOPSIS
  RelayDesk Windows通知リスナーをWindowsログオン時の自動起動（タスクスケジューラ）へ登録／解除します。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\windows-agent\register-autostart.ps1 -ServerUrl "https://your-server.onrender.com" -AgentToken "rdw_..."
  powershell -ExecutionPolicy Bypass -File .\windows-agent\register-autostart.ps1 -Unregister
#>
param(
  [string]$ServerUrl = "http://localhost:8787",
  [string]$AgentToken = "relaydesk-win-agent-token",
  [switch]$Unregister
)

$taskName = "RelayDesk-WindowsNotificationListener"

if ($Unregister) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "自動起動タスク '$taskName' を解除しました。" -ForegroundColor Yellow
  exit 0
}

$scriptPath = (Resolve-Path (Join-Path $PSScriptRoot "verify-line-notifications.ps1")).Path
$args = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`" -ServerUrl `"$ServerUrl`" -AgentToken `"$AgentToken`""

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $args
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "自動起動タスク '$taskName' を登録しました（送信先: $ServerUrl）。" -ForegroundColor Green
