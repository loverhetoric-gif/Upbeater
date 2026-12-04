-- D1 の書き込み行を減らす（docs/DESIGN.md「D1 の書き込み行を減らす」）
-- D1 の書き込みは「表の行＋変わった索引の行＋AUTOINCREMENT の sqlite_sequence」で数える。2026-12-03 の実測で、
-- アカウント全体の 1 日の上限（10 万行）を超え、Upbeater が 66% を占めていた。

-- ① 手順の状態をジョブの行に持つ（索引なし）。既にある UPDATE jobs（心拍・終了の報告）に載せるので、書き込み行は増えない
ALTER TABLE jobs ADD COLUMN steps_json TEXT;

-- ② jobs の索引：状態を含む全件の索引は、状態が変わるたびに書き直されていた（1 回の状態の変更で 6 行）。
--    待ち行列（queued）と実行中（claimed）だけの部分索引に置き換える。どの問い合わせも索引を使うことは
--    test/write-rows.test.ts の EXPLAIN QUERY PLAN で確かめている（jobs の全件の走査は無い）。
--    ・jobs_queue（owner_id, status, created_at）→ jobs_queued：Runner の受け取り（owner_id と status = 'queued'）
--    ・jobs_status（status, created_at）→ jobs_queued・jobs_claimed：定期処理（status = 'queued'・'claimed' だけで探す）
--    ・jobs_runner（runner_id, status）→ jobs_claimed：list_runners（runner_id と status = 'claimed'）
--    ・jobs_run_status（run_id, status）→ jobs_run（run_id。変わらない列なので状態の変更で書き直さない）。
--      0013 で足したのは、本番で全件の jobs_status が選ばれていたため。その索引が無くなるので jobs_run で足りる
CREATE INDEX IF NOT EXISTS jobs_queued ON jobs (owner_id, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_claimed ON jobs (runner_id) WHERE status = 'claimed';
CREATE INDEX IF NOT EXISTS jobs_run ON jobs (run_id);
DROP INDEX IF EXISTS jobs_queue;
DROP INDEX IF EXISTS jobs_status;
DROP INDEX IF EXISTS jobs_runner;
DROP INDEX IF EXISTS jobs_run_status;

-- ③ concurrency の索引は group のあるジョブだけにする（無いジョブの挿入・状態の変更で書かない）。
--    問い合わせはいつも concurrency_group = ? なので、IS NOT NULL の部分索引を使える
DROP INDEX IF EXISTS jobs_group;
CREATE INDEX jobs_group ON jobs (repo_id, concurrency_group, status) WHERE concurrency_group IS NOT NULL;

-- ④ GitHub への結果表示の待ち行列から AUTOINCREMENT を外す（1 回ごとに sqlite_sequence を 1 行書いていた）。
--    待ち行列は送ると消えるので、ほぼ空。番号の再使用で新しい表示を消さないよう、送った後の削除・再試行の更新は
--    「番号と中身が同じ行」に限る（hub/src/checks.ts）
CREATE TABLE check_updates_new (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,                     -- ジョブ ID（定義ファイルの誤りは実行 ID）
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
INSERT INTO check_updates_new (id, owner_id, repo_id, target, payload, attempts, next_at, last_error, created_at)
  SELECT id, owner_id, repo_id, target, payload, attempts, next_at, last_error, created_at FROM check_updates;
DROP TABLE check_updates;
ALTER TABLE check_updates_new RENAME TO check_updates;
CREATE INDEX check_updates_next ON check_updates (next_at);
