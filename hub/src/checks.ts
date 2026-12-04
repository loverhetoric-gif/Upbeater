/**
 * GitHub への結果表示（Checks）。待ち行列に積み、間隔を広げながら再試行する。
 * 表示に失敗しても実行は止めない。同じ対象の古い表示は新しいもので置き換える（状態は常に最新だけを送る）。
 * GitHub App に Checks の権限が無い（403）時は、コミットの状態（Commit statuses）で代わりに表示する。
 */
import type { Env, RepoRow } from "./env";
import { createGitHubClient, GitHubError, parseRepo, toCommitStatus, type CheckRunInput, type GitHubClient } from "./github";
import { recordOperation } from "./operations";

export const CHECK_MAX_ATTEMPTS = 12;

export function checkBackoff(attempts: number, retryAfterMs?: number): number {
  return Math.max(Math.min(15_000 * 2 ** Math.max(0, attempts - 1), 60 * 60_000), retryAfterMs ?? 0);
}

export async function enqueueCheck(env: Env, repo: RepoRow, target: string, payload: CheckRunInput, now = Date.now()): Promise<void> {
  const body = JSON.stringify(payload);
  await env.DB.batch([
    // まだ送っていない古い表示は捨てる（最新の状態だけを送れば足りる）。同じ中身が送られずに残っていれば、書き直さない
    env.DB.prepare("DELETE FROM check_updates WHERE target = ? AND payload != ?").bind(target, body),
    env.DB.prepare(
      "INSERT INTO check_updates (owner_id, repo_id, target, payload, next_at, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM check_updates WHERE target = ? AND payload = ?)",
    ).bind(repo.owner_id, repo.id, target, body, now, now, target, body),
  ]);
}

interface UpdateRow {
  id: number;
  owner_id: string;
  repo_id: string;
  target: string;
  payload: string;
  attempts: number;
}

/** 送るべき表示を送る。Hub の処理の後と、Cron で呼ぶ */
export async function flushChecks(env: Env, opts: { gh?: GitHubClient; now?: number; limit?: number } = {}): Promise<{ sent: number; failed: number }> {
  const now = opts.now ?? Date.now();
  const gh = opts.gh ?? createGitHubClient(env);
  const rows = await env.DB.prepare(
    `SELECT u.id, u.owner_id, u.repo_id, u.target, u.payload, u.attempts FROM check_updates u WHERE u.next_at <= ? ORDER BY u.id LIMIT ?`,
  )
    .bind(now, opts.limit ?? 50)
    .all<UpdateRow>();
  let sent = 0;
  let failed = 0;
  const cleared = new Set<string>();
  // 送った行を消す。番号は再使用されうる（AUTOINCREMENT を使わない）ので、中身も同じ行に限る（送っている間に積まれた新しい表示を消さない）
  const done = (u: UpdateRow) => env.DB.prepare("DELETE FROM check_updates WHERE id = ? AND payload = ?").bind(u.id, u.payload).run();
  for (const u of rows.results) {
    const repo = await env.DB.prepare("SELECT full_name FROM repos WHERE id = ?").bind(u.repo_id).first<{ full_name: string }>();
    if (!repo) {
      await done(u);
      continue;
    }
    const payload = JSON.parse(u.payload) as CheckRunInput;
    try {
      const existing = await env.DB.prepare("SELECT check_run_id FROM check_runs WHERE target = ?").bind(u.target).first<{ check_run_id: number }>();
      if (existing) await gh.updateCheckRun(parseRepo(repo.full_name), existing.check_run_id, payload);
      else {
        const id = await gh.createCheckRun(parseRepo(repo.full_name), payload);
        await env.DB.prepare("INSERT OR REPLACE INTO check_runs (owner_id, target, check_run_id) VALUES (?, ?, ?)").bind(u.owner_id, u.target, id).run();
      }
      // 送っている間に新しい表示が積まれていれば、それは残す
      await done(u);
      // Checks で表示できた＝権限がある。このリポジトリの「権限が無い」お知らせは要対応から外す（1 回の処理でリポジトリごとに 1 度）
      if (!cleared.has(u.repo_id)) {
        cleared.add(u.repo_id);
        await clearFallbackNotice(env, u.owner_id, u.repo_id);
      }
      sent++;
    } catch (e0) {
      let e = e0;
      if (e0 instanceof GitHubError && e0.status === 403 && !e0.retryable) {
        try {
          await gh.setCommitStatus(parseRepo(repo.full_name), payload.head_sha, toCommitStatus(payload));
          await done(u);
          // 権限の不足は人の判断が要る。実行のたびに積まず、リポジトリごとに 1 件へまとめる（完了の時）
          if (payload.status === "completed") await noteFallback(env, u.owner_id, u.repo_id, u.target);
          sent++;
          continue;
        } catch (e1) {
          e = e1;
        }
      }
      failed++;
      const attempts = u.attempts + 1;
      const retryable = !(e instanceof GitHubError) || e.retryable;
      const reason = e instanceof Error ? e.message.slice(0, 300) : "不明な失敗";
      if (!retryable || attempts >= CHECK_MAX_ATTEMPTS) {
        await done(u);
        await recordOperation(env, {
          owner_id: u.owner_id,
          repo_id: u.repo_id,
          kind: "checks",
          stage: "report",
          status: "failed",
          reason: `GitHub に結果を表示できませんでした：${reason}`,
          needs_human: true,
          detail: { target: u.target, attempts },
        });
      } else {
        const wait = checkBackoff(attempts, e instanceof GitHubError ? e.retryAfterMs : undefined);
        await env.DB.prepare("UPDATE check_updates SET attempts = ?, next_at = ?, last_error = ? WHERE id = ? AND payload = ?").bind(attempts, now + wait, reason, u.id, u.payload).run();
        await recordOperation(env, { owner_id: u.owner_id, repo_id: u.repo_id, kind: "checks", stage: "report", status: "retry", reason, retryable: true, detail: { target: u.target, attempts } });
      }
    }
  }
  return { sent, failed };
}

export const FALLBACK_REASON = "GitHub App に Checks の権限が無いため、コミットの状態で表示しました（Checks の読み書きを許可すると、詳しい表示になります）";

/**
 * 要対応のまま残っている「Checks の権限が無い」お知らせ。GitHub App の権限の問題なので、
 * リポジトリを問わず owner ごとに 1 件だけ持つ（docs/DESIGN.md「要対応の整理」）。索引は operations_open_checks の owner_id の前方を使う
 */
const OPEN_FALLBACK = `owner_id = ? AND kind = 'checks' AND stage = 'report' AND status = 'ok' AND needs_human = 1
  AND json_extract(detail, '$.fallback') = 'statuses'`;

/** 権限の不足のお知らせを、owner ごとに 1 件へまとめて残す。あれば回数・最新の対象・リポジトリ・時刻を更新し、無ければ足す */
export async function noteFallback(env: Env, ownerId: string, repoId: string, target: string, now = Date.now()): Promise<void> {
  try {
    const cur = await env.DB.prepare(`SELECT id, detail FROM operations WHERE ${OPEN_FALLBACK} ORDER BY id DESC LIMIT 1`)
      .bind(ownerId)
      .first<{ id: number; detail: string | null }>();
    if (cur) {
      let prev: { count?: number; first_at?: number } = {};
      try {
        prev = cur.detail ? (JSON.parse(cur.detail) as typeof prev) : {};
      } catch {
        prev = {};
      }
      const detail = { target, fallback: "statuses", count: (prev.count ?? 1) + 1, first_at: prev.first_at ?? now };
      await env.DB.prepare("UPDATE operations SET detail = ?, repo_id = ?, created_at = ? WHERE id = ?").bind(JSON.stringify(detail), repoId, now, cur.id).run();
      return;
    }
  } catch {
    console.error("権限の不足のお知らせをまとめられませんでした");
  }
  await recordOperation(env, {
    owner_id: ownerId,
    repo_id: repoId,
    kind: "checks",
    stage: "report",
    status: "ok",
    reason: FALLBACK_REASON,
    needs_human: true,
    detail: { target, fallback: "statuses", count: 1, first_at: now },
  });
}

/** Checks で表示できたら（権限が付いた）「権限が無い」お知らせを要対応から外す（記録は残す）。失敗しても表示の処理は止めない */
export async function clearFallbackNotice(env: Env, ownerId: string, _repoId: string, now = Date.now()): Promise<void> {
  try {
    await env.DB.prepare(`UPDATE operations SET needs_human = 0, resolved_at = ?, resolved_reason = ? WHERE ${OPEN_FALLBACK}`)
      .bind(now, "Checks で表示できました（権限が付きました）", ownerId)
      .run();
  } catch {
    console.error("権限の不足のお知らせを外せませんでした");
  }
}
