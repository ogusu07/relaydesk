# RelayDesk — 連絡の一括管理 × 複数AI自律連携アプリ (v0.1)

Windows 11とスマホ（iPhone PWA優先）で同じ受信箱を開き、重要な連絡を見落とさず、複数のAIが担当モデルの自動選択から結果の引き継ぎ・照合までを自律的に行う個人用アプリです。

## 公開デモリンク（GitHub Pages）
👉 **https://ogusu07.github.io/relaydesk/**

GitHub Pages上でバックエンド不要のインタラクティブPWAデモとしてそのまま操作できます（受信箱・連絡詳細・あとで日時指定・PC停止/復帰シミュレーション・複数AIの3工程連携トレース・AIに相談スレッドの決定事項引き継ぎ・連携設定）。

## リポジトリ構成と採用理由

| ディレクトリ | 役割 | 技術・採用理由 |
|---|---|---|
| `web/` | Windows・スマホ共通レスポンシブPWA | React + TypeScript + Vite。iPhoneの「ホーム画面に追加」とWeb Pushに対応。静的ホスティング時はローカルデモエンジンへ自動切替。 |
| `server/` | 認証・同期・永続DB・複数AIオーケストレーター | Node.js 24 + Express + 標準内蔵 `node:sqlite`。ネイティブビルド不要でWindows環境でも単体起動可能。OpenAI / Gemini / Claude 共通アダプター実装。 |
| `windows-agent/` | Windows常駐通知リスナー & LINE検証ツール | PowerShell WinRT検証スクリプト（追加SDK不要）＋ .NET 8 `UserNotificationListener` 常駐アプリ（オフライン送信待ちキュー・生存信号付き）。 |
| `docs/` | 設計書・検証手順 | ① Windows LINE実機検証手順、② 画面構成、③ データ・AI設計、④ 実装計画・受け入れテスト対応表。 |
| `tests/` | 受け入れテスト自動化 | Node標準テストランナーによる A1〜A9 自動検証スイート。 |

## クイックスタート（ローカル実行）

### 1. バックエンドサーバー起動（ローカル）
```powershell
cd server
npm install
cd ..
node server/scripts/setup-env.mjs   # APP_SECRET・トークン・VAPID鍵入り .env を自動生成
# 実APIを使う場合は server/.env に OPENAI_API_KEY / GEMINI_API_KEY / GMAIL_CLIENT_ID 等を追記
npm --prefix server start
```

### 1b. 本番バックエンドを1クリックでクラウドへデプロイ（Render）
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/ogusu07/relaydesk)

1. 上の **Deploy to Render** ボタンを押して GitHub でサインイン（`render.yaml` が自動でサーバー・秘密鍵・認証トークンを生成します）
2. 発行されたURLと `DEMO_API_TOKEN` を公開PWAの **連携設定 > 本番サーバー接続設定** に1度だけ入力して保存
3. 同画面の **「スマホ用ワンタップリンクをコピー」** をiPhoneに送ってSafariで開けば、**iPhone側は入力ゼロで自動接続** されます

### 1c. ローカルPCだけで試す（1コマンド一括起動）
```powershell
powershell -ExecutionPolicy Bypass -File .\start-relaydesk.ps1
```
バックエンド起動・Windows通知リスナー起動・ブラウザ自動接続まで全自動で立ち上がります。

### 2. Windows常駐通知リスナーのログオン時自動起動登録
```powershell
powershell -ExecutionPolicy Bypass -File .\windows-agent\register-autostart.ps1 -ServerUrl "https://your-server.onrender.com" -AgentToken "<WINDOWS_AGENT_TOKEN>"
```

### 2. フロントエンド（Web/PWA）起動
```powershell
cd web
npm install
npm run dev
```
ブラウザで `http://localhost:5173` を開くと、自動でローカルサーバーに接続します。

### 3. Windows LINE通知の実機検証（ステップ0）
PC版LINEの設定で通知タイプを「Windows」に変更後、以下を実行します。
```powershell
powershell -ExecutionPolicy Bypass -File .\windows-agent\verify-line-notifications.ps1 -ServerUrl "http://localhost:8787"
```

### 4. 受け入れテスト（A1〜A9）の実行
```powershell
node --test tests/acceptance.test.mjs
```

## 検証結果の区分（サンプル/自動テスト vs 実機・実API）

| 項目 | サンプル / 自動テスト | 実機 / 実API |
|---|---|---|
| 受信箱・詳細・PC/スマホ幅UI・PWA | 検証済み（GitHub Pages & ローカルビルド） | iPhone実機ホーム画面追加は利用端末で確認 |
| 重複排除・あとで復帰・PC停止/復帰・未取得区間 (A1〜A4) | 自動テスト合格 (`tests/acceptance.test.mjs`) | Windows 11実機PC版LINEでの通知検証は `docs/01-windows-line-verification.md` 手順で実施 |
| 複数AI 3工程自動連携・別モデル確認・障害/上限/安全性 (A5〜A9) | 自動テスト合格（構造化出力シミュレーター） | `.env` に `OPENAI_API_KEY` と `GEMINI_API_KEY` を設定すると実APIへ自動切替 |
| Gmail OAuth 差分同期 (`historyId`) | 実装＆モック同期テスト合格 | Google Cloud ConsoleでOAuthクライアント設定後に実アカウント認可で稼働 |
