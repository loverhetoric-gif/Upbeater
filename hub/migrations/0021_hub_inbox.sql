-- LOVE connect HUB の受け口（hubin.ts）の重複止め：受け取った封筒の番号を 1 日だけ残す（同じ依頼で 2 回起こさない）
CREATE TABLE IF NOT EXISTS hub_inbox (
  k TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hub_inbox_received_at ON hub_inbox (received_at);
