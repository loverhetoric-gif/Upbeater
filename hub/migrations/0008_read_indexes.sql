-- D1 の読み取り行を減らす索引（動作は変えない）
-- 5 分ごとの Cron（sweepJobs・noticeWaitingJobs・クラウド Runner の起動）が jobs を状態だけで探すため、全件を読んでいた
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, created_at);
-- list_runners が Runner ごとに「動かしているジョブ」を探す
CREATE INDEX IF NOT EXISTS jobs_runner ON jobs (runner_id, status);
-- list_runs（owner の新しい順）
CREATE INDEX IF NOT EXISTS runs_owner_created ON runs (owner_id, created_at);
-- list_operations（owner の新しい順 = id の降順）
CREATE INDEX IF NOT EXISTS operations_owner_id ON operations (owner_id, id);
