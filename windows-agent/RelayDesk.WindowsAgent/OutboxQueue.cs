using System.Text.Json;

namespace RelayDesk.WindowsAgent;

public sealed record NotificationEvent(
    string Provider,
    string AppId,
    string NotificationId,
    string SenderName,
    string ConversationName,
    string Body,
    string OccurredAt
);

/// <summary>
/// 仕様 2.2: Windows側は取得済みで未送信のデータを端末内の送信待ちに置き、再接続時に送る。
/// </summary>
public sealed class OutboxQueue
{
    private readonly string _filePath;
    private readonly List<NotificationEvent> _items = new();
    private readonly object _lock = new();

    public OutboxQueue(string filePath)
    {
        _filePath = filePath;
        Directory.CreateDirectory(Path.GetDirectoryName(_filePath)!);
        if (File.Exists(_filePath))
        {
            var json = File.ReadAllText(_filePath);
            var loaded = JsonSerializer.Deserialize<List<NotificationEvent>>(json);
            if (loaded is not null) _items.AddRange(loaded);
        }
    }

    public void EnqueueRange(IEnumerable<NotificationEvent> events)
    {
        lock (_lock)
        {
            _items.AddRange(events);
            Persist();
        }
    }

    public List<NotificationEvent> Snapshot()
    {
        lock (_lock) return new List<NotificationEvent>(_items);
    }

    public void RemoveCount(int count)
    {
        lock (_lock)
        {
            _items.RemoveRange(0, Math.Min(count, _items.Count));
            Persist();
        }
    }

    private void Persist()
    {
        File.WriteAllText(_filePath, JsonSerializer.Serialize(_items));
    }
}
