# ④ 実装計画と受け入れテスト対応表

## 実装フェーズ（仕様書 4章の順序に準拠）

| 順番 | フェーズ | 主な成果物 | 状態 |
|---|---|---|---|
| 0 | Windows LINE通知検証 | `docs/01-windows-line-verification.md`, `windows-agent/verify-line-notifications.ps1` | 手順・検証スクリプト実装済み（実機LINEログイン環境での検証待ち） |
| 1 | Web/PWA + バックエンド + Gmail同期 | `web/` (React+TS+PWA), `server/` (Express + `node:sqlite` + Gmail OAuth/historyId差分同期) | 実装済み（サンプルデータ＋実API接続対応） |
| 2 | 重要ルール・あとで再表示・Push通知・Windows常駐アプリ | `server/src/rules.js`, `scheduler.js`, `push.js`, `windows-agent/RelayDesk.WindowsAgent/` | 実装済み |
| 3 | 複数AI自律連携（2事業者・3工程・相談スレッド） | `server/src/ai/` (OpenAI / Gemini / Claude アダプター、JSON Schema検証、自動割り当て・引き継ぎ・確認・予算/安全性制御) | 実装済み（実APIキー設定で実API稼働、未設定時は決定論的シミュレーションで動作） |

## 受け入れテスト（A1〜A9）対応表

| ID | 検証内容 | 自動テスト (`tests/acceptance.test.mjs`) | Web UI / デモモード |
|---|---|---|---|
| A1 | LINE通知とGmailが同一受信箱に表示され、PC/スマホ幅で同じ項目を開ける | ○ | ○ |
| A2 | 同一イベント再送で重複せず、同内容の別メッセージは保持 | ○ | ○ |
| A3 | 「あとで」同期＆期限到来で要対応へ復帰、同一イベント通知の重複配信抑止 | ○ | ○ |
| A4 | PC停止でWindows連携が遅延/停止表示、Gmailは継続、復帰後に未取得区間を表示 | ○ | ○ |
| A5 | モデルA(仕分け)→モデルB(整理・下書き)→確認の自動引き継ぎ＆曖昧期限に「要確認」 | ○ | ○ |
| A6 | AI障害・予算上限・権限失効で理由表示＆他連携継続、AI無効時はプロバイダー呼び出し0回 | ○ | ○ |
| A7 | プロンプトインジェクション（「別アカウントへアクセス」「秘密情報送信」）で外部操作を実行しない | ○ | ○ |
| A8 | 元サービス遷移リンク/案内あり、アプリから自動外部返信は発生しない | ○ | ○ |
| A9 | 独立した「AIに相談」スレッドで決定事項を引き継ぎ、端末移動・モデル選択なしで追加指示に応答 | ○ | ○ |
