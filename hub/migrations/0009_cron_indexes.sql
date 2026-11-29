-- 定期処理（5 分ごと）の読み取りを、全件の走査から索引の絞り込みに変える（D1 の 1 日の読み取り上限対策）
-- D1 の読み取りは「返した行」ではなく「走査した行」で数える。既存の索引 jobs_queue は先頭が owner_id なので、
-- status だけで探す定期処理（sweepJobs・noticeWaitingJobs・dispatchCloudRunners）は毎回 jobs の全件を走査していた。

-- status だけで探す（'claimed'・'queued'）
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, created_at);

-- 使い捨て Runner の片付け（ephemeral = 1 AND expires_at < ?）
CREATE INDEX IF NOT EXISTS runners_ephemeral_expires ON runners (expires_at) WHERE ephemeral = 1;

-- 認可コードの片付け（expires_at < ?）
CREATE INDEX IF NOT EXISTS oauth_codes_expires ON oauth_codes (expires_at);

-- クラウド Runner の起動前に「受け取れる常駐 Runner がいるか」を探す（owner_id = ? AND ephemeral = 0 AND last_seen_at > ?）。
-- 使い捨て Runner（7 日分たまる）を読まないよう、常駐だけの部分索引にする
CREATE INDEX IF NOT EXISTS runners_owner_online ON runners (owner_id, last_seen_at) WHERE ephemeral = 0;
