/**
 * 要対応（operations の needs_human = 1）の整理（docs/DESIGN.md「要対応の整理」）。
 * ・同じ原因の重複は 1 件に束ねる（記録の時）
 * ・PR のマージ・クローズ、後の成功、Runner の受け取りで自動で外す
 * 外す時は消さずに needs_human = 0・resolved_at・resolved_reason を書く（reopen で戻せる）。
 * 未解決の行は部分索引 operations_open_human (owner_id, id) WHERE needs_human = 1 で探す（owner_id を必ず付ける）
 */
import type { Env } from "./env";

/** リポジトリ名の比べ方：大文字小文字と末尾のピリオドを同じとみなす（GitHub の別名） */
export function repoKey(full: string | null | undefined): string {
  return (full ?? "").toLowerCase().replace(/\.+$/, "");
}

const SQL_REPO_OF_DETAIL = "rtrim(lower(COALESCE(json_extract(detail, '$.repo'), '')), '.')";

/** 記録の PR 番号：detail.pr_number・detail.number、無ければ理由の文の「PR #N」（古い記録は detail に番号を持たない） */
export function prNumberOf(detail: Record<string, unknown>, reason: string | null): number | null {
  for (const v of [detail.pr_number, detail.number]) if (typeof v === "number") return v;
  const m = /PR #(\d+)(?!\d)/.exec(reason ?? "");
  return m ? Number(m[1]) : null;
}

/** 「App が入っていない・読めない」の類（同じリポジトリで何かが成功したら外す） */
const INSTALL_CODES = ["app_not_installed", "repo_not_allowed"];

async function owners(env: Env): Promise<string[]> {
  return (await env.DB.prepare("SELECT DISTINCT owner_id FROM repos").all<{ owner_id: string }>()).results.map((r) => r.owner_id);
}

function parseDetail(s: string | null): Record<string, unknown> {
  if (!s) return {};
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface AttentionInput {
  owner_id: string;
  repo_id?: string | null;
  kind: string;
  stage: string;
  reason?: string | null;
  detail?: unknown;
}

/**
 * 同じ原因の未解決が既にあれば、その行の回数・最新の時刻を更新して true を返す（新しい行を足さない）。
 * 同じ原因：owner・種類・段階・リポジトリ（repo_id と detail.repo）・理由の種類（detail.code、無ければ理由の文）・PR 番号
 */
export async function bumpOpenDuplicate(env: Env, op: AttentionInput, now = Date.now()): Promise<boolean> {
  const d = op.detail && typeof op.detail === "object" && !Array.isArray(op.detail) ? (op.detail as Record<string, unknown>) : null;
  const cause = typeof d?.code === "string" ? d.code : (op.reason ?? "");
  const pr = typeof d?.pr_number === "number" ? d.pr_number : -1;
  const repo = repoKey(typeof d?.repo === "string" ? d.repo : "");
  const cur = await env.DB.prepare(
    `SELECT id, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind = ? AND stage = ?
       AND COALESCE(repo_id, '') = ? AND ${SQL_REPO_OF_DETAIL} = ?
       AND COALESCE(json_extract(detail, '$.code'), reason, '') = ? AND COALESCE(json_extract(detail, '$.pr_number'), -1) = ?
     ORDER BY id DESC LIMIT 1`,
  )
    .bind(op.owner_id, op.kind, op.stage, op.repo_id ?? "", repo, cause, pr)
    .first<{ id: number; detail: string | null }>();
  if (!cur) return false;
  const prev = parseDetail(cur.detail);
  const next = { ...prev, ...(d ?? {}), count: (typeof prev.count === "number" ? prev.count : 1) + 1, first_at: typeof prev.first_at === "number" ? prev.first_at : undefined, last_at: now };
  await env.DB.prepare("UPDATE operations SET detail = ?, reason = COALESCE(?, reason), created_at = ? WHERE id = ?").bind(JSON.stringify(next), op.reason ?? null, now, cur.id).run();
  return true;
}

/** 外す：needs_human を下ろし、時刻と理由を残す。戻り値は外した件数 */
async function resolveWhere(env: Env, ownerId: string, where: string, binds: unknown[], reason: string, now: number): Promise<number> {
  const r = await env.DB.prepare(`UPDATE operations SET needs_human = 0, resolved_at = ?, resolved_reason = ? WHERE owner_id = ? AND needs_human = 1 AND ${where}`)
    .bind(now, reason, ownerId, ...binds)
    .run();
  return r.meta.changes ?? 0;
}

/**
 * PR がマージ・クローズされた：そのリポジトリ・PR の要対応（GitHub の操作・自動マージ）を外す。
 * 登録していないリポジトリの操作もあるので、owner を問わず探す（owner ごとに部分索引を使う）
 */
export async function resolveClosedPull(env: Env, repoFull: string, pr: number, merged: boolean, now = Date.now()): Promise<number> {
  const key = repoKey(repoFull);
  if (!key) return 0;
  const reason = merged ? `PR #${pr} がマージされました` : `PR #${pr} が閉じられました`;
  let n = 0;
  for (const o of await owners(env)) {
    n += await resolvePrRows(env, o, `kind IN ('github', 'auto_merge') AND (${SQL_REPO_OF_DETAIL} = ? OR repo_id IN (SELECT id FROM repos WHERE rtrim(lower(full_name), '.') = ?))`, [key, key], (pn) => pn === pr, reason, now);
  }
  return n;
}

/** 条件に合う未解決のうち、PR 番号が合う物（match）を外す。PR 番号は理由の文からも読むので、候補を読んでから id で外す */
async function resolvePrRows(env: Env, ownerId: string, where: string, binds: unknown[], match: (pr: number | null, row: { reason: string | null; detail: Record<string, unknown> }) => boolean, reason: string, now: number): Promise<number> {
  const rows = (
    await env.DB.prepare(`SELECT id, reason, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND ${where} ORDER BY id DESC LIMIT 500`)
      .bind(ownerId, ...binds)
      .all<{ id: number; reason: string | null; detail: string | null }>()
  ).results;
  const ids = rows
    .filter((r) => {
      const d = parseDetail(r.detail);
      return match(prNumberOf(d, r.reason), { reason: r.reason, detail: d });
    })
    .map((r) => r.id);
  let n = 0;
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    n += await resolveWhere(env, ownerId, `id IN (${part.map((_, k) => `?${k + 4}`).join(",")})`, part, reason, now);
  }
  return n;
}

/** GitHub の操作が成功した：同じリポジトリ・PR の失敗と、同じリポジトリの「App が入っていない・読めない」を外す */
export async function resolveAfterGitHubSuccess(env: Env, ownerId: string, repoFull: string | null, pr: number | null, tool: string, now = Date.now()): Promise<number> {
  const key = repoKey(repoFull);
  if (!key) return 0;
  const install = /インストールされていません|Resource not accessible by integration/;
  return resolvePrRows(
    env,
    ownerId,
    `kind = 'github' AND ${SQL_REPO_OF_DETAIL} = ?`,
    [key],
    (pn, r) => (pr !== null && pn === pr) || INSTALL_CODES.includes(String(r.detail.code)) || install.test(r.reason ?? ""),
    `後の操作（${tool}）が成功しました`,
    now,
  );
}

/** 定義の読み込みが成功した：そのリポジトリの読み込みの失敗を外す */
export async function resolveAfterFetchSuccess(env: Env, ownerId: string, repoId: string, now = Date.now()): Promise<number> {
  return resolveWhere(env, ownerId, "kind = 'event' AND stage = 'fetch_definitions' AND repo_id = ?4", [repoId], "後で定義を読み込めました", now);
}

/**
 * Runner が受け取らないお知らせを、同じラベルで 1 件に束ねる。待っているジョブは detail.jobs に持つ（最大 50）
 */
export async function noteNoRunner(env: Env, a: { owner_id: string; repo_id: string; run_id: string; job_id: string; reason: string }, now = Date.now()): Promise<void> {
  const cur = await env.DB.prepare("SELECT id, job_id, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind = 'job' AND stage = 'no_runner' AND reason = ? ORDER BY id DESC LIMIT 1")
    .bind(a.owner_id, a.reason)
    .first<{ id: number; job_id: string | null; detail: string | null }>();
  if (cur) {
    const prev = parseDetail(cur.detail);
    const jobs = jobsOf(prev, cur.job_id);
    if (!jobs.includes(a.job_id)) jobs.push(a.job_id);
    const detail = { ...prev, jobs: jobs.slice(-50), count: jobs.length, first_at: typeof prev.first_at === "number" ? prev.first_at : now, last_at: now };
    await env.DB.prepare("UPDATE operations SET detail = ?, repo_id = ?, run_id = ?, job_id = ?, created_at = ? WHERE id = ?").bind(JSON.stringify(detail), a.repo_id, a.run_id, a.job_id, now, cur.id).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO operations (owner_id, repo_id, run_id, job_id, kind, stage, status, reason, retryable, needs_human, detail, created_at)
     VALUES (?, ?, ?, ?, 'job', 'no_runner', 'retry', ?, 0, 1, ?, ?)`,
  )
    .bind(a.owner_id, a.repo_id, a.run_id, a.job_id, a.reason, JSON.stringify({ jobs: [a.job_id], count: 1, first_at: now, last_at: now }), now)
    .run();
}

function jobsOf(detail: Record<string, unknown>, jobId: string | null): string[] {
  const list = Array.isArray(detail.jobs) ? detail.jobs.filter((x): x is string => typeof x === "string") : [];
  if (jobId && !list.includes(jobId)) list.unshift(jobId);
  return list;
}

/**
 * Cron（5 分ごと）：未解決の行だけを見て、片付いた物を外す。
 * ・Runner が受け取らない：束ねたジョブがどれも待ち行列に無い → 外す。同じラベルの古い行は新しい行へ束ねる
 * ・自動マージ：予約が merged・closed・cancelled → 外す
 */
export async function sweepAttention(env: Env, now = Date.now()): Promise<number> {
  let n = 0;
  for (const o of await owners(env)) {
    const rows = (
      await env.DB.prepare("SELECT id, repo_id, job_id, kind, stage, reason, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind IN ('job', 'auto_merge') ORDER BY id DESC LIMIT 200")
        .bind(o)
        .all<{ id: number; repo_id: string | null; job_id: string | null; kind: string; stage: string; reason: string | null; detail: string | null }>()
    ).results;
    // 同じラベルの「受け取らない」を新しい行へ束ねる
    const keep = new Map<string, { id: number; jobs: string[]; detail: Record<string, unknown> }>();
    for (const r of rows) {
      if (r.kind !== "job" || r.stage !== "no_runner") continue;
      const detail = parseDetail(r.detail);
      const jobs = jobsOf(detail, r.job_id);
      const queued = jobs.length === 0 ? [] : (await env.DB.prepare(`SELECT id FROM jobs WHERE id IN (${jobs.map(() => "?").join(",")}) AND status = 'queued'`).bind(...jobs).all<{ id: string }>()).results.map((x) => x.id);
      if (queued.length === 0) {
        n += await resolveWhere(env, o, "id = ?4", [r.id], "Runner がジョブを受け取りました（または実行が終わりました）", now);
        continue;
      }
      const k = r.reason ?? "";
      const head = keep.get(k);
      if (!head) {
        keep.set(k, { id: r.id, jobs: queued, detail });
        if (queued.length !== jobs.length) {
          await env.DB.prepare("UPDATE operations SET detail = ? WHERE id = ?").bind(JSON.stringify({ ...detail, jobs: queued, count: queued.length }), r.id).run();
        }
        continue;
      }
      for (const j of queued) if (!head.jobs.includes(j)) head.jobs.push(j);
      await env.DB.prepare("UPDATE operations SET detail = ? WHERE id = ?").bind(JSON.stringify({ ...head.detail, jobs: head.jobs.slice(-50), count: head.jobs.length }), head.id).run();
      n += await resolveWhere(env, o, "id = ?4", [r.id], "同じ原因（同じラベルの Runner）の重複", now);
    }
    for (const r of rows) {
      if (r.kind !== "auto_merge" || !r.repo_id) continue;
      const pr = parseDetail(r.detail).pr_number;
      if (typeof pr !== "number") continue;
      const am = await env.DB.prepare("SELECT status FROM auto_merges WHERE repo_id = ? AND pr_number = ?").bind(r.repo_id, pr).first<{ status: string }>();
      if (am && ["merged", "closed", "cancelled"].includes(am.status)) {
        n += await resolveWhere(env, o, "id = ?4", [r.id], `自動マージの予約が終わりました（${am.status}）`, now);
      }
    }
  }
  return n;
}

/** 自動マージの、この PR・この理由（detail.code）の要対応を外す */
export async function resolveAutoMergeCode(env: Env, ownerId: string, repoId: string, pr: number, code: string, reason: string, now = Date.now()): Promise<number> {
  return resolveWhere(env, ownerId, "kind = 'auto_merge' AND repo_id = ?4 AND json_extract(detail, '$.pr_number') = ?5 AND json_extract(detail, '$.code') = ?6", [repoId, pr, code], reason, now);
}

/** 手で外す：id の指定、または「この id 以下をすべて（除く物を指定）」。dry_run なら数えるだけ */
export async function resolveOperations(
  env: Env,
  ownerId: string,
  a: { ids?: number[]; max_id?: number; except_ids?: number[]; except_kinds?: string[]; reason: string; dry_run?: boolean },
  now = Date.now(),
): Promise<{ matched: number; resolved: number }> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (a.ids && a.ids.length > 0) {
    where.push(`id IN (${a.ids.map(() => "?").join(",")})`);
    binds.push(...a.ids);
  }
  if (typeof a.max_id === "number") {
    where.push("id <= ?");
    binds.push(a.max_id);
  }
  if (where.length === 0) return { matched: 0, resolved: 0 };
  if (a.except_ids && a.except_ids.length > 0) {
    where.push(`id NOT IN (${a.except_ids.map(() => "?").join(",")})`);
    binds.push(...a.except_ids);
  }
  if (a.except_kinds && a.except_kinds.length > 0) {
    where.push(`kind NOT IN (${a.except_kinds.map(() => "?").join(",")})`);
    binds.push(...a.except_kinds);
  }
  const cond = where.join(" AND ");
  const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM operations WHERE owner_id = ? AND needs_human = 1 AND ${cond}`).bind(ownerId, ...binds).first<{ n: number }>();
  const matched = c?.n ?? 0;
  if (a.dry_run || matched === 0) return { matched, resolved: 0 };
  const r = await env.DB.prepare(`UPDATE operations SET needs_human = 0, resolved_at = ?, resolved_reason = ? WHERE owner_id = ? AND needs_human = 1 AND ${cond}`)
    .bind(now, a.reason, ownerId, ...binds)
    .run();
  return { matched, resolved: r.meta.changes ?? 0 };
}

/** 外した物を戻す（resolved_at のある物だけ） */
export async function reopenOperations(env: Env, ownerId: string, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await env.DB.prepare(`UPDATE operations SET needs_human = 1, resolved_at = NULL, resolved_reason = NULL WHERE owner_id = ? AND resolved_at IS NOT NULL AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(ownerId, ...ids)
    .run();
  return r.meta.changes ?? 0;
}

/** 未解決の総数 */
export async function openAttentionCount(env: Env, ownerId: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM operations WHERE owner_id = ? AND needs_human = 1").bind(ownerId).first<{ n: number }>())?.n ?? 0;
}
