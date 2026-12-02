-- 完了通知（マージ・公開・TestFlight への提出）：Apple のプッシュ通知（APNs）で Upbeater アプリへ直接送る。
-- 書き込みは、利用者が設定を変えた時・端末を登録した時・完了を検知した時だけ。

-- リポジトリごとの設定。行が無いリポジトリは、すべてオン（既定）として扱う
CREATE TABLE notify_settings (
  repo_full_name TEXT PRIMARY KEY,  -- 小文字の owner/name
  merge_enabled INTEGER NOT NULL DEFAULT 1,
  deploy_enabled INTEGER NOT NULL DEFAULT 1,
  testflight_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

-- 通知を受ける端末（iPhone・Mac の Upbeater アプリ）。デバイストークンは秘密に近い値なので、ログ・応答には出さない
CREATE TABLE push_devices (
  token TEXT PRIMARY KEY,           -- APNs のデバイストークン（16 進）
  owner_id TEXT NOT NULL,
  platform TEXT NOT NULL,           -- ios / macos
  bundle_id TEXT NOT NULL,          -- apns-topic に使う
  environment TEXT NOT NULL,        -- production / sandbox
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,
  disabled_at INTEGER               -- Apple が無効と返した（アプリの削除など）
);
CREATE INDEX push_devices_owner ON push_devices (owner_id) WHERE disabled_at IS NULL;

-- 完了の出来事。id が重複防止のキー（同じ出来事は 1 回だけ）。送り損ねた分は定期処理で送り直す
CREATE TABLE notify_events (
  id TEXT PRIMARY KEY,              -- kind-リポジトリ-出来事のキー（PR 番号・実行の ID）
  repo_full_name TEXT NOT NULL,
  kind TEXT NOT NULL,               -- merge / deploy / testflight
  title TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  sent_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX notify_events_pending ON notify_events (next_at) WHERE sent_at IS NULL;

-- APNs の認証トークン（JWT）の使い回し。Apple は 20 分より短い間隔での作り直しを断る（429）ので、Worker の起動ごとに作らず 1 行だけ持つ。
-- 書き込みは約 40 分に 1 回、送る時だけ
CREATE TABLE apns_token (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  jwt TEXT NOT NULL,
  iat INTEGER NOT NULL,
  fingerprint TEXT NOT NULL         -- 認証キーの ID・チーム ID・キーの長さ（キーを入れ替えたら作り直す。値そのものは入れない）
);
