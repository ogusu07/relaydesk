param(
  [string]$ServerUrl = "",
  [string]$AgentToken = "relaydesk-win-agent-token",
  [int]$PollIntervalSec = 5
)

Write-Host "=== RelayDesk Windows Notification Listener ===" -ForegroundColor Cyan

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType=WindowsRuntime]
  $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType=WindowsRuntime]
  $null = [Windows.UI.Notifications.KnownNotificationBindings, Windows.UI.Notifications, ContentType=WindowsRuntime]
} catch {
  Write-Host "Failed to load WinRT Notification API." -ForegroundColor Red
  exit 1
}

function Await-WinRt($WinRtTask, $ResultType) {
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0].MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

$listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
$access = Await-WinRt ($listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus])
Write-Host "Notification Access Status: $access"

if ($access -ne 'Allowed') {
  Write-Host "Please allow notification access in Windows Settings > Privacy & security > Notifications." -ForegroundColor Red
  exit 1
}

$seenIds = @{}
Write-Host "Watching LINE / Slack / Discord notifications..." -ForegroundColor Green

while ($true) {
  $notifs = Await-WinRt ($listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]])

  $batch = @()
  foreach ($n in $notifs) {
    if ($seenIds.ContainsKey($n.Id)) { continue }
    $seenIds[$n.Id] = $true

    $appName = $n.AppInfo.DisplayInfo.DisplayName
    $provider = if ($appName -match 'LINE') { 'line' } elseif ($appName -match 'Slack') { 'slack' } elseif ($appName -match 'Discord') { 'discord' } else { $null }
    if (-not $provider) { continue }

    $binding = $n.Notification.Visual.GetBinding([Windows.UI.Notifications.KnownNotificationBindings]::ToastGeneric)
    $texts = if ($binding) { @($binding.GetTextElements() | ForEach-Object { $_.Text }) } else { @() }

    $title = if ($texts.Count -ge 1) { $texts[0] } else { $appName }
    $body = if ($texts.Count -ge 2) { ($texts[1..($texts.Count - 1)] -join "`n") } else { "(Notification body hidden)" }
    $occurred = $n.CreationTime.UtcDateTime.ToString("o")

    $batch += @{
      provider = $provider
      appId = $appName
      notificationId = [string]$n.Id
      senderName = $title
      conversationName = $title
      body = $body
      occurredAt = $occurred
    }
  }

  if ($ServerUrl -ne "") {
    $headers = @{ Authorization = "Bearer $AgentToken"; "Content-Type" = "application/json; charset=utf-8" }
    try {
      $hbJson = [System.Text.Encoding]::UTF8.GetBytes((@{ deviceId = $env:COMPUTERNAME; activeProviders = @('line','slack','discord') } | ConvertTo-Json -Compress))
      Invoke-RestMethod -Uri "$ServerUrl/api/ingest/windows/heartbeat" -Method Post -Headers $headers -Body $hbJson | Out-Null
      if ($batch.Count -gt 0) {
        $evJson = [System.Text.Encoding]::UTF8.GetBytes((@{ deviceId = $env:COMPUTERNAME; events = $batch } | ConvertTo-Json -Depth 5 -Compress))
        Invoke-RestMethod -Uri "$ServerUrl/api/ingest/windows/notifications" -Method Post -Headers $headers -Body $evJson | Out-Null
        Write-Host "Synced $($batch.Count) notification(s) to $ServerUrl" -ForegroundColor Cyan
      }
    } catch {
      Write-Host "Sync retry pending: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }

  Start-Sleep -Seconds $PollIntervalSec
}
