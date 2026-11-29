# ③ 連携・AIジョブのデータ設計

永続ストアは SQLite（Node.js 24 標準 `node:sqlite`）を採用し、単一ファイルでトランザクション・インデックス・版管理を保証する。日時はすべて **ISO 8601 UTC** で保存する。

## 最小保存単位（テーブル設計）

### 1. `connectors`（連携元）
| カラム | 型 | 説明 |
|---|---|---|
| `id` | TEXT PK | 連携ID（例: `conn-line-win`, `conn-gmail-main`） |
| `user_id` | TEXT | 所有ユーザーID（アカウント分離） |
| `provider` | TEXT | `line` / `gmail` / `slack` / `discord` / `other` |
| `account_label` | TEXT | アカウント表示名（例: `個人LINE (PC)`, `main@gmail.com`） |
| `ingest_method` | TEXT | `windows_os_notification` / `gmail_api` / `official_api` |
| `scope_description` | TEXT | 取得可能範囲の説明（本文・履歴・DM・ミュート扱い） |
| `status` | TEXT | `running` / `delayed` / `stopped` / `reconnect_required` |
| `status_reason` | TEXT | 遅延・停止・権限失効の理由 |
| `cursor` | TEXT | Gmail `historyId` 等の差分カーソル |
| `last_sync_at` | TEXT | 最終取得成功日時 (UTC) |
| `last_heartbeat_at` | TEXT | Windows常駐アプリの最終生存信号 (UTC) |
| `gap_start_at` / `gap_end_at` | TEXT | 停止→復帰時に記録する未取得区間 |
| `ai_enabled` | INTEGER | AI処理の有効/無効（既定 `0` = OFF） |
| `allowed_ai_providers` | TEXT (JSON) | 送信許可したAI事業者配列（例: `["openai","gemini"]`） |
| `enabled` | INTEGER | 連携の有効/無効 |

### 2. `messages`（連絡）
| カラム | 型 | 説明 |
|---|---|---|
| `id` | TEXT PK | 内部メッセージID |
| `user_id` | TEXT | 所有ユーザーID |
| `connector_id` | TEXT FK | 連携ID |
| `external_message_id` | TEXT | サービス固有のメッセージID（Gmail等） |
| `dedup_key` | TEXT UNIQUE | 重複排除キー（`user+connector+msgId` または `device+app+notifId+time+fingerprint`） |
| `sender_name` | TEXT | 送信者名 |
| `conversation_name` | TEXT | 会話名 / グループ名 / 件名 |
| `body` | TEXT | 取得できた本文または通知プレビュー |
| `capture_scope` | TEXT | `full_body` / `notification_preview` |
| `source_link` | TEXT | 元サービスを開くURL（取得できない場合はNULL） |
| `source_link_hint` | TEXT | 直接遷移不可時の案内文 |
| `occurred_at` | TEXT | 元メッセージ発生時刻 (UTC) |
| `ingested_at` | TEXT | サーバー取り込み時刻 (UTC) |
| `content_version` | INTEGER | 本文更新時の版番号（同一版へのAI重複実行を防止） |

### 3. `message_states`（ユーザーの対応状況）
| カラム | 型 | 説明 |
|---|---|---|
| `message_id` | TEXT PK | 連絡ID |
| `status` | TEXT | `inbox`（未整理）/ `action_required`（要対応）/ `snoozed`（あとで）/ `done`（完了） |
| `snooze_until` | TEXT | 再表示日時 (UTC) |
| `manual_important` | INTEGER | ユーザー手動重要指定（NULL=未指定, 1=重要, 0=重要解除）。AIや再配信で上書き不可 |
| `rule_important` | INTEGER | 重要ルール一致フラグ |
| `rule_reason` | TEXT | 重要ルール一致理由 |
| `ai_important` | INTEGER | AI提案重要度 |
| `ai_important_reason` | TEXT | AI重要理由 |
| `version` | INTEGER | 楽観ロック用サーバー版番号（古い更新での巻き戻し防止） |
| `updated_at` | TEXT | 最終更新日時 (UTC) |

### 4. `consult_threads` & `consult_turns`（作業スレッド）
- `consult_threads`: `id`, `user_id`, `title`, `referenced_message_ids` (JSON), `decisions` (JSON配列: 確定した条件・決定事項), `created_at`, `updated_at`
- `consult_turns`: `id`, `thread_id`, `role` (`user`/`assistant`), `content`, `ai_job_id`, `created_at`

### 5. `ai_jobs` & `ai_step_results`（AIジョブ・AI工程結果）
- `ai_jobs`:
  - `id`, `user_id`, `target_type` (`message`/`consult`), `target_id`, `target_version`
  - `idempotency_key` UNIQUE（同じ連絡の同じ版への自動重複実行を防止）
  - `status` (`queued`/`running`/`completed`/`partial`/`blocked`/`failed`)
  - `status_reason`, `total_api_calls` (上限4回), `estimated_cost_usd`, `actual_cost_usd`, `summary_json`, `created_at`, `updated_at`
- `ai_step_results`:
  - `id`, `job_id`, `role` (`triage`/`organize`/`verify`)
  - `provider` (`openai`/`gemini`/`claude`), `model`, `attempt_no`
  - `status` (`completed`/`failed`/`skipped`)
  - `input_ref`, `output_json`, `input_tokens`, `output_tokens`, `cost_usd`, `error_code`, `created_at`

### 6. `notification_schedules`（通知予約）
- `id`, `user_id`, `event_key` UNIQUE（同一発行イベントにつき同一端末へ1度だけ配信要求）
- `subscription_endpoint`, `kind` (`important`/`snooze_wakeup`), `target_message_id`
- `scheduled_at`, `sent_at`, `status` (`pending`/`sent`/`failed`)

## 重複排除と競合解決ルール
1. **サービスIDあり（Gmail等）**: `dedup_key = api:{user_id}:{connector_id}:{external_message_id}`
2. **OS通知（LINE/Slack/Discord）**: `dedup_key = os:{device_id}:{app_id}:{notification_id}:{occurred_at_sec}:{sha256(sender|conversation|body)[:16]}`
   - 同じイベントの再送は `dedup_key` 一致で無視。
   - 同じ内容でも別の時刻・別通知IDのメッセージは別カードとして保持（受け入れテスト A2）。
3. **競合解決**: `message_states.version` をサーバー側で単調増加させ、古いバージョンからの更新や元通知の消去・再配信でユーザーの対応状況・手動重要指定が巻き戻らないことを保証する。
