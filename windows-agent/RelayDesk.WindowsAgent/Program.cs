using System.Net.Http.Headers;
using System.Net.Http.Json;
using Windows.UI.Notifications;
using Windows.UI.Notifications.Management;

namespace RelayDesk.WindowsAgent;

/// <summary>
/// RelayDesk Windows 11 常駐通知リスナー
/// - LINE / Slack / Discord のOS通知を取得しサーバーへ送信
/// - オフライン時はローカル送信待ちキュー(outbox.json)に保持し再接続時に一括送信
/// - 生存信号(ハートビート)を定期送信し、PC停止・復帰をサーバーへ通知
/// </summary>
public static class Program
{
    private static readonly HashSet<uint> SeenIds = new();

    public static async Task<int> Main(string[] args)
    {
        var serverUrl = Environment.GetEnvironmentVariable("RELAYDESK_SERVER_URL") ?? "http://localhost:8787";
        var token = Environment.GetEnvironmentVariable("RELAYDESK_AGENT_TOKEN") ?? "relaydesk-win-agent-token";
        var deviceId = Environment.MachineName;

        Console.WriteLine($"[RelayDesk Agent] Starting on {deviceId} -> {serverUrl}");

        var listener = UserNotificationListener.Current;
        var access = await listener.RequestAccessAsync();
        if (access != UserNotificationListenerAccessStatus.Allowed)
        {
            Console.WriteLine($"[RelayDesk Agent] Notification access denied ({access}). Enable in Windows Settings.");
            return 1;
        }

        var outboxPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "RelayDesk",
            "outbox.json"
        );
        var outbox = new OutboxQueue(outboxPath);

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);

        var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };

        while (!cts.IsCancellationRequested)
        {
            try
            {
                var notifs = await listener.GetNotificationsAsync(NotificationKinds.Toast);
                var newlyCaptured = new List<NotificationEvent>();

                foreach (var n in notifs)
                {
                    if (!SeenIds.Add(n.Id)) continue;
                    var appName = n.AppInfo?.DisplayInfo?.DisplayName ?? "";
                    var provider = MapProvider(appName);
                    if (provider is null) continue;

                    var binding = n.Notification.Visual.GetBinding(KnownNotificationBindings.ToastGeneric);
                    var texts = binding?.GetTextElements().Select(t => t.Text).ToList() ?? new List<string>();
                    var title = texts.Count >= 1 ? texts[0] : appName;
                    var body = texts.Count >= 2 ? string.Join("\n", texts.Skip(1)) : "（通知本文非表示）";

                    newlyCaptured.Add(new NotificationEvent(
                        Provider: provider,
                        AppId: appName,
                        NotificationId: n.Id.ToString(),
                        SenderName: title,
                        ConversationName: title,
                        Body: body,
                        OccurredAt: n.CreationTime.UtcDateTime.ToString("O")
                    ));
                }

                if (newlyCaptured.Count > 0)
                {
                    outbox.EnqueueRange(newlyCaptured);
                }

                // 生存信号送信
                await http.PostAsJsonAsync($"{serverUrl}/api/ingest/windows/heartbeat", new
                {
                    deviceId,
                    activeProviders = new[] { "line", "slack", "discord" },
                    timestamp = DateTime.UtcNow.ToString("O")
                }, cts.Token);

                // 送信待ちキューのフラッシュ
                var pending = outbox.Snapshot();
                if (pending.Count > 0)
                {
                    var resp = await http.PostAsJsonAsync($"{serverUrl}/api/ingest/windows/notifications", new
                    {
                        deviceId,
                        events = pending
                    }, cts.Token);

                    if (resp.IsSuccessStatusCode)
                    {
                        outbox.RemoveCount(pending.Count);
                        Console.WriteLine($"[RelayDesk Agent] Synced {pending.Count} notification(s).");
                    }
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // ログにはエラー種別のみ出力し本文を含めない
                Console.WriteLine($"[RelayDesk Agent] Sync retry pending ({ex.GetType().Name}).");
            }

            await Task.Delay(TimeSpan.FromSeconds(5), cts.Token);
        }

        return 0;
    }

    private static string? MapProvider(string appDisplayName)
    {
        if (appDisplayName.Contains("LINE", StringComparison.OrdinalIgnoreCase)) return "line";
        if (appDisplayName.Contains("Slack", StringComparison.OrdinalIgnoreCase)) return "slack";
        if (appDisplayName.Contains("Discord", StringComparison.OrdinalIgnoreCase)) return "discord";
        return null;
    }
}
