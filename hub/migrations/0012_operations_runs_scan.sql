-- 定期処理の D1 読み取り行を減らす（2026-11-30 の実測：1 日 450〜530 万行）
-- D1 の読み取りは「返した行」ではなく「走査した行」で数える。実測（d1QueriesAdaptiveGroups・3 時間分）で多かった 2 つの問い合わせを索引で絞る。

-- ① 「Checks の権限が無い」お知らせの更新・取得（checks.ts の OPEN_FALLBACK）。3 時間で 47 万行。
--    owner_id だけで絞る既存の索引では operations の全件を走査していた。要対応の物だけの部分索引にする。
CREATE INDEX IF NOT EXISTS operations_open_checks ON operations (owner_id, repo_id) WHERE kind = 'checks' AND stage = 'report' AND status = 'ok' AND needs_human = 1;

-- ② 失敗した実行の拾い上げ（hubout.ts の collectFailures。5 分ごと）。3 時間で 11 万行。
--    updated_at の範囲で探すが索引が無く、runs の全件を走査していた。
CREATE INDEX IF NOT EXISTS runs_updated ON runs (updated_at);
