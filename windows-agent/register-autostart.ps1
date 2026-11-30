param(
  [string]$ServerUrl = "http://localhost:8787",
  [string]$AgentToken = "relaydesk-win-agent-token",
  [switch]$Unregister
)

$startupDir = [Environment]::GetFolderPath('Startup')
$launcherPath = Join-Path $startupDir "RelayDesk-NotificationListener.vbs"

if ($Unregister) {
  Remove-Item -Force $launcherPath -ErrorAction SilentlyContinue
  Write-Host "Removed startup launcher: $launcherPath" -ForegroundColor Yellow
  exit 0
}

$scriptPath = (Resolve-Path (Join-Path $PSScriptRoot "verify-line-notifications.ps1")).Path
$cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`" -ServerUrl `"$ServerUrl`" -AgentToken `"$AgentToken`""
$vbs = "CreateObject(`"WScript.Shell`").Run `"$($cmd.Replace('"', '""'))`", 0, False"

Set-Content -Path $launcherPath -Value $vbs -Encoding ASCII
Write-Host "Installed startup launcher (no admin required): $launcherPath" -ForegroundColor Green
