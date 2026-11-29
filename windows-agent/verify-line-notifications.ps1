<#
.SYNOPSIS
  ステップ0: Windows 11 通知リスナー（LINE / Slack / Discord）実機検証スクリプト
.DESCRIPTION
  追加のSDKインストールなしで、Windows OS標準の WinRT UserNotificationListener を使い、
  PC版LINE（通知タイプ: Windows）等の通知から取得できる項目を確認します。
  オプションで -ServerUrl を指定すると RelayDesk サーバーへ直接同期テストも行えます。
#>
param(
  [string]$ServerUrl = "",
  [string]$AgentToken = "relaydesk-win-agent-token",
  [int]$PollIntervalSec = 5
)

Write-Host "=== RelayDesk Windows Notification Listener 検証ツール ===" -ForegroundColor Cyan
Write-Host "前提: PC版LINE > 設定 > 通知 > 通知タイプを「Windows」に設定してください。" -ForegroundColor Yellow

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType=WindowsRuntime]
  $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType=WindowsRuntime]
  $null = [Windows.UI.Notifications.KnownNotificationBindings, Windows.UI.Notifications, ContentType=WindowsRuntime]
} catch {
  Write-Host "WinRT 通知APIの読み込みに失敗しました。Windows 11 + PowerShell 5.1 または .NET 8 Agent を使用してください。" -ForegroundColor Red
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
Write-Host "通知アクセス権限: $access"

if ($access -ne 'Allowed') {
  Write-Host "Windowsの設定 > プライバシーとセキュリティ > 通知 でアクセスを許可してください。" -ForegroundColor Red
  exit 1
}

$seenIds = @{}
Write-Host "監視開始（Ctrl+C で終了）..." -ForegroundColor Green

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
    $body = if ($texts.Count -ge 2) { ($texts[1..($texts.Count - 1)] -join "`n") } else { "（通知本文非表示）" }
    $occurred = $n.CreationTime.UtcDateTime.ToString("o")

    Write-Host "[$occurred] [$provider] ID=$($n.Id) | Title=$title | Body=$body" -ForegroundColor White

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
    $headers = @{ Authorization = "Bearer $AgentToken"; "Content-Type" = "application/json" }
    try {
      Invoke-RestMethod -Uri "$ServerUrl/api/ingest/windows/heartbeat" -Method Post -Headers $headers -Body (@{ deviceId = $env:COMPUTERNAME; activeProviders = @('line','slack','discord') } | ConvertTo-Json) | Out-Null
      if ($batch.Count -gt 0) {
        Invoke-RestMethod -Uri "$ServerUrl/api/ingest/windows/notifications" -Method Post -Headers $headers -Body (@{ deviceId = $env:COMPUTERNAME; events = $batch } | ConvertTo-Json -Depth 5) | Out-Null
        Write-Host "  -> サーバーへ $($batch.Count) 件同期しました" -ForegroundColor Cyan
      }
    } catch {
      Write-Host "  -> サーバー送信失敗（オフライン）: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }

  Start-Sleep -Seconds $PollIntervalSec
}
