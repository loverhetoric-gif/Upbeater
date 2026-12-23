/**
 * 最優先の割り込み（docs/DESIGN.md「B. 最優先」）。
 * 枠が埋まった Runner は受け取りに来ないが心拍は送るので、心拍の時に、このジョブを止めて枠を空けるかを決める。
 */
import { isMacInstallJob } from "./apptargets";
import type { Env, JobRow, JobSpec } from "./env";
import { sendKind } from "./notify";
import type { Job, Workflow } from "./workflow";

export const PREEMPT_REASON = "最優先の送信のため中断。自動でやり直します";
/** 最優先のジョブがこの時間受け取られなければ、枠が埋まっているとみなす（Runner の受け取りの間隔 5〜7.5 秒の 2 回分） */
export const PREEMPT_WAIT_MS = 15_000;

const CHECK_OR_BUILD = /(^|[^a-z])(check|checks|test|tests|lint|build|ci|verify|analyze|typecheck)([^a-z]|$)|検査|試験|テスト|ビルド|解析/;
const NEVER = /migrat|backup|restore|rollback|deploy|publish|release|testflight|install|update|watch|sync|notify|settings|gate|バックアップ|復元|構造の変更|反映|公開|配信|配布|入れ替え|入れる|送る|設定/;
/** 外へ書く・端末を変える道具 */
const WRITES = /\b(wrangler|supabase|gcloud|firebase|launchctl|altool|notarytool|gh\s+(pr|release|api)|git\s+push|npm\s+publish|rclone)\b|\/Applications\/|curl\s[^\n]*(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s)/i;

/** 中断してもやり直せて害の無いジョブか。確かめられない物は false */
export function isPreemptible(w: Pick<Workflow, "file" | "name" | "publish">, j: Job): boolean {
  if (!j.rerunnable || sendKind(w.file, w.name, w.publish)) return false;
  if (j.concurrency && !j.concurrency.cancelInProgress) return false;
  if (j.secrets.some((s) => s !== "GITHUB_TOKEN")) return false;
  const names = [w.file.replace(/^\.upbeater\//, "").replace(/\.ya?ml$/, ""), w.name, j.id, j.name ?? ""].join(" ").toLowerCase();
  if (!CHECK_OR_BUILD.test(names) || NEVER.test(names)) return false;
  if (isMacInstallJob(j)) return false;
  return j.steps.every((s) => (s.kind === "run" ? !WRITES.test(s.run) : s.kind === "uses" ? !/install-ios/.test(s.uses) : false));
}

/** 受け取れる最優先のジョブの条件（受け取りの SQL と同じ：ラベル・同じ定義の列） */
const WAITING_TOP = `SELECT json_extract(j.spec, '$.heavy') AS heavy FROM jobs j
  WHERE j.owner_id = ?1 AND j.status = 'queued' AND json_extract(j.spec, '$.top') <= ?3 AND j.updated_at <= ?3
    AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?2)))
    AND (json_extract(j.spec, '$.lane') IS NULL OR NOT EXISTS (
      SELECT 1 FROM jobs b WHERE b.status = 'claimed' AND b.repo_id = j.repo_id AND b.run_id != j.run_id AND json_extract(b.spec, '$.lane') = json_extract(j.spec, '$.lane')))
  ORDER BY json_extract(j.spec, '$.top'), j.created_at LIMIT 1`;

/** 心拍の時：このジョブを最優先のために中断するなら印を付けて true。同時に中断するのは 1 件だけ */
export async function preemptOnHeartbeat(env: Env, runner: { id: string; labels: string; job_id: string | null }, job: JobRow, now: number): Promise<boolean> {
  if (runner.job_id || job.cancel_requested) return false;
  const spec = JSON.parse(job.spec) as JobSpec;
  // Mac の入れ替え専用の枠のジョブは中断しない（中断しても通常の枠は空かない）
  if (!spec.preemptible || spec.top || spec.install_slot === job.claimed_at) return false;
  const top = await env.DB.prepare(WAITING_TOP).bind(job.owner_id, runner.labels, now - PREEMPT_WAIT_MS).first<{ heavy: number | null }>();
  if (!top) return false;
  // 重いジョブのために軽いジョブを止めても、重い枠が埋まっていれば始められない
  if (top.heavy === 1 && !spec.heavy) {
    const heavy = await env.DB.prepare("SELECT 1 AS x FROM jobs WHERE status = 'claimed' AND runner_id = ? AND json_extract(spec, '$.heavy') = 1 AND json_extract(spec, '$.install_slot') IS NOT claimed_at LIMIT 1").bind(runner.id).first();
    if (heavy) return false;
  }
  const r = await env.DB.prepare(
    `UPDATE jobs SET cancel_requested = 1, spec = json_set(spec, '$.preempting', ?1), updated_at = ?1 WHERE id = ?2 AND status = 'claimed' AND cancel_requested = 0
       AND NOT EXISTS (SELECT 1 FROM jobs p WHERE p.status = 'claimed' AND p.runner_id = ?3 AND json_extract(p.spec, '$.preempting') IS NOT NULL)`,
  )
    .bind(now, job.id, runner.id)
    .run();
  return (r.meta.changes ?? 0) === 1;
}

/** 中断したジョブを待ち行列へ戻す（失敗にせず、試行の上限にも数えない）。中断の印が無くなっていれば何もしない */
export async function requeuePreempted(env: Env, jobId: string, now: number): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE jobs SET status = 'queued', reason = ?, runner_id = NULL, job_token_hash = NULL, claimed_at = NULL, heartbeat_at = NULL, cancel_requested = 0, steps_json = NULL, updated_at = ?,
       spec = json_remove(json_set(spec, '$.preempted', COALESCE(json_extract(spec, '$.preempted'), 0) + 1), '$.preempting')
     WHERE id = ? AND status = 'claimed' AND json_extract(spec, '$.preempting') IS NOT NULL`,
  )
    .bind(PREEMPT_REASON, now, jobId)
    .run();
  return (r.meta.changes ?? 0) === 1;
}
