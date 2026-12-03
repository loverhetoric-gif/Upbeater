-- LOVE connect COMMONS.：新アドレス（mcp.loverhetoric.com/upbeater）の認可の途中経過（追加だけ。既存の表は変えない）

-- Google ログインの途中経過（始めたブラウザの確認つき。1 回限り・10 分で失効）
CREATE TABLE commons_logins (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  q TEXT NOT NULL,                         -- 認可の問い（JSON）
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_commons_logins_created ON commons_logins (created_at);

-- COMMONS. の Face ID の承認待ち（1 回限り・5 分で失効）
CREATE TABLE commons_waits (
  wait_hash TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL,
  q TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_commons_waits_created ON commons_waits (created_at);
