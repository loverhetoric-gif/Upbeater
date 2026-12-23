/**
 * GitHub 操作（ブランチ作成 → コミット → PR → マージ）
 * - 各フェーズは冪等。途中結果を github_requests に保存し、失敗したフェーズから再開する
 * - 依頼 ID で重複を検知し、完了済みなら既存の結果を返す
 * - 未登録のリポジトリは、GitHub App が届けばその場で自動登録して操作する。既定ブランチ（main）への直接書き込みは禁止し、PR 経由のみとする
 * - 失敗は「フェーズ・理由・再試行の可否・人の判断の要否・具体的な内容」として返す。確認画面は介さない
 * - 作ったコミットと PR は requested_refs に記録し、Upbeater 自身の書き込みでもイベントとして扱う（利用者の依頼のため）
 */
import { resolveAfterGitHubSuccess } from "./attention";
import { sha256Hex } from "./crypto";
import type { Env } from "./env";
import { GitHubError, parseRepo, type GitHubClient, type PullRequest, type RepoRef, type TreeEntry } from "./github";
import { evaluateAutoMerge, reserveAutoMerge, type MergeMethod } from "./automerge";
import type { RepoRow } from "./env";
import { mergeGated, type MergeEntry } from "./mergegate";
import { recordOperation } from "./operations";
import { syncDefaultBranchDefinitions } from "./coordinator";
import { refusalParts, refusalText, REFUSALS, type RefusalBody, type RefusalTarget } from "./refusal";

export class OpError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly opts: { retryable?: boolean; needsHuman?: boolean; details?: unknown } = {},
  ) {
    super(message);
  }
}

/** マージを断る時の OpError。何を・なぜ・今の状態・進め方の 4 点を文面に入れ、details.refusal にも同じ内容を残す */
export function refuse(code: string, target: RefusalTarget, body: RefusalBody, opts: { retryable?: boolean; needsHuman?: boolean; details?: unknown; kind?: "merge" | "auto_merge" } = {}): OpError {
  const { kind, details, ...rest } = opts;
  const base = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  return new OpError(code, refusalText(target, body, kind), { ...rest, details: { ...base, refusal: refusalParts(target, body, kind) } });
}

export interface OpFailure {
  ok: false;
  request_id: string;
  stage: string;
  code: string;
  reason: string;
  retryable: boolean;
  needs_human: boolean;
  details?: unknown;
}
export interface OpSuccess {
  ok: true;
  request_id: string;
  result: Record<string, unknown>;
  /** 同じ依頼が完了済みだったため、既存の結果を返した */
  duplicate?: boolean;
  /** 前回失敗したフェーズから再開した */
  resumed?: boolean;
}
export type OpResult = OpSuccess | OpFailure;

export interface OpContext {
  env: Env;
  gh: GitHubClient;
  owner_id: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type State = Record<string, unknown>;

interface Stages {
  state: State;
  /** フェーズの完了を保存する（同じ依頼の再実行ではこのフェーズを飛ばす） */
  done(stage: string, patch: State): Promise<void>;
  /** いま実行中のフェーズ（失敗の報告に使う） */
  stage: string;
  /** この依頼の ID（自動マージの予約と結びつける） */
  request_id: string;
}

/** 実行中とみなす時間。これを過ぎた running は中断とみなして再開できる */
const RUNNING_LEASE_MS = 2 * 60_000;

export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** 依頼の対象の PR 番号（入力の number、途中結果・結果の pr_number・number）。無ければ null */
function prOf(input: Record<string, unknown>, state: Record<string, unknown>, result: Record<string, unknown> | null): number | null {
  for (const v of [input.number, state.pr_number, result?.number, result?.pr_number]) if (typeof v === "number" && Number.isInteger(v)) return v;
  return null;
}

async function runRequest(ctx: OpContext, tool: string, requestId: string | undefined, input: Record<string, unknown>, body: (r: Stages) => Promise<Record<string, unknown>>): Promise<OpResult> {
  const { env, owner_id } = ctx;
  const now = ctx.now ?? Date.now;
  const inputHash = await sha256Hex(stableStringify({ tool, input }));
  // 依頼 ID が無ければ、内容から決める（同じ内容の依頼は同じ依頼とみなす）
  const id = requestId || `auto-${inputHash.slice(0, 32)}`;

  let state: State = {};
  let resumed = false;
  const existing = await env.DB.prepare("SELECT * FROM github_requests WHERE owner_id = ? AND request_id = ?")
    .bind(owner_id, id)
    .first<{ tool: string; input_hash: string; status: string; state: string; result: string | null; updated_at: number }>();

  const fail = (stage: string, code: string, reason: string, o: Partial<OpFailure> = {}): OpFailure => ({
    ok: false,
    request_id: id,
    stage,
    code,
    reason,
    retryable: o.retryable ?? false,
    needs_human: o.needs_human ?? false,
    ...(o.details !== undefined ? { details: o.details } : {}),
  });

  if (existing) {
    if (existing.input_hash !== inputHash || existing.tool !== tool) {
      return fail("request", "request_id_conflict", "同じ依頼 ID で別の内容が依頼されました。新しい依頼 ID を使ってください");
    }
    if (existing.status === "succeeded") return { ok: true, request_id: id, result: JSON.parse(existing.result ?? "{}") as Record<string, unknown>, duplicate: true };
    if (existing.status === "running" && existing.updated_at > now() - RUNNING_LEASE_MS) {
      return fail("request", "in_progress", "同じ依頼を実行中です。しばらくしてから同じ依頼 ID で確かめてください", { retryable: true });
    }
    // 失敗・中断した依頼は、保存した途中結果から再開する（running への切り替えは競合に強くする）
    const claim = await env.DB.prepare("UPDATE github_requests SET status = 'running', updated_at = ? WHERE owner_id = ? AND request_id = ? AND updated_at = ? AND status != 'succeeded'")
      .bind(now(), owner_id, id, existing.updated_at)
      .run();
    if ((claim.meta.changes ?? 0) !== 1) return fail("request", "in_progress", "同じ依頼を実行中です", { retryable: true });
    state = JSON.parse(existing.state) as State;
    resumed = true;
  } else {
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO github_requests (owner_id, request_id, tool, input_hash, status, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', '{}', ?, ?)`,
    )
      .bind(owner_id, id, tool, inputHash, now(), now())
      .run();
    if ((ins.meta.changes ?? 0) !== 1) return fail("request", "in_progress", "同じ依頼を実行中です", { retryable: true });
  }

  const repo = typeof input.repo === "string" ? input.repo : null;
  const stages: Stages = {
    state,
    stage: "start",
    request_id: id,
    async done(stage, patch) {
      Object.assign(state, patch);
      await env.DB.prepare("UPDATE github_requests SET stage = ?, state = ?, updated_at = ? WHERE owner_id = ? AND request_id = ?").bind(stage, JSON.stringify(state), now(), owner_id, id).run();
      await recordOperation(env, { owner_id, kind: "github", stage, status: "ok", detail: { tool, request_id: id, repo, ...patch } });
    },
  };

  try {
    const result = await body(stages);
    await env.DB.prepare("UPDATE github_requests SET status = 'succeeded', stage = 'done', result = ?, error = NULL, updated_at = ? WHERE owner_id = ? AND request_id = ?")
      .bind(JSON.stringify(result), now(), owner_id, id)
      .run();
    // 後の成功で、同じリポジトリ・PR の要対応を外す（docs/DESIGN.md「要対応の整理」）
    const donePr = prOf(input, state, result);
    await resolveAfterGitHubSuccess(env, owner_id, repo, donePr, tool, now()).catch(() => console.error("要対応を外せませんでした"));
    return { ok: true, request_id: id, result, ...(resumed ? { resumed: true } : {}) };
  } catch (e) {
    let f: OpFailure;
    if (e instanceof OpError) f = fail(stages.stage, e.code, e.message, { retryable: e.opts.retryable, needs_human: e.opts.needsHuman, details: e.opts.details });
    else if (e instanceof GitHubError) {
      f = fail(stages.stage, e.retryable ? "github_unavailable" : "github_error", e.message, {
        retryable: e.retryable,
        needs_human: e.needsHuman,
        details: { http_status: e.status, ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}) },
      });
    } else f = fail(stages.stage, "internal_error", "一時的な内部エラー", { retryable: true });
    await env.DB.prepare("UPDATE github_requests SET status = 'failed', stage = ?, error = ?, updated_at = ? WHERE owner_id = ? AND request_id = ?")
      .bind(stages.stage, JSON.stringify(f), now(), owner_id, id)
      .run();
    const failedPr = prOf(input, state, null);
    await recordOperation(env, {
      owner_id,
      kind: "github",
      stage: stages.stage,
      status: "failed",
      reason: f.reason,
      retryable: f.retryable,
      needs_human: f.needs_human,
      detail: { tool, request_id: id, repo, code: f.code, ...(failedPr !== null ? { pr_number: failedPr } : {}) },
    });
    return f;
  }
}

// ───────── 入力の検証 ─────────

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,200}(?<![\/.])$/;

export function checkRepoName(repo: string): RepoRef {
  if (!REPO.test(repo)) throw new OpError("invalid_input", "リポジトリは owner/name の形式で指定してください");
  return parseRepo(repo.toLowerCase());
}

export function checkBranchName(b: string): string {
  if (!BRANCH.test(b) || b.endsWith(".lock")) throw new OpError("invalid_input", `ブランチ名「${b}」は使えません`);
  return b;
}

export interface FileChange {
  path: string;
  /** 書き込む内容。delete が true なら省略 */
  content?: string;
  encoding?: "utf-8" | "base64";
  delete?: boolean;
}

const MAX_FILES = 100;
const MAX_FILE_BYTES = 1024 * 1024;

export function checkFiles(files: FileChange[]): FileChange[] {
  if (files.length === 0 || files.length > MAX_FILES) throw new OpError("invalid_input", `ファイルは 1〜${MAX_FILES} 件で指定してください`);
  const seen = new Set<string>();
  for (const f of files) {
    const p = f.path;
    if (!p || p.length > 400 || p.startsWith("/") || p.endsWith("/") || p.split("/").some((s) => s === "" || s === "." || s === ".." || s === ".git")) {
      throw new OpError("invalid_input", `パス「${p}」は使えません`);
    }
    if (seen.has(p)) throw new OpError("invalid_input", `パス「${p}」が重複しています`);
    seen.add(p);
    if (!f.delete && typeof f.content !== "string") throw new OpError("invalid_input", `「${p}」の内容がありません`);
    if ((f.content?.length ?? 0) > MAX_FILE_BYTES * 1.4) throw new OpError("invalid_input", `「${p}」が大きすぎます（1 MB まで）`);
  }
  return files;
}

/**
 * リポジトリを Upbeater の管理下に置く。未登録なら GitHub App が届くか確かめ、その場で登録する（register_repo と同じ処理）。
 * 既に登録済みなら何もしない。受け入れの範囲は既存の認証（ALLOWED_GITHUB_USERS と GitHub App が届くリポジトリ）のまま
 */
export async function ensureRepo(ctx: OpContext, repo: RepoRef, opts: { trigger_on_own_commits?: boolean } = {}): Promise<{ id: string; default_branch: string; created: boolean; sync: { synced: true; workflows: number; sha: string } | { synced: false; sync_error?: string } }> {
  const full = `${repo.owner}/${repo.name}`;
  const find = () => ctx.env.DB.prepare("SELECT id, default_branch FROM repos WHERE owner_id = ? AND full_name = ?").bind(ctx.owner_id, full).first<{ id: string; default_branch: string }>();
  const existing = await find();
  if (existing) return { ...existing, created: false, sync: { synced: false } };
  let def: string;
  try {
    def = await ctx.gh.getDefaultBranch(repo);
  } catch (e) {
    if (e instanceof GitHubError && !e.retryable) {
      throw new OpError("app_not_installed", `${full} を読めません。GitHub App（Upbeater）をこのリポジトリに入れてください`, { needsHuman: true, details: { http_status: e.status } });
    }
    throw e;
  }
  const id = crypto.randomUUID();
  // 同時に 2 つの依頼が来ても行は 1 つだけにする（UNIQUE 制約）
  const ins = await ctx.env.DB.prepare("INSERT OR IGNORE INTO repos (id, owner_id, full_name, default_branch, trigger_on_own_commits, created_at, auto_merge_enabled) VALUES (?, ?, ?, ?, ?, ?, 1)")
    .bind(id, ctx.owner_id, full, def, opts.trigger_on_own_commits === true ? 1 : 0, (ctx.now ?? Date.now)())
    .run();
  if ((ins.meta?.changes ?? 1) === 0) {
    const row = await find();
    if (row) return { ...row, created: false, sync: { synced: false } };
  }
  await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: id, kind: "repo", stage: "register", status: "ok", detail: { repo: full } });
  // 登録と同時に既定ブランチの定義と定期実行を読み込む（読めなくても登録は成功させる。実行は作らない）
  let sync: { synced: true; workflows: number; sha: string } | { synced: false; sync_error?: string };
  try {
    const row = await ctx.env.DB.prepare("SELECT * FROM repos WHERE id = ?").bind(id).first<RepoRow>();
    const r = row ? await syncDefaultBranchDefinitions(ctx.env, row, ctx.gh) : null;
    sync = r ? { synced: true, ...r } : { synced: false, sync_error: "既定ブランチが見つかりません" };
  } catch (e) {
    sync = { synced: false, sync_error: e instanceof Error ? e.message : "定義を読み込めませんでした" };
  }
  return { id, default_branch: def, created: true, sync };
}

async function assertAllowed(ctx: OpContext, repo: RepoRef): Promise<void> {
  await ensureRepo(ctx, repo);
}

/** 自動マージの予約は、持ち主がリポジトリで有効にしている時だけ受け付ける（AI は有効にできない） */
async function assertAutoMergeEnabled(ctx: OpContext, repo: RepoRef): Promise<RepoRow> {
  const row = await ctx.env.DB.prepare("SELECT * FROM repos WHERE owner_id = ? AND full_name = ?").bind(ctx.owner_id, `${repo.owner}/${repo.name}`).first<RepoRow>();
  if (!row || row.auto_merge_enabled !== 1) {
    throw refuse("auto_merge_disabled", { repo: `${repo.owner}/${repo.name}` }, REFUSALS.autoMergeDisabled(), { needsHuman: true, kind: "auto_merge" });
  }
  return row;
}

/** 利用者の依頼で作ったコミット・PR を記録する（Upbeater 自身の書き込みでもイベントとして扱うため） */
async function markRequested(ctx: OpContext, repo: RepoRef, kind: "commit" | "pull", value: string): Promise<void> {
  await ctx.env.DB.prepare("INSERT OR IGNORE INTO requested_refs (owner_id, repo_full_name, kind, value, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(ctx.owner_id, `${repo.owner}/${repo.name}`, kind, value, (ctx.now ?? Date.now)())
    .run();
}

function toBase64Utf8(text: string): string {
  let s = "";
  for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
  return btoa(s);
}

// ───────── 各フェーズ（冪等） ─────────

async function stageBranch(ctx: OpContext, r: Stages, repo: RepoRef, branch: string, from?: string): Promise<void> {
  if (r.state.branch_ready) return;
  r.stage = "create_branch";
  const def = await ctx.gh.getDefaultBranch(repo);
  if (branch === def) throw new OpError("direct_write_forbidden", `既定ブランチ（${def}）は作業ブランチにできません`);
  const base = from ?? def;
  const existing = await ctx.gh.getBranchHead(repo, branch);
  if (existing) {
    await r.done("create_branch", { branch_ready: true, default_branch: def, branch_created: false, branch_sha: existing });
    return;
  }
  const baseSha = await ctx.gh.getBranchHead(repo, base);
  if (!baseSha) throw new OpError("branch_not_found", `元のブランチ「${base}」が見つかりません`, { needsHuman: true });
  const res = await ctx.gh.createBranch(repo, branch, baseSha);
  await r.done("create_branch", { branch_ready: true, default_branch: def, branch_created: res === "created", branch_sha: baseSha });
}

async function stageCommit(ctx: OpContext, r: Stages, repo: RepoRef, branch: string, message: string, files: FileChange[]): Promise<void> {
  if (r.state.commit_pushed) return;
  r.stage = "commit_files";
  const def = (r.state.default_branch as string | undefined) ?? (await ctx.gh.getDefaultBranch(repo));
  if (branch === def) throw new OpError("direct_write_forbidden", `既定ブランチ（${def}）への直接書き込みは禁止です。作業ブランチに書き込み、PR を経由してください`);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!r.state.commit_sha) {
      const head = await ctx.gh.getBranchHead(repo, branch);
      if (!head) throw new OpError("branch_not_found", `ブランチ「${branch}」が見つかりません`, { needsHuman: true });
      const baseTree = await ctx.gh.getCommitTree(repo, head);
      const entries: TreeEntry[] = [];
      for (const f of files) {
        if (f.delete) entries.push({ path: f.path, sha: null });
        else entries.push({ path: f.path, sha: await ctx.gh.createBlob(repo, f.encoding === "base64" ? f.content! : toBase64Utf8(f.content!)) });
      }
      const tree = await ctx.gh.createTree(repo, baseTree, entries);
      const commit = await ctx.gh.createCommit(repo, message, tree, [head]);
      // ブランチを進める前に記録する（push のイベントより先に記録が済んでいるように）
      await markRequested(ctx, repo, "commit", commit);
      await r.done("commit_created", { commit_sha: commit, commit_parent: head });
    }
    const commit = r.state.commit_sha as string;
    const res = await ctx.gh.updateBranch(repo, branch, commit);
    if (res === "updated" || (await ctx.gh.getBranchHead(repo, branch)) === commit) {
      await r.done("commit_pushed", { commit_pushed: true });
      return;
    }
    // 他の書き込みでブランチが先に進んでいた：新しい先頭の上に作り直す
    await r.done("commit_rebuild", { commit_sha: null });
  }
  throw new OpError("branch_moving", "ブランチが他の書き込みで更新され続けているため、コミットできませんでした", { retryable: true });
}

async function stagePull(ctx: OpContext, r: Stages, repo: RepoRef, head: string, base: string | undefined, title: string, body: string): Promise<PullRequest> {
  r.stage = "open_pr";
  if (typeof r.state.pr_number === "number") return ctx.gh.getPull(repo, r.state.pr_number);
  const def = (r.state.default_branch as string | undefined) ?? (await ctx.gh.getDefaultBranch(repo));
  const target = base ?? def;
  if (head === target) throw new OpError("invalid_input", "PR の元と先が同じブランチです");
  let pr = await ctx.gh.createPull(repo, { head, base: target, title, body });
  if (pr === "exists") {
    const found = await ctx.gh.findOpenPull(repo, head, target);
    if (!found) throw new OpError("pr_not_found", "PR が既にあると言われましたが、見つかりません", { retryable: true });
    pr = found;
  }
  await markRequested(ctx, repo, "pull", String(pr.number));
  await r.done("open_pr", { pr_number: pr.number, pr_url: pr.html_url, base_branch: target });
  return pr;
}

/**
 * マージを WORLD ruler. だけに任せるリポジトリ（mergegate.ts）で、既定のブランチへのマージを断る。
 * マージ済み・閉じた PR と、既定のブランチに入らない PR（積み上げの PR。後で既定のブランチへ出す時に WORLD ruler. の検査を通る）は今までどおり
 */
async function refuseGated(ctx: OpContext, repo: RepoRef, n: number, entry: MergeEntry, target: () => RefusalTarget, setTitle: (t: string) => void): Promise<void> {
  const full = `${repo.owner}/${repo.name}`;
  if (!mergeGated(ctx.env, entry, full)) return;
  const pr = await ctx.gh.getPull(repo, n);
  if (pr.title) setTitle(pr.title);
  if (pr.merged || pr.state !== "open") return;
  const row = await ctx.env.DB.prepare("SELECT default_branch FROM repos WHERE owner_id = ? AND full_name = ?").bind(ctx.owner_id, full).first<{ default_branch: string }>();
  if (row && pr.base_ref !== row.default_branch) return;
  throw refuse("merge_gate", target(), REFUSALS.gated("PR は残してあります。マージも公開もまだ行われていません"), { details: { entry, pr_number: n, pr_url: pr.html_url } });
}

async function stageMerge(ctx: OpContext, r: Stages, repo: RepoRef, n: number, method: "merge" | "squash" | "rebase", entry: MergeEntry): Promise<string> {
  r.stage = "merge_pr";
  if (typeof r.state.merged_sha === "string") return r.state.merged_sha;
  const full = `${repo.owner}/${repo.name}`;
  // 断る時は、リポジトリ名・PR 番号・題名・理由・今の状態・進め方を必ず添える（題名は PR を読めた時から分かる）
  let title: string | undefined;
  const target = (): RefusalTarget => ({ repo: full, number: n, title });
  try {
    await refuseGated(ctx, repo, n, entry, target, (t) => (title = t));
    return await mergeLoop(ctx, r, repo, n, method, target, (t) => (title = t));
  } catch (e) {
    // GitHub の失敗も、理由と進め方つきで返す（OpError はすでに 4 点が入っている）
    if (e instanceof GitHubError) {
      if (e.status === 404) throw refuse("pr_not_found", target(), REFUSALS.notFound(n), { needsHuman: true, details: { http_status: 404 } });
      if (e.retryable) throw refuse("github_unavailable", target(), REFUSALS.githubBusy(), { retryable: true, details: { http_status: e.status, ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}) } });
      throw refuse("github_error", target(), REFUSALS.github(e.status, e.message), { needsHuman: e.needsHuman, details: { http_status: e.status } });
    }
    throw e;
  }
}

async function mergeLoop(ctx: OpContext, r: Stages, repo: RepoRef, n: number, method: "merge" | "squash" | "rebase", target: () => RefusalTarget, setTitle: (t: string) => void): Promise<string> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  // GitHub に短い間隔で問い合わせ続けない（2026-11 に自動の連続アクセスでアカウントが止められた）。5 秒・10 秒…と間をあける
  const poll = Number(ctx.env.GITHUB_POLL_MS ?? "5000") || 5000;
  // マージの push をイベントとして扱えるように、先に PR を記録する
  await markRequested(ctx, repo, "pull", String(n));
  let updatedOnce = false;

  for (let attempt = 1; attempt <= 6; attempt++) {
    const pr = await ctx.gh.getPull(repo, n);
    if (pr.title) setTitle(pr.title);
    if (pr.merged) {
      await r.done("merge_pr", { merged_sha: pr.merge_commit_sha ?? "" });
      return pr.merge_commit_sha ?? "";
    }
    if (pr.state !== "open") throw refuse("pr_closed", target(), REFUSALS.closed(false), { needsHuman: true, details: { pr_url: pr.html_url } });
    if (pr.mergeable === null || pr.mergeable_state === "unknown") {
      await sleep(poll * attempt); // GitHub が判定を計算中
      continue;
    }
    if (pr.mergeable_state === "draft") throw refuse("pr_draft", target(), REFUSALS.draft(false), { needsHuman: true, details: { pr_url: pr.html_url } });

    if (pr.mergeable_state === "dirty" || pr.mergeable_state === "behind") {
      // まず base（main）を取り込んで再試行する
      if (!updatedOnce) {
        updatedOnce = true;
        const u = await ctx.gh.updatePullBranch(repo, n, pr.head_sha);
        await r.done("update_branch", { base_merged: u === "updated" });
        if (u === "updated") {
          await sleep(poll);
          continue;
        }
      }
      if (pr.mergeable_state === "behind") throw refuse("update_failed", target(), REFUSALS.behind(pr.base_ref), { retryable: true, details: { pr_url: pr.html_url } });
      // 解消できない衝突：PR を残し、衝突しうるファイルを具体的に返す
      const prFiles = new Set(await ctx.gh.listPullFiles(repo, n));
      const baseFiles = await ctx.gh.compareFiles(repo, pr.head_sha, pr.base_ref);
      const conflicting = baseFiles.filter((f) => prFiles.has(f));
      throw refuse("merge_conflict", target(), REFUSALS.conflict(pr.base_ref, conflicting), {
        needsHuman: true,
        details: { pr_url: pr.html_url, conflicting_files: conflicting },
      });
    }

    if (pr.mergeable_state === "blocked") {
      const checks = await ctx.gh.getChecks(repo, pr.head_sha);
      const failing = checks.filter((c) => c.state === "failure").map((c) => c.name);
      const pending = checks.filter((c) => c.state === "pending").map((c) => c.name);
      const conditions: string[] = [];
      if (failing.length) conditions.push(`失敗した必須の検査：${failing.join("、")}`);
      if (pending.length) conditions.push(`完了していない検査：${pending.join("、")}`);
      if (!failing.length && !pending.length) conditions.push("必須のレビュー（承認）またはブランチ保護の条件を満たしていません");
      const body = failing.length ? REFUSALS.checksFailed(failing, true) : pending.length ? REFUSALS.checksPending(pending) : REFUSALS.protection();
      throw refuse("requirements_not_met", target(), body, {
        retryable: failing.length === 0 && pending.length > 0,
        needsHuman: failing.length > 0 || pending.length === 0,
        details: { pr_url: pr.html_url, conditions, failing_checks: failing, pending_checks: pending },
      });
    }

    const m = await ctx.gh.mergePull(repo, n, { sha: pr.head_sha, method });
    if (m.merged) {
      await markRequested(ctx, repo, "commit", m.sha);
      await r.done("merge_pr", { merged_sha: m.sha });
      return m.sha;
    }
    if (m.reason === "head_changed") continue; // 判定の間に PR が更新された
    throw refuse("not_mergeable", target(), REFUSALS.notMergeable(m.message), { needsHuman: true, details: { pr_url: pr.html_url } });
  }
  throw refuse("mergeability_unknown", target(), REFUSALS.unknownMergeability(), { retryable: true });
}

/** 自動マージを予約する（冪等）。予約したらすぐ 1 度評価する（検査が済んでいる PR はそのままマージされる） */
async function stageAutoMerge(ctx: OpContext, r: Stages, repo: RepoRef, pr: PullRequest, method: MergeMethod | undefined): Promise<Record<string, unknown>> {
  r.stage = "auto_merge";
  const full = `${repo.owner}/${repo.name}`;
  if (mergeGated(ctx.env, "auto_merge", full)) {
    // PR は今までどおり作り、予約だけを断る。断った記録は operations に残す
    const reason = refusalText({ repo: full, number: pr.number, title: pr.title }, REFUSALS.gated("PR は作ってあります。自動マージの予約はしていません"), "auto_merge");
    if (!r.state.auto_merge_refused) {
      const id = await ctx.env.DB.prepare("SELECT id FROM repos WHERE owner_id = ? AND full_name = ?").bind(ctx.owner_id, full).first<{ id: string }>();
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: id?.id ?? null, kind: "auto_merge", stage: "refused", status: "ok", reason, detail: { code: "merge_gate", pr_number: pr.number, request_id: r.request_id } });
      await r.done("auto_merge_refused", { auto_merge_refused: true });
    }
    return { reserved: false, code: "merge_gate", reason };
  }
  const row = await assertAutoMergeEnabled(ctx, repo);
  if (!r.state.auto_merge_reserved) {
    const fresh = await ctx.gh.getPull(repo, pr.number);
    await reserveAutoMerge(ctx.env, { owner_id: ctx.owner_id, repo: row, pr: fresh, method, request_id: r.request_id }, (ctx.now ?? Date.now)());
    await r.done("auto_merge_reserved", { auto_merge_reserved: true });
  }
  let outcome = "reserved";
  try {
    outcome = await evaluateAutoMerge(ctx.env, ctx.gh, row.id, pr.number, (ctx.now ?? Date.now)());
  } catch {
    // 評価の失敗で予約は失わない（Webhook・Cron が続きを評価する）
  }
  const st = await ctx.env.DB.prepare("SELECT status, code, reason FROM auto_merges WHERE repo_id = ? AND pr_number = ?").bind(row.id, pr.number).first<{ status: string; code: string | null; reason: string | null }>();
  return { reserved: true, method: method ?? row.auto_merge_method, status: st?.status ?? "waiting", ...(st?.reason ? { reason: st.reason } : {}), outcome, note: "検査が通ったら Upbeater がマージします。状況は get_request・list_operations（kind: auto_merge）で確かめられます" };
}

// ───────── 公開する操作 ─────────

export async function createBranchOp(ctx: OpContext, a: { repo: string; branch: string; from?: string; request_id?: string }): Promise<OpResult> {
  return runRequest(ctx, "create_branch", a.request_id, { repo: a.repo.toLowerCase(), branch: a.branch, from: a.from }, async (r) => {
    const repo = checkRepoName(a.repo);
    checkBranchName(a.branch);
    if (a.from) checkBranchName(a.from);
    await assertAllowed(ctx, repo);
    await stageBranch(ctx, r, repo, a.branch, a.from);
    return { branch: a.branch, created: r.state.branch_created, sha: r.state.branch_sha };
  });
}

export async function commitFilesOp(ctx: OpContext, a: { repo: string; branch: string; message: string; files: FileChange[]; request_id?: string }): Promise<OpResult> {
  return runRequest(ctx, "commit_files", a.request_id, { repo: a.repo.toLowerCase(), branch: a.branch, message: a.message, files: a.files }, async (r) => {
    const repo = checkRepoName(a.repo);
    checkBranchName(a.branch);
    checkFiles(a.files);
    await assertAllowed(ctx, repo);
    await stageCommit(ctx, r, repo, a.branch, a.message, a.files);
    return { branch: a.branch, commit_sha: r.state.commit_sha };
  });
}

export async function openPrOp(
  ctx: OpContext,
  a: { repo: string; head: string; base?: string; title: string; body?: string; auto_merge?: boolean; method?: MergeMethod; request_id?: string },
): Promise<OpResult> {
  // auto_merge を指定しない依頼は、これまでと同じ内容として扱う（既存の依頼 ID の照合を変えない）
  return runRequest(ctx, "open_pr", a.request_id, { repo: a.repo.toLowerCase(), head: a.head, base: a.base, title: a.title, body: a.body, ...(a.auto_merge ? { auto_merge: true, method: a.method } : {}) }, async (r) => {
    const repo = checkRepoName(a.repo);
    checkBranchName(a.head);
    if (a.base) checkBranchName(a.base);
    await assertAllowed(ctx, repo);
    if (a.auto_merge && !mergeGated(ctx.env, "auto_merge", `${repo.owner}/${repo.name}`)) await assertAutoMergeEnabled(ctx, repo);
    const pr = await stagePull(ctx, r, repo, a.head, a.base, a.title, a.body ?? "");
    const out: Record<string, unknown> = { number: pr.number, url: pr.html_url, base: r.state.base_branch };
    if (a.auto_merge) out.auto_merge = await stageAutoMerge(ctx, r, repo, pr, a.method);
    return out;
  });
}

/** マージの前提（リポジトリ名の形・リポジトリを読めること）。満たさない時も、4 点つきで断る */
async function refuseMergeSetup(ctx: OpContext, repoName: string, n: number): Promise<RepoRef> {
  const label = String(repoName ?? "").toLowerCase();
  let repo: RepoRef;
  try {
    repo = checkRepoName(repoName);
  } catch (e) {
    if (e instanceof OpError) throw refuse(e.code, { repo: label, number: n }, REFUSALS.invalidInput(e.message), e.opts);
    throw e;
  }
  try {
    await assertAllowed(ctx, repo);
  } catch (e) {
    if (e instanceof OpError && e.code === "app_not_installed") throw refuse(e.code, { repo: `${repo.owner}/${repo.name}`, number: n }, REFUSALS.appNotInstalled(`${repo.owner}/${repo.name}`), e.opts);
    throw e;
  }
  return repo;
}

export async function mergePrOp(ctx: OpContext, a: { repo: string; number: number; method?: "merge" | "squash" | "rebase"; request_id?: string }): Promise<OpResult> {
  return runRequest(ctx, "merge_pr", a.request_id, { repo: a.repo.toLowerCase(), number: a.number, method: a.method }, async (r) => {
    const repo = await refuseMergeSetup(ctx, a.repo, a.number);
    const sha = await stageMerge(ctx, r, repo, a.number, a.method ?? "squash", "merge_pr");
    return { number: a.number, merged: true, merge_commit_sha: sha };
  });
}

export interface ShipInput {
  repo: string;
  branch: string;
  title: string;
  message?: string;
  body?: string;
  base?: string;
  files: FileChange[];
  merge?: boolean;
  method?: "merge" | "squash" | "rebase";
  /** true なら即時にマージせず、検査が通ったら Upbeater がマージするよう予約する（リポジトリの自動マージが有効な時だけ） */
  auto_merge?: boolean;
  request_id?: string;
}

/** ブランチ作成 → コミット → PR → マージを一続きで行う。失敗しても同じ依頼 ID で再実行すれば、失敗したフェーズから続ける */
export async function shipChangeOp(ctx: OpContext, a: ShipInput, tool = "ship_change"): Promise<OpResult> {
  const input = { ...a, repo: a.repo.toLowerCase(), request_id: undefined };
  return runRequest(ctx, tool, a.request_id, input, async (r) => {
    const repo = checkRepoName(a.repo);
    checkBranchName(a.branch);
    if (a.base) checkBranchName(a.base);
    checkFiles(a.files);
    if (a.auto_merge && a.merge === true) {
      throw refuse(
        "invalid_input",
        { repo: `${repo.owner}/${repo.name}` },
        {
          reason: "auto_merge（検査が通ったら自動でマージする予約）と merge: true（今すぐマージ）は同時に指定できません。どちらの意味でマージするか決められないまま、マージはしません",
          next: "予約したい時は auto_merge だけ、今すぐマージしたい時は merge: true だけを付けて、もう一度依頼してください",
        },
        {},
      );
    }
    await assertAllowed(ctx, repo);
    if (a.auto_merge && !mergeGated(ctx.env, "auto_merge", `${repo.owner}/${repo.name}`)) await assertAutoMergeEnabled(ctx, repo);
    await stageBranch(ctx, r, repo, a.branch, a.base);
    await stageCommit(ctx, r, repo, a.branch, a.message ?? a.title, a.files);
    const pr = await stagePull(ctx, r, repo, a.branch, a.base, a.title, a.body ?? "");
    const out: Record<string, unknown> = { branch: a.branch, commit_sha: r.state.commit_sha, pr_number: pr.number, pr_url: pr.html_url };
    if (a.auto_merge) {
      out.auto_merge = await stageAutoMerge(ctx, r, repo, pr, a.method);
      out.merged = false;
    } else if (a.merge !== false) {
      out.merge_commit_sha = await stageMerge(ctx, r, repo, pr.number, a.method ?? "squash", "ship_change");
      out.merged = true;
    }
    return out;
  });
}
