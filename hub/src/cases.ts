/**
 * 案件（最初の画面のカード）。1 案件＝1 本の枝（1 件の PR）。5 段：プッシュ → PR → マージ → 公開 → TestFlight
 * （docs/DESIGN.md「案件」）。書き込みは Webhook の時だけ。段の状態は list_cases の時に組み立てる
 */
import type { Env, RepoRow } from "./env";
import { classifyWorkflow } from "./notify";
import { repoKey } from "./attention";
import { clock, DEFAULT_TZ_MINUTES, failureSentence } from "./failure-store";
import { appName, loadAppNames } from "./icons";
import { deliveredSql } from "./outcome";
import type { JobRow, JobSpec, RunRow as FullRunRow } from "./env";

export type StageKey = "push" | "pr" | "merge" | "deploy" | "testflight";
export type StageState = "done" | "running" | "failed" | "waiting" | "na";

export interface Stage {
  key: StageKey;
  state: StageState;
  /** 段の開始（実行中の経過時間に使う） */
  started_at?: number;
  /** 段の終わり */
  at?: number;
  /** 失敗・対象外・待ちの理由（日本語） */
  reason?: string;
  run_id?: string;
  /** state が running で、まだ始まっていない（順番待ち） */
  queued?: true;
  /** 最優先 */
  top?: true;
  /** この段に当たる、ほかの実行（run_id を除く） */
  related_run_ids?: string[];
}

export interface CaseOut {
  id: number;
  repo: string;
  /** アプリの名前 */
  app: string;
  branch: string | null;
  pr_number: number | null;
  title: string | null;
  state: "open" | "merged" | "closed";
  draft: boolean;
  stages: Stage[];
  created_at: number;
  updated_at: number;
  /** 全段が済・対象外（または取り下げ） */
  finished: boolean;
  /** 終わってから 1 日たち、最初の画面から外して履歴に移した物 */
  archived: boolean;
}

/** 終わった案件を最初の画面に残す時間 */
export const ARCHIVE_AFTER_MS = 86_400_000;
/** push で動く公開・TestFlight を待つ時間（過ぎても動かなければ、この変更では動かさなかった＝対象外） */
export const PUSH_GRACE_MS = 15 * 60_000;
/** 手動だけの公開・TestFlight を待つ時間 */
export const MANUAL_GRACE_MS = 86_400_000;

interface CaseRow {
  id: number;
  owner_id: string;
  repo_id: string;
  branch: string | null;
  pr_number: number | null;
  title: string | null;
  head_sha: string | null;
  state: "open" | "merged" | "closed";
  draft: number;
  merge_sha: string | null;
  merged_at: number | null;
  created_at: number;
  updated_at: number;
  full_name: string;
  default_branch: string;
}

interface RunRow {
  id: string;
  /** 最初のジョブが始まった時刻（順番待ちの間は null） */
  claimed_at: number | null;
  repo_id: string;
  workflow_file: string;
  workflow_name: string;
  event: string;
  branch: string | null;
  sha: string;
  status: string;
  conclusion: string | null;
  created_at: number;
  updated_at: number;
  /** 送るジョブが成功したか（見送りの実行は 0） */
  sent: number;
}

const RUN_COLS = `r.id, r.repo_id, r.workflow_file, r.workflow_name, r.event, r.branch, r.sha, r.status, r.conclusion, r.created_at, r.updated_at, (${deliveredSql("r")} OR NOT EXISTS (SELECT 1 FROM jobs nj WHERE nj.run_id = r.id)) AS sent,
  (SELECT MIN(cj.claimed_at) FROM jobs cj WHERE cj.run_id = r.id) AS claimed_at`;
/** 送る定義の、送らずに終わった実行（見送り）か */
const wasSkipped = (r: RunRow) => r.status === "completed" && r.conclusion === "success" && r.sent === 0;

// ───────── 書き込み（Webhook） ─────────

export interface PullInfo {
  number: number;
  title?: string;
  draft?: boolean;
  merged?: boolean;
  merge_commit_sha?: string | null;
  head?: { sha?: string; ref?: string };
}

/** pull_request の Webhook：PR 番号で探し、無ければ同じ枝の PR 番号なしの案件に寄せ、それも無ければ作る */
export async function noteCaseFromPull(env: Env, repo: Pick<RepoRow, "id" | "owner_id">, action: string, pr: PullInfo, now = Date.now()): Promise<void> {
  const closed = action === "closed";
  const state = closed ? (pr.merged ? "merged" : "closed") : "open";
  const branch = pr.head?.ref ?? null;
  const head = pr.head?.sha ?? null;
  const title = (pr.title ?? "").slice(0, 300) || null;
  let cur = await env.DB.prepare("SELECT id FROM cases WHERE repo_id = ? AND pr_number = ? ORDER BY id DESC LIMIT 1").bind(repo.id, pr.number).first<{ id: number }>();
  if (!cur && branch) {
    cur = await env.DB.prepare("SELECT id FROM cases WHERE repo_id = ? AND pr_number IS NULL AND branch = ? AND state = 'open' ORDER BY id DESC LIMIT 1").bind(repo.id, branch).first<{ id: number }>();
  }
  const merged = state === "merged";
  if (cur) {
    await env.DB.prepare(
      `UPDATE cases SET pr_number = ?, branch = COALESCE(?, branch), title = COALESCE(?, title), head_sha = COALESCE(?, head_sha), state = ?, draft = ?,
         merge_sha = CASE WHEN ? THEN ? ELSE merge_sha END, merged_at = CASE WHEN ? THEN COALESCE(merged_at, ?) ELSE merged_at END, updated_at = ? WHERE id = ?`,
    )
      .bind(pr.number, branch, title, head, state, pr.draft ? 1 : 0, merged ? 1 : 0, pr.merge_commit_sha ?? null, merged ? 1 : 0, now, now, cur.id)
      .run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO cases (owner_id, repo_id, branch, pr_number, title, head_sha, state, draft, merge_sha, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(repo.owner_id, repo.id, branch, pr.number, title, head, state, pr.draft ? 1 : 0, merged ? (pr.merge_commit_sha ?? null) : null, merged ? now : null, now, now)
    .run();
}

/** 既定の枝以外への push：同じ枝の開いた案件を更新し、無ければ作る（既定の枝・タグは案件にしない） */
export async function noteCaseFromPush(env: Env, repo: Pick<RepoRow, "id" | "owner_id" | "default_branch">, branch: string | null, sha: string | null, now = Date.now()): Promise<void> {
  if (!branch || !sha || branch === repo.default_branch) return;
  const cur = await env.DB.prepare("SELECT id FROM cases WHERE repo_id = ? AND branch = ? AND state = 'open' ORDER BY id DESC LIMIT 1").bind(repo.id, branch).first<{ id: number }>();
  if (cur) {
    await env.DB.prepare("UPDATE cases SET head_sha = ?, updated_at = ? WHERE id = ?").bind(sha, now, cur.id).run();
    return;
  }
  await env.DB.prepare("INSERT INTO cases (owner_id, repo_id, branch, head_sha, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)").bind(repo.owner_id, repo.id, branch, sha, now, now).run();
}

// ───────── 読み出し（list_cases） ─────────

function runState(r: RunRow): StageState {
  if (r.status !== "completed") return "running";
  if (r.conclusion === "success") return "done";
  if (r.conclusion === "cancelled") return "failed";
  return "failed";
}

function runStage(key: StageKey, r: RunRow): Stage {
  const st = runState(r);
  const name = r.workflow_name || r.workflow_file;
  return {
    key,
    state: st,
    // 経過時間に順番待ちを含めない
    started_at: r.claimed_at ?? r.created_at,
    ...(st === "running" ? (r.status === "queued" ? { queued: true as const } : {}) : { at: r.updated_at }),
    ...(st === "failed" ? { reason: r.conclusion === "cancelled" ? `「${name}」が取り消されました` : r.conclusion === "definition_error" ? `「${name}」の定義に誤りがあります` : `「${name}」が失敗しました` } : {}),
    run_id: r.id,
  };
}

/** 複数の実行を 1 段にまとめる：失敗 > 実行中 > 済 */
function combine(key: StageKey, runs: RunRow[]): Stage | null {
  if (runs.length === 0) return null;
  const failed = runs.find((r) => runState(r) === "failed");
  if (failed) return runStage(key, failed);
  const active = runs.filter((r) => runState(r) === "running");
  // 始まっている物を先に見る
  const started = active.filter((r) => r.status !== "queued");
  const running = started.length > 0 ? started : active;
  if (running.length > 0) return runStage(key, running.reduce((a, b) => (a.created_at <= b.created_at ? a : b)));
  return runStage(key, runs.reduce((a, b) => (a.updated_at >= b.updated_at ? a : b)));
}

/** 同じ定義の実行のうち、今の状態を表す物：待ち・実行中 → 取り消し以外の最後の物 → 取り消し */
function current(runs: RunRow[]): RunRow {
  const latest = (l: RunRow[]) => l.reduce<RunRow | undefined>((a, b) => (a && a.created_at >= b.created_at ? a : b), undefined);
  return latest(runs.filter((r) => r.status !== "completed")) ?? latest(runs.filter((r) => r.conclusion !== "cancelled")) ?? latest(runs)!;
}

/**
 * 公開・TestFlight の 1 段。送るのは main の最新なので、失敗した後に同じ定義の送信が成功していれば、この変更も出ている（解消）。
 * 後の送信が待ち・実行中ならそれを、やり直しも失敗していればその失敗を出す。取り消し（新しい実行への置き換えなど）の後は、代わりに送った実行の失敗も出す
 */
async function sendStage(env: Env, key: "deploy" | "testflight", runs: RunRow[], branch: string, tz: number, now: number): Promise<Stage | null> {
  const picked: RunRow[] = [];
  const related = new Set(runs.map((r) => r.id));
  const notes = new Map<string, string>();
  for (const file of new Set(runs.map((r) => r.workflow_file))) {
    const run = current(runs.filter((r) => r.workflow_file === file));
    if (runState(run) !== "failed") {
      picked.push(run);
      continue;
    }
    const later = (
      await env.DB.prepare(
        `SELECT ${RUN_COLS} FROM runs r WHERE r.repo_id = ? AND r.workflow_file = ? AND r.branch = ? AND r.created_at > ? AND r.event != 'pull_request'
           AND (r.status != 'completed' OR (r.conclusion = 'success' AND (${deliveredSql("r")} OR NOT EXISTS (SELECT 1 FROM jobs lj WHERE lj.run_id = r.id))) OR ((r.event = 'manual' OR ?) AND r.conclusion IN ('failure', 'definition_error'))) ORDER BY r.created_at LIMIT 200`,
      )
        .bind(run.repo_id, file, branch, run.created_at, run.conclusion === "cancelled" ? 1 : 0)
        .all<RunRow>()
    ).results.filter((r) => !wasSkipped(r));
    const ok = later.find((r) => runState(r) === "done");
    const next = ok ?? later.find((r) => runState(r) === "running") ?? later.at(-1);
    for (const r of later) if (r === next || (r.event === "manual" && runState(r) === "failed")) related.add(r.id);
    if (ok) {
      const [was, fixed] = run.conclusion === "cancelled" ? ["取り消し", "出ました"] : ["失敗し", "解消しました"];
      notes.set(ok.id, `${clock(run.updated_at, now, tz)} に${was}、${clock(ok.updated_at, now, tz)} の${key === "deploy" ? "公開" : "送信"}で${fixed}`);
    }
    picked.push(next ?? run);
  }
  const s = combine(key, picked);
  if (!s) return null;
  related.delete(s.run_id!);
  const note = notes.get(s.run_id!);
  return { ...s, ...(note ? { reason: note } : {}), ...(related.size ? { related_run_ids: [...related] } : {}) };
}

interface WorkflowClass {
  deploy: boolean;
  testflight: boolean;
  /** その分類の定義が push で動くか（動かなければ手動だけ） */
  deployOnPush: boolean;
  testflightOnPush: boolean;
}

/** 並べる順：実行中 → 未解消の失敗 → 待ち → 終わった物、同じ中では新しい順 */
export function caseRank(c: Pick<CaseOut, "stages" | "finished">): number {
  if (c.stages.some((s) => s.state === "running" && !s.queued)) return 0;
  if (c.stages.some((s) => s.state === "failed")) return 1;
  if (!c.finished) return 2;
  return 3;
}

export async function listCases(env: Env, ownerId: string, opts: { repoId?: string; includeArchived?: boolean; limit?: number; now?: number; tz?: number } = {}): Promise<CaseOut[]> {
  const now = opts.now ?? Date.now();
  const tz = opts.tz ?? DEFAULT_TZ_MINUTES;
  const since = now - (opts.includeArchived ? 30 : 14) * 86_400_000;
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200);
  const rows = (
    await env.DB.prepare(
      `SELECT c.*, r.full_name, r.default_branch FROM cases c JOIN repos r ON r.id = c.repo_id
       WHERE c.owner_id = ? AND c.updated_at >= ? ${opts.repoId ? "AND c.repo_id = ?" : ""} ORDER BY c.updated_at DESC LIMIT ${limit}`,
    )
      .bind(...[ownerId, since, ...(opts.repoId ? [opts.repoId] : [])])
      .all<CaseRow>()
  ).results;
  if (rows.length === 0) return [];

  // リポジトリごとのワークフローの分類
  const repoIds = [...new Set(rows.map((r) => r.repo_id))];
  const classes = new Map<string, WorkflowClass>();
  const wf = (
    await env.DB.prepare(`SELECT repo_id, file, name, definition FROM workflows WHERE repo_id IN (${repoIds.map(() => "?").join(",")})`)
      .bind(...repoIds)
      .all<{ repo_id: string; file: string; name: string | null; definition: string | null }>()
  ).results;
  for (const id of repoIds) classes.set(id, { deploy: false, testflight: false, deployOnPush: false, testflightOnPush: false });
  for (const w of wf) {
    const k = classifyWorkflow(w.file, w.name ?? "");
    if (!k) continue;
    let onPush = false;
    try {
      onPush = !!(w.definition && (JSON.parse(w.definition) as { on?: { push?: unknown } }).on?.push);
    } catch {
      onPush = false;
    }
    const c = classes.get(w.repo_id)!;
    if (k === "deploy") (c.deploy = true), (c.deployOnPush ||= onPush);
    else (c.testflight = true), (c.testflightOnPush ||= onPush);
  }

  // head・マージの SHA の実行（リポジトリごと。runs_repo_sha を使う）
  const runsBySha = new Map<string, RunRow[]>();
  for (const id of repoIds) {
    const shas = [...new Set(rows.filter((r) => r.repo_id === id).flatMap((r) => [r.head_sha, r.merge_sha]).filter((s): s is string => !!s))];
    if (shas.length === 0) continue;
    const rs = (
      await env.DB.prepare(
        `SELECT ${RUN_COLS} FROM runs r WHERE r.repo_id = ? AND r.sha IN (${shas.map(() => "?").join(",")})`,
      )
        .bind(id, ...shas)
        .all<RunRow>()
    ).results;
    for (const r of rs) {
      const k = `${r.repo_id}:${r.sha}`;
      runsBySha.set(k, [...(runsBySha.get(k) ?? []), r]);
    }
  }

  // マージ後の公開・TestFlight（マージの SHA と一致しない物、例えば手動の送信）。直近 3 日のマージだけ見る（runs_owner_created を使う）
  const laterSince = now - 3 * 86_400_000;
  const mergedTimes = rows.filter((r) => r.state === "merged" && r.merged_at && r.merged_at >= laterSince).map((r) => r.merged_at!);
  let later: RunRow[] = [];
  if (mergedTimes.length > 0) {
    later = (
      await env.DB.prepare(
        `SELECT ${RUN_COLS} FROM runs r WHERE r.owner_id = ? AND r.created_at >= ? ORDER BY r.created_at LIMIT 500`,
      )
        .bind(ownerId, Math.min(...mergedTimes))
        .all<RunRow>()
    ).results;
  }

  // 開いている PR の自動マージの予約と、未解決の要対応（マージの失敗）
  const autos = new Map<string, { status: string; reason: string | null; created_at: number }>();
  const prRows = rows.filter((r) => r.pr_number !== null && r.state === "open");
  for (const id of repoIds) {
    const prs = prRows.filter((r) => r.repo_id === id).map((r) => r.pr_number!);
    if (prs.length === 0) continue;
    const am = (
      await env.DB.prepare(`SELECT pr_number, status, reason, created_at FROM auto_merges WHERE repo_id = ? AND pr_number IN (${prs.map(() => "?").join(",")})`)
        .bind(id, ...prs)
        .all<{ pr_number: number; status: string; reason: string | null; created_at: number }>()
    ).results;
    for (const a of am) autos.set(`${id}:${a.pr_number}`, a);
  }
  const attention = new Map<string, { reason: string; at: number }>();
  if (prRows.length > 0) {
    const ops = (
      await env.DB.prepare("SELECT repo_id, reason, detail, created_at FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind IN ('github', 'auto_merge') ORDER BY id DESC LIMIT 200")
        .bind(ownerId)
        .all<{ repo_id: string | null; reason: string | null; detail: string | null; created_at: number }>()
    ).results;
    const nameOf = new Map(rows.map((r) => [r.repo_id, repoKey(r.full_name)]));
    for (const o of ops) {
      let d: { repo?: string; pr_number?: number } = {};
      try {
        d = o.detail ? (JSON.parse(o.detail) as typeof d) : {};
      } catch {
        d = {};
      }
      const repo = repoKey(d.repo ?? (o.repo_id ? nameOf.get(o.repo_id) : ""));
      const pr = typeof d.pr_number === "number" ? d.pr_number : Number(/PR #(\d+)/.exec(o.reason ?? "")?.[1] ?? NaN);
      if (!repo || !Number.isFinite(pr)) continue;
      const k = `${repo}:${pr}`;
      if (!attention.has(k)) attention.set(k, { reason: o.reason ?? "人の判断が要ります", at: o.created_at });
    }
  }

  const names = await loadAppNames(env);
  const out: CaseOut[] = [];
  for (const c of rows) {
    const cls = classes.get(c.repo_id)!;
    const stages: Stage[] = [];
    // ① プッシュ
    stages.push({ key: "push", state: "done", at: c.created_at });
    // ② PR（PR の検査。公開・TestFlight の分類は除く）
    if (c.pr_number === null) stages.push({ key: "pr", state: c.state === "open" ? "waiting" : "na" });
    else {
      const checks = (c.head_sha ? (runsBySha.get(`${c.repo_id}:${c.head_sha}`) ?? []) : []).filter((r) => !classifyWorkflow(r.workflow_file, r.workflow_name));
      const s = combine("pr", checks);
      stages.push(s ?? { key: "pr", state: "done", at: c.created_at });
    }
    // ③ マージ
    if (c.state === "merged") stages.push({ key: "merge", state: "done", ...(c.merged_at ? { at: c.merged_at } : {}) });
    else if (c.state === "closed") stages.push({ key: "merge", state: "na", reason: "マージせずに閉じました" });
    else if (c.pr_number === null) stages.push({ key: "merge", state: "waiting" });
    else {
      const am = autos.get(`${c.repo_id}:${c.pr_number}`);
      const at = attention.get(`${repoKey(c.full_name)}:${c.pr_number}`);
      if (am && am.status === "stopped") stages.push({ key: "merge", state: "failed", reason: am.reason ?? "自動マージが止まりました" });
      else if (at) stages.push({ key: "merge", state: "failed", reason: at.reason, at: at.at });
      else if (am && (am.status === "waiting" || am.status === "merging")) stages.push({ key: "merge", state: "running", started_at: am.created_at, ...(am.reason ? { reason: am.reason } : {}) });
      else stages.push({ key: "merge", state: "waiting", ...(c.draft ? { reason: "下書きの PR です" } : {}) });
    }
    // ④ 公開 ⑤ TestFlight
    for (const key of ["deploy", "testflight"] as const) {
      const has = key === "deploy" ? cls.deploy : cls.testflight;
      const onPush = key === "deploy" ? cls.deployOnPush : cls.testflightOnPush;
      if (!has) {
        stages.push({ key, state: "na", reason: key === "deploy" ? "このリポジトリに公開の定義がありません" : "このリポジトリに TestFlight の定義がありません" });
        continue;
      }
      if (c.state === "closed") {
        stages.push({ key, state: "na", reason: "マージせずに閉じました" });
        continue;
      }
      if (c.state !== "merged") {
        stages.push({ key, state: "waiting" });
        continue;
      }
      const bySha = (c.merge_sha ? (runsBySha.get(`${c.repo_id}:${c.merge_sha}`) ?? []) : []).filter((r) => classifyWorkflow(r.workflow_file, r.workflow_name) === key && !wasSkipped(r));
      const after = bySha.length > 0 || (c.merged_at ?? 0) < laterSince ? [] : later.filter((r) => r.repo_id === c.repo_id && r.branch === c.default_branch && r.created_at >= (c.merged_at ?? now) && classifyWorkflow(r.workflow_file, r.workflow_name) === key && !wasSkipped(r)).slice(0, 1);
      const s = await sendStage(env, key, bySha.length > 0 ? bySha : after, c.default_branch, tz, now);
      if (s) stages.push(s);
      else if (now - (c.merged_at ?? c.updated_at) > (onPush ? PUSH_GRACE_MS : MANUAL_GRACE_MS)) stages.push({ key, state: "na", reason: "この変更では動きませんでした" });
      else stages.push({ key, state: "waiting", ...(onPush ? {} : { reason: "手動で動かす定義です" }) });
    }
    const finished = c.state === "closed" || stages.every((s) => s.state === "done" || s.state === "na");
    const lastAt = Math.max(c.updated_at, ...stages.map((s) => s.at ?? s.started_at ?? 0));
    out.push({
      id: c.id,
      repo: c.full_name,
      app: appName(names, c.full_name),
      branch: c.branch,
      pr_number: c.pr_number,
      title: c.title,
      state: c.state,
      draft: c.draft === 1,
      stages,
      created_at: c.created_at,
      updated_at: lastAt,
      finished,
      archived: finished && now - lastAt > ARCHIVE_AFTER_MS,
    });
  }
  const list = opts.includeArchived ? out : out.filter((c) => !c.archived);
  // 失敗の理由は、画面・通知と同じ文にする（「〜が失敗しました」だけの表示をしない）
  const jobsOf = async (id: string) => (await env.DB.prepare("SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at, id").bind(id).all<JobRow>()).results;
  for (const c of list) {
    for (const s of c.stages) {
      if (s.state === "running" && s.run_id && (await jobsOf(s.run_id)).some((j) => (JSON.parse(j.spec) as JobSpec).top !== undefined)) s.top = true;
      if (s.state !== "failed" || !s.run_id) continue;
      const run = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(s.run_id).first<FullRunRow>();
      if (!run || run.conclusion === "cancelled") continue;
      s.reason = await failureSentence(env, run, await jobsOf(run.id));
    }
  }
  return list.sort((a, b) => caseRank(a) - caseRank(b) || b.updated_at - a.updated_at);
}
