-- 「Checks の権限が無い」お知らせが実行のたびに積み重なっていたものを、リポジトリごとに最新の 1 件だけ要対応に残す。
-- 記録そのものは消さず、古いものの needs_human を外すだけ（以後は checks.ts の noteFallback が 1 件にまとめる）
UPDATE operations
SET needs_human = 0
WHERE kind = 'checks' AND stage = 'report' AND status = 'ok' AND needs_human = 1
  AND json_extract(detail, '$.fallback') = 'statuses'
  AND id NOT IN (
    SELECT MAX(id) FROM operations
    WHERE kind = 'checks' AND stage = 'report' AND status = 'ok' AND needs_human = 1
      AND json_extract(detail, '$.fallback') = 'statuses'
    GROUP BY owner_id, repo_id
  );
