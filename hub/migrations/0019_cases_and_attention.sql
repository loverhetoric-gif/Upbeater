-- 案件（実行タブのカード）と要対応の整理（docs/DESIGN.md「案件」「要対応の整理」）

-- ① 要対応を外した印。消さずに needs_human を 0 にし、いつ・なぜ外したかを残す（reopen_operations で戻せる）。
--    operations に索引は足さない（未解決は既存の部分索引 operations_open_human で探す）
ALTER TABLE operations ADD COLUMN resolved_at INTEGER;
ALTER TABLE operations ADD COLUMN resolved_reason TEXT;

-- ② 案件：1 本の枝（1 件の PR）。書き込みは Webhook の pull_request と、既定の枝以外への push の時だけ
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  branch TEXT,                               -- 枝の名前（分からない時は NULL）
  pr_number INTEGER,
  title TEXT,
  head_sha TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'merged', 'closed')),
  draft INTEGER NOT NULL DEFAULT 0,
  merge_sha TEXT,
  merged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cases_owner_updated ON cases (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS cases_repo_pr ON cases (repo_id, pr_number);

-- 導入時：自動マージの予約から案件を作る（枝名は分からないので NULL）
INSERT INTO cases (owner_id, repo_id, branch, pr_number, title, head_sha, state, merge_sha, merged_at, created_at, updated_at)
  SELECT a.owner_id, a.repo_id, NULL, a.pr_number, a.title, a.head_sha,
         CASE a.status WHEN 'merged' THEN 'merged' WHEN 'closed' THEN 'closed' WHEN 'cancelled' THEN 'open' ELSE 'open' END,
         a.merge_commit_sha, CASE a.status WHEN 'merged' THEN a.updated_at ELSE NULL END, a.created_at, a.updated_at
  FROM auto_merges a
  WHERE NOT EXISTS (SELECT 1 FROM cases c WHERE c.repo_id = a.repo_id AND c.pr_number = a.pr_number);
