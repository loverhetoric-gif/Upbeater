-- D1 の読み取り行を減らす索引（動作は変えない）
-- D1 の読み取りは「返した行」ではなく「走査した行」で数える。1 日の実測（wrangler d1 insights）で多かった 3 つの問い合わせを索引で絞る。

-- ① 失敗した実行の拾い上げ（hubout.ts の collectFailures。5 分ごと）
--    runs_updated は「更新時刻」だけで絞るため、見張りの位置より後の実行（成功も含む）を毎回読んでいた。失敗した実行だけの部分索引にする。
CREATE INDEX IF NOT EXISTS runs_failed_updated ON runs (updated_at) WHERE status = 'completed' AND conclusion IN ('failure', 'definition_error');

-- ② 要対応の操作の一覧（list_operations の needs_human_only。owner の新しい順）
--    operations_owner_id では owner の全件を新しい順に読み、要対応かどうかを 1 行ずつ確かめていた。要対応の物だけの部分索引にする。
CREATE INDEX IF NOT EXISTS operations_open_human ON operations (owner_id, id) WHERE needs_human = 1;

-- ③ 失敗した実行の理由（hubout.ts の reasonOf：run_id と status = 'failed'）
--    本番では jobs_status（status だけ）が選ばれ、失敗したジョブ全件を読んでいた。run_id と status の両方で引く索引にして、確実にこちらが選ばれるようにする。
CREATE INDEX IF NOT EXISTS jobs_run_status ON jobs (run_id, status);
