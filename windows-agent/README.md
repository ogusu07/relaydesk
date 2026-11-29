# Windows常駐通知リスナー（RelayDesk Windows Agent）

PC版LINE・Slack・DiscordのWindows通知を読み取り、RelayDeskサーバーへ同期するためのコンポーネントです。

## 1. 追加SDKなしで実機検証する（ステップ0）
Windows 11でPC版LINEの通知タイプを「Windows」に設定したあと、以下を実行します。
```powershell
powershell -ExecutionPolicy Bypass -File .\windows-agent\verify-line-notifications.ps1
```
ローカルサーバーへ同期テストする場合：
```powershell
powershell -ExecutionPolicy Bypass -File .\windows-agent\verify-line-notifications.ps1 -ServerUrl "http://localhost:8787"
```

## 2. .NET 8 常駐アプリとしてビルド・実行する
.NET 8 SDK (`net8.0-windows10.0.19041.0`) がインストールされた環境で実行します。
```powershell
cd windows-agent/RelayDesk.WindowsAgent
dotnet run
```
- オフライン時は `%LOCALAPPDATA%\RelayDesk\outbox.json` に送信待ちキューを保持し、再接続時に一括送信します。
- 5秒ごとに生存信号（ハートビート）をサーバーへ送信し、PC停止時は受信箱に「停止中」、復帰後は「未取得区間」を表示します。
