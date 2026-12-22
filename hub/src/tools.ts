/**
 * MCP のツール（ツール）。すべて呼び出した利用者（owner_id）のデータだけを扱う
 */
import { openAttentionCount, reopenOperations, resolveOperations } from "./attention";
import { listCases } from "./cases";
import { cancelAutoMerge } from "./automerge";
import { coordinatorCall, syncDefaultBranchDefinitions, type AfterMergeOutcome, type EventOutcome, type SendOutcome } from "./coordinator";
import { DEFAULT_TZ_MINUTES, explainRun, failureSentence, runKind } from "./failure-store";
import { runJobs } from "./runs";
import { delivered, deliveredSql } from "./outcome";
import { defaultInputs, isPlainSend, runnerOnline, sendMessage, storedWorkflows, type SendRequest, type SendResult } from "./send";
import { listTimeline, progressOf, timelineItem } from "./timeline";
import type { Env, JobRow, RepoRow, RunRow, SendKind } from "./env";
import { createGitHubClient, GitHubError, parseRepo, type GitHubClient } from "./github";
import { checkBranchName, checkRepoName, commitFilesOp, createBranchOp, ensureRepo, mergePrOp, openPrOp, OpError, shipChangeOp, type FileChange, type OpContext, type OpResult } from "./gitops";
import { HttpError } from "./http";
import { operationStatement, recordOperation } from "./operations";
import { sha256Hex } from "./crypto";
import { assembleLogs, parseSteps, RUNNER_ONLINE_MS } from "./routes/runner";
import { createSecretForm } from "./routes/secret-form";
import { createDeviceCode, targetsOf } from "./distribute";
import { createConsoleCode } from "./console";
import { apnsConfigured } from "./apns";
import { getNotifySettings, NOTIFY_DEFAULTS, registerPushDevice, setNotifySettings, unregisterPushDevice, type NotifySettings } from "./notify";
import { convertWorkflow, type ConvertResult } from "./workflow/convert";
import { effectiveWait, loadWaitSettings, planPatch, saveWaitSettings, SETTINGS_WORKFLOW, WAIT_DEFAULTS, WAIT_LIMITS } from "./testflight-settings";

// ───────── 入力の検証（JSON Schema の部分集合） ─────────

export type Schema =
  | { type: "string"; description?: string; enum?: readonly string[]; maxLength?: number }
  | { type: "integer"; description?: string; minimum?: number; maximum?: number }
  | { type: "boolean"; description?: string }
  | { type: "array"; description?: string; items: Schema; maxItems?: number }
  | { type: "object"; description?: string; properties: Record<string, Schema>; required?: readonly string[]; additionalProperties?: Schema | false };

export class InvalidParams extends Error {}

export function validate(schema: Schema, v: unknown, path = "引数"): unknown {
  switch (schema.type) {
    case "string":
      if (typeof v !== "string") throw new InvalidParams(`${path} は文字列です`);
      if (schema.maxLength !== undefined && v.length > schema.maxLength) throw new InvalidParams(`${path} が長すぎます`);
      if (schema.enum && !schema.enum.includes(v)) throw new InvalidParams(`${path} は ${schema.enum.join(" / ")} のいずれかです`);
      return v;
    case "integer":
      if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new InvalidParams(`${path} は整数です`);
      if (schema.minimum !== undefined && v < schema.minimum) throw new InvalidParams(`${path} は ${schema.minimum} 以上です`);
      if (schema.maximum !== undefined && v > schema.maximum) throw new InvalidParams(`${path} は ${schema.maximum} 以下です`);
      return v;
    case "boolean":
      if (typeof v !== "boolean") throw new InvalidParams(`${path} は true / false です`);
      return v;
    case "array":
      if (!Array.isArray(v)) throw new InvalidParams(`${path} は配列です`);
      if (schema.maxItems !== undefined && v.length > schema.maxItems) throw new InvalidParams(`${path} が多すぎます`);
      return v.map((x, i) => validate(schema.items, x, `${path}[${i}]`));
    case "object": {
      if (v === undefined) v = {};
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new InvalidParams(`${path} はオブジェクトです`);
      const o = v as Record<string, unknown>;
      for (const r of schema.required ?? []) if (o[r] === undefined || o[r] === null) throw new InvalidParams(`${path}.${r} が必要です`);
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(o)) {
        const s = schema.properties[k] ?? (schema.additionalProperties || undefined);
        if (!s) throw new InvalidParams(`${path}.${k} は使えない項目です`);
        if (val !== undefined && val !== null) out[k] = validate(s, val, `${path}.${k}`);
      }
      return out;
    }
  }
}

// ───────── ツールの定義 ─────────

export type ToolResult = { ok: boolean; [k: string]: unknown } | OpResult;

export interface ToolContext {
  env: Env;
  owner_id: string;
  /** Hub の URL（入力ページの URL を作る） */
  origin?: string;
  gh?: GitHubClient;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Extract<Schema, { type: "object" }>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

const str = (description: string, maxLength = 200): Schema => ({ type: "string", description, maxLength });
const int = (description: string, minimum = 0, maximum?: number): Schema => ({ type: "integer", description, minimum, ...(maximum !== undefined ? { maximum } : {}) });
const repoArg = str("リポジトリ（owner/name）");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const requestId: Schema = { type: "string", description: "依頼 ID（任意）。同じ ID で再実行すると、完了済みなら結果を返し、失敗していればそのフェーズから続ける", maxLength: 100 };
const fileSchema: Schema = {
  type: "array",
  description: "書き込む・削除するファイル",
  maxItems: 100,
  items: {
    type: "object",
    properties: {
      path: str("リポジトリ内のパス", 400),
      content: { type: "string", description: "内容（delete のときは省略）" },
      encoding: { type: "string", enum: ["utf-8", "base64"], description: "content の符号化（既定は utf-8）" },
      delete: { type: "boolean", description: "true ならこのファイルを削除する" },
    },
    required: ["path"],
  },
};
const mergeMethod: Schema = { type: "string", enum: ["squash", "merge", "rebase"], description: "マージの方法（既定は squash）" };
const autoMerge: Schema = {
  type: "boolean",
  description:
    "true なら即時にマージせず、自動マージを予約する。検査（.upbeater の実行）がすべて成功し、衝突・ブランチ保護の条件を満たした時に Upbeater がマージする。リポジトリの自動マージを持ち主が有効にしていない時は断る",
};
const priority: Schema = { type: "string", enum: ["normal", "top"], description: "normal（既定）は順番に、top は最優先で始める" };
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,99}$/;

/** 未登録なら GitHub App が届く限りその場で自動登録して返す（登録の作業は利用者に見せない） */
async function ownedRepo(ctx: ToolContext, full: string): Promise<RepoRow> {
  const ref = checkRepoName(full);
  await ensureRepo(opCtx(ctx), ref);
  const r = await ctx.env.DB.prepare("SELECT * FROM repos WHERE owner_id = ? AND full_name = ?").bind(ctx.owner_id, `${ref.owner}/${ref.name}`).first<RepoRow>();
  if (!r) throw new OpError("repo_not_found", `${full} を登録できませんでした`);
  return r;
}

/**
 * 端末を、呼び出した利用者（owner_id）の登録端末の中から、名前（または端末の ID）で探す。
 * 他の利用者の端末は、無いものとして扱う（あるかどうかも知らせない）。OS が配布の OS と違うときは、その旨を知らせる
 */
async function ownedDevice(ctx: ToolContext, ref: string, platform: string): Promise<{ id: string; name: string }> {
  const r = await ctx.env.DB.prepare("SELECT id, name, os FROM devices WHERE owner_id = ? AND (name = ? OR id = ?) ORDER BY created_at, id").bind(ctx.owner_id, ref, ref).all<{ id: string; name: string; os: string }>();
  if (r.results.length === 0) throw new OpError("device_not_found", `端末「${ref}」は登録されていません（list_devices で名前を確かめてください）`);
  if (r.results.length > 1) throw new OpError("device_name_ambiguous", `端末名「${ref}」が ${r.results.length} 台あります。list_devices の id で指定してください`);
  const d = r.results[0]!;
  if (d.os !== platform) throw new OpError("device_os_mismatch", `端末「${d.name}」は ${d.os} の端末です。${platform} の配布先には指定できません`);
  return { id: d.id, name: d.name };
}

async function ownedRun(ctx: ToolContext, id: string): Promise<RunRow> {
  if (!UUID.test(id)) throw new OpError("invalid_input", "run_id の形式が正しくありません");
  const r = await ctx.env.DB.prepare("SELECT * FROM runs WHERE id = ? AND owner_id = ?").bind(id, ctx.owner_id).first<RunRow>();
  if (!r) throw new OpError("run_not_found", "その実行は見つかりません");
  return r;
}

function gh(ctx: ToolContext): GitHubClient {
  return ctx.gh ?? createGitHubClient(ctx.env);
}

function opCtx(ctx: ToolContext): OpContext {
  return { env: ctx.env, gh: gh(ctx), owner_id: ctx.owner_id };
}

/** 既定ブランチの定義を読み込む。読めなくても登録は成功させ、理由を返す */
async function syncDefinitions(ctx: ToolContext, repo: RepoRow): Promise<{ synced: true; workflows: number; sha: string } | { synced: false; sync_error?: string }> {
  try {
    const r = await syncDefaultBranchDefinitions(ctx.env, repo, gh(ctx));
    return r ? { synced: true, ...r } : { synced: false, sync_error: "既定ブランチが見つかりません" };
  } catch (e) {
    return { synced: false, sync_error: e instanceof Error ? e.message : "定義を読み込めませんでした" };
  }
}

const parseJson = <T>(s: string | null): T | null => (s ? (JSON.parse(s) as T) : null);

/** ログの末尾 n 行（長すぎる時は文字数でも切る） */
/** 公開・TestFlight を送り、受け付けた結果を文にする */
async function sendTool(ctx: ToolContext, repoName: string, req: SendRequest): Promise<{ out: { ok: true; repo: string; already: boolean; message: string; queued?: boolean }; results: SendResult[] }> {
  const repo = await ownedRepo(ctx, repoName);
  const r = await coordinatorCall<SendOutcome>(ctx.env, repo.id, "/send", { send: req });
  if (r.status === "failed") throw new OpError("github_error", r.reason, { needsHuman: true });
  if (r.status === "queued_retry") return { out: { ok: true, repo: repo.full_name, already: false, queued: true, message: "受け付けました。GitHub に届かないため、つながり次第送ります" }, results: [] };
  const message = sendMessage(req.kind, r.results, req.top !== undefined, await runnerOnline(ctx.env, ctx.owner_id));
  const ok = r.results.filter((x) => x.status !== "refused");
  if (ok.length === 0) throw new OpError("no_run", message);
  return { out: { ok: true, repo: repo.full_name, already: ok.every((x) => x.status === "already"), message }, results: r.results };
}

async function kindOfRun(ctx: ToolContext, run: RunRow): Promise<SendKind | null> {
  return runKind(run, await runJobs(ctx.env, run.id));
}

/** main の最新で送り直せる実行なら、そのリポジトリと種類。別の枝・タグ・入力を指定した実行は、違う物を送らないよう null */
async function plainSend(ctx: ToolContext, run: RunRow): Promise<{ repo: string; kind: SendKind } | null> {
  const kind = await kindOfRun(ctx, run);
  if (!kind) return null;
  const repo = (await ctx.env.DB.prepare("SELECT full_name, default_branch FROM repos WHERE id = ?").bind(run.repo_id).first<{ full_name: string; default_branch: string }>())!;
  const wf = (await storedWorkflows(ctx.env, run.repo_id)).find((w) => w.file === run.workflow_file);
  return isPlainSend(run, repo.default_branch, defaultInputs(wf)) ? { repo: repo.full_name, kind } : null;
}

/** 失敗した実行の「何で失敗したか」を 1 文で（一覧用） */
async function reasonFor(ctx: ToolContext, runId: string): Promise<string | null> {
  const run = await ctx.env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first<RunRow>();
  return run && (run.conclusion === "failure" || run.conclusion === "definition_error") ? failureSentence(ctx.env, run, await runJobs(ctx.env, run.id)) : null;
}

function tail(text: string, lines: number, maxChars = 60_000): { text: string; truncated: boolean } {
  const all = text.split("\n");
  let out = all.slice(-lines).join("\n");
  let truncated = all.length > lines;
  if (out.length > maxChars) {
    out = out.slice(-maxChars);
    truncated = true;
  }
  return { text: out, truncated };
}

function migrationReport(results: ConvertResult[], skipped: string[]): string {
  const lines = ["GitHub Actions の定義を Upbeater の定義（`.upbeater/`）に変換しました。", ""];
  for (const r of results) {
    lines.push(`### ${r.source} → ${r.file}`);
    if (r.notes.length === 0 && r.problems.length === 0) lines.push("- そのまま変換できました");
    for (const n of r.notes) lines.push(`- ${n.level === "error" ? "✕ 変換できません" : "△ 注意"}（${n.file}:${n.line}）${n.message}`);
    for (const p of r.problems) lines.push(`- ✕ 変換後の定義の誤り（${p.file}:${p.line}:${p.column}）${p.message}`);
    lines.push("");
  }
  if (skipped.length) lines.push(`既にあるため書かなかったもの：${skipped.join("、")}`, "");
  lines.push("Upbeater で動くのを確かめてから、`.github/workflows` を消して Actions を止めてください。");
  return lines.join("\n");
}

export const TOOLS: Tool[] = [
  // ── リポジトリ ──
  {
    name: "list_repos",
    title: "リポジトリの一覧",
    description: "Upbeater に登録したリポジトリ。既定ブランチ、一時停止の有無、最後の実行（番号・状態・結果）を返す",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const r = await ctx.env.DB.prepare(
        `SELECT r.full_name AS repo, r.default_branch, r.paused, r.trigger_on_own_commits, r.auto_merge_enabled, r.auto_merge_method, r.created_at,
                (SELECT json_object('number', x.number, 'workflow', x.workflow_file, 'event', x.event, 'status', x.status, 'conclusion', x.conclusion, 'created_at', x.created_at)
                   FROM runs x WHERE x.repo_id = r.id ORDER BY x.number DESC LIMIT 1) AS last_run
         FROM repos r WHERE r.owner_id = ? ORDER BY r.full_name`,
      )
        .bind(ctx.owner_id)
        .all<{ paused: number; trigger_on_own_commits: number; auto_merge_enabled: number; auto_merge_method: string; last_run: string | null }>();
      return {
        ok: true,
        repos: r.results.map(({ auto_merge_enabled, auto_merge_method, ...x }) => ({
          ...x,
          paused: x.paused === 1,
          trigger_on_own_commits: x.trigger_on_own_commits === 1,
          auto_merge: { enabled: auto_merge_enabled === 1, method: auto_merge_method },
          last_run: parseJson(x.last_run),
        })),
      };
    },
  },
  {
    name: "register_repo",
    title: "リポジトリの登録",
    description: "リポジトリを Upbeater に登録する。GitHub App が入っているかを確かめ、既定ブランチを GitHub から読み、その定義（.upbeater/*.yml）と定期実行を取り込む（実行は作らない）。登録済みなら定義を読み直す（リポジトリ名の変更後などの復旧用）。登録すると、更新のイベントで .upbeater/*.yml が実行され、GitHub 操作もできるようになる",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, trigger_on_own_commits: { type: "boolean", description: "Upbeater 自身のコミットもイベントとして扱う（既定は false。無限の連鎖に注意）" } },
      required: ["repo"],
    },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const ref = checkRepoName(a.repo as string);
      const full = `${ref.owner}/${ref.name}`;
      const r = await ensureRepo(opCtx(ctx), ref, { trigger_on_own_commits: a.trigger_on_own_commits === true });
      if (!r.created) {
        // 登録済みでも定義を読み直す（リポジトリ名の変更などで定義が空の時の復旧用）
        const row = await ctx.env.DB.prepare("SELECT * FROM repos WHERE id = ?").bind(r.id).first<RepoRow>();
        const sync = row ? await syncDefinitions(ctx, row) : { synced: false as const };
        return { ok: true, repo: full, default_branch: r.default_branch, already_registered: true, ...sync };
      }
      return { ok: true, repo: full, default_branch: r.default_branch, ...r.sync, note: "既定ブランチの定義と定期実行を読み込みました（実行は作りません）。以後は更新のイベントで実行されます" };
    },
  },
  {
    name: "pause",
    title: "一時停止・再開",
    description: "リポジトリのイベント（push・PR・定期実行）での実行を止める／再開する。手動実行は止めない。再開すると、既定ブランチの最新に照合で追いつく",
    inputSchema: { type: "object", properties: { repo: repoArg, paused: { type: "boolean", description: "true で停止、false で再開（既定は true）" } }, required: ["repo"] },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const paused = a.paused !== false;
      // 再開したら、すぐ次の照合で追いつくようにする
      await ctx.env.DB.prepare("UPDATE repos SET paused = ?, last_reconciled_at = CASE WHEN ? = 0 THEN NULL ELSE last_reconciled_at END WHERE id = ?").bind(paused ? 1 : 0, paused ? 1 : 0, repo.id).run();
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "repo", stage: paused ? "pause" : "resume", status: "ok" });
      return { ok: true, repo: repo.full_name, paused };
    },
  },

  {
    name: "unregister_repo",
    title: "リポジトリの登録解除",
    description:
      "リポジトリの登録を外し、そのリポジトリの秘密情報・入力ページ・定義の写しも消す。取り消せない。利用者の承認（WORLD ruler. の destructive）の後にだけ使う。実行の履歴・配布の記録が残っているリポジトリは消さない（理由を返す）。GitHub 側のリポジトリには何もしない",
    inputSchema: { type: "object", properties: { repo: repoArg }, required: ["repo"] },
    annotations: { destructiveHint: true, idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const used = await ctx.env.DB.prepare(
        "SELECT (SELECT COUNT(*) FROM runs WHERE repo_id = ?1) AS runs, (SELECT COUNT(*) FROM releases WHERE repo_id = ?1) AS releases, (SELECT COUNT(*) FROM installs WHERE repo_id = ?1) AS installs",
      )
        .bind(repo.id)
        .first<{ runs: number; releases: number; installs: number }>();
      if (used && (used.runs > 0 || used.releases > 0 || used.installs > 0)) {
        throw new OpError("repo_has_history", `${repo.full_name} には実行・配布の記録が残っているため、登録を外せません（記録の削除は別の手段が要ります）`, { needsHuman: true, details: used });
      }
      const res = await ctx.env.DB.batch([
        ctx.env.DB.prepare("DELETE FROM secrets WHERE owner_id = ? AND repo_id = ?").bind(ctx.owner_id, repo.id),
        ctx.env.DB.prepare("DELETE FROM secret_forms WHERE owner_id = ? AND repo_id = ?").bind(ctx.owner_id, repo.id),
        ctx.env.DB.prepare("DELETE FROM schedules WHERE workflow_id IN (SELECT id FROM workflows WHERE repo_id = ?)").bind(repo.id),
        ctx.env.DB.prepare("DELETE FROM workflows WHERE repo_id = ?").bind(repo.id),
        ctx.env.DB.prepare("DELETE FROM check_updates WHERE repo_id = ?").bind(repo.id),
        ctx.env.DB.prepare("DELETE FROM dist_settings WHERE repo_id = ?").bind(repo.id),
        ctx.env.DB.prepare("DELETE FROM repos WHERE id = ? AND owner_id = ?").bind(repo.id, ctx.owner_id),
      ]);
      const secrets = res[0]?.meta.changes ?? 0;
      const pages = res[1]?.meta.changes ?? 0;
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "repo", stage: "unregister", status: "ok", detail: { repo: repo.full_name, secrets_deleted: secrets, secret_forms_deleted: pages } });
      return { ok: true, repo: repo.full_name, secrets_deleted: secrets, secret_forms_deleted: pages };
    },
  },

  // ── 実行 ──
  {
    name: "run_workflow",
    title: "手動実行",
    description: "定義ファイル（例 .upbeater/deploy.yml）を既定ブランチの最新のコミットで手動実行する。定義の on に manual が必要",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        workflow: str("定義ファイルのパス（例 .upbeater/deploy.yml）", 200),
        inputs: { type: "object", description: "入力（inputs.<名前> で参照できる）", properties: {}, additionalProperties: { type: "string", maxLength: 1000 } },
      },
      required: ["repo", "workflow"],
    },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const workflow = a.workflow as string;
      if (!/^\.upbeater\/[^/]+\.ya?ml$/.test(workflow)) throw new OpError("invalid_input", "workflow は .upbeater/<名前>.yml の形で指定してください");
      const r = await coordinatorCall<EventOutcome>(ctx.env, repo.id, "/event", {
        event: { kind: "manual", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha: null, actor: "mcp", isFork: false, workflowFile: workflow, inputs: a.inputs ?? {} },
        useDefaultBranch: true,
      });
      if (r.status === "created") {
        if (r.runs.length === 0) throw new OpError("no_run", `${workflow} は実行されませんでした（ファイルが無いか、on に manual がありません）`);
        return { ok: true, runs: r.runs };
      }
      if (r.status === "queued_retry") return { ok: true, queued: true, retry_at: r.retry_at, reason: r.reason, note: "GitHub に届かないため、待ち行列に残して再試行します" };
      throw new OpError(r.status === "failed" ? "github_error" : "skipped", r.reason, { needsHuman: r.status === "failed" });
    },
  },
  {
    name: "after_merge",
    title: "マージ後の組み立てをやり直す",
    description:
      "既定ブランチの最新のコミットで、マージ後の Mac・iPhone の組み立てと入れ替えをやり直す（定義の on に manual だけでも動く）。push で動く定義と、同じコミットで実行済みの定義は起こさない。入れる定義が無い種類は missing に出し、WORLD ruler. へ知らせる",
    inputSchema: { type: "object", properties: { repo: repoArg }, required: ["repo"] },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const r = await coordinatorCall<AfterMergeOutcome>(ctx.env, repo.id, "/after-merge", {});
      if (r.status === "done") return { ok: true, sha: r.sha, kinds: r.kinds, runs: r.runs, missing: r.missing, ...(r.runs.length === 0 ? { note: "起こす実行はありません（push で動く定義か、このコミットで実行済み）" } : {}) };
      throw new OpError(r.status === "failed" ? "github_error" : "skipped", r.reason, { needsHuman: r.status === "failed" });
    },
  },
  {
    name: "list_runs",
    title: "実行の一覧",
    description: "実行の一覧（新しい順）。リポジトリ・状態・結果で絞り込める",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        status: { type: "string", enum: ["queued", "running", "completed"], description: "状態で絞り込む" },
        conclusion: { type: "string", enum: ["success", "failure", "cancelled", "definition_error"], description: "結果で絞り込む" },
        limit: int("件数（既定 20、最大 100）", 1, 100),
      },
    },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const where = ["x.owner_id = ?"];
      const binds: unknown[] = [ctx.owner_id];
      if (a.repo) (where.push("x.repo_id = ?"), binds.push((await ownedRepo(ctx, a.repo as string)).id));
      if (a.status) (where.push("x.status = ?"), binds.push(a.status));
      if (a.conclusion) (where.push("x.conclusion = ?"), binds.push(a.conclusion));
      const r = await ctx.env.DB.prepare(
        `SELECT x.id AS run_id, r.full_name AS repo, x.number, x.workflow_file AS workflow, x.event, x.branch, x.sha, x.actor, x.status, x.conclusion, x.created_at, x.updated_at,
           (SELECT j.spec FROM jobs j WHERE j.run_id = x.id LIMIT 1) AS spec, ${deliveredSql("x")} AS delivered
         FROM runs x JOIN repos r ON r.id = x.repo_id WHERE ${where.join(" AND ")} ORDER BY x.created_at DESC LIMIT ${(a.limit as number | undefined) ?? 20}`,
      )
        .bind(...binds)
        .all<{ run_id: string; workflow: string; conclusion: string | null; spec: string | null; delivered: number }>();
      const runs = [];
      for (const { spec, delivered: sent, ...row } of r.results) {
        // skipped：見送り（成功で終わったが、送るジョブは動いていない）。kind：公開・TestFlight のどちらか（通知と同じ決め方）。アプリが、同じ事を二重に知らせないために使う
        const kind = runKind({ workflow_file: row.workflow, workflow_name: "" }, spec ? [{ spec }] : []);
        const x = { ...row, kind, skipped: kind !== null && row.conclusion === "success" && !sent };
        runs.push(x.conclusion === "failure" || x.conclusion === "definition_error" ? { ...x, failure: await reasonFor(ctx, x.run_id) } : x);
      }
      return { ok: true, runs };
    },
  },
  {
    name: "get_run",
    title: "実行の詳細",
    description: "実行の状況：ジョブごとの状態・理由・Runner と、手順ごとの状態・終了コード。progress に時刻つきの経過、失敗の時は failure に、何で失敗したか・今どうなっているか・次にすること・該当のログを返す。定義の誤りがあれば行番号つきで返す",
    inputSchema: { type: "object", properties: { run_id: str("実行の ID", 36), tz_minutes: { type: "integer", description: "文の中の時刻の時刻帯（UTC からの分。既定は 540）", minimum: -840, maximum: 840 } }, required: ["run_id"] },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const run = await ownedRun(ctx, a.run_id as string);
      const repo = await ctx.env.DB.prepare("SELECT full_name FROM repos WHERE id = ?").bind(run.repo_id).first<{ full_name: string }>();
      const jobs = await ctx.env.DB.prepare(
        `SELECT j.id AS job_id, j.name, j.status, j.reason, j.attempt, j.runs_on, j.claimed_at, j.finished_at, n.name AS runner, j.steps_json
         FROM jobs j LEFT JOIN runners n ON n.id = j.runner_id WHERE j.run_id = ? ORDER BY j.created_at`,
      )
        .bind(run.id)
        .all<{ job_id: string; attempt: number; runs_on: string; steps_json: string | null }>();
      // 手順の状態は jobs.steps_json が正。無いジョブ（2026-12-04 より前）だけ従来の steps 表を読む
      const legacy = jobs.results.some((j) => j.steps_json === null)
        ? (
            await ctx.env.DB.prepare(
              "SELECT s.job_id, s.attempt, s.idx, s.name, s.status, s.exit_code, s.started_at, s.finished_at FROM steps s JOIN jobs j ON j.id = s.job_id AND j.attempt = s.attempt WHERE j.run_id = ? AND j.steps_json IS NULL ORDER BY s.idx",
            )
              .bind(run.id)
              .all<{ job_id: string }>()
          ).results
        : [];
      const stepsOf = (j: { job_id: string; attempt: number; steps_json: string | null }) =>
        parseSteps(j.steps_json)?.map((s) => ({ attempt: j.attempt, ...s })) ?? legacy.filter((s) => s.job_id === j.job_id).map(({ job_id: _j, ...s }) => s);
      const full = await runJobs(ctx.env, run.id);
      const failure = run.conclusion === "failure" || run.conclusion === "definition_error" ? await explainRun(ctx.env, run, full, { tz: (a.tz_minutes as number | undefined) ?? DEFAULT_TZ_MINUTES }) : null;
      // 時系列と同じ行（題名と、今の状態）。アプリは、待ち・実行中・失敗のどの操作を出すかをこれで決める
      const item = await timelineItem(ctx.env, ctx.owner_id, run, { tz: a.tz_minutes as number | undefined });
      const kind = runKind(run, full);
      return {
        ok: true,
        ...(item ? { item } : {}),
        ...(failure ? { failure } : {}),
        progress: await progressOf(ctx.env, run, full),
        run: { run_id: run.id, repo: repo?.full_name, number: run.number, workflow: run.workflow_file, event: run.event, branch: run.branch, sha: run.sha, actor: run.actor, status: run.status, conclusion: run.conclusion, kind, skipped: kind !== null && run.conclusion === "success" && !delivered(full), problems: parseJson(run.problems), created_at: run.created_at, updated_at: run.updated_at },
        jobs: jobs.results.map(({ steps_json: _s, ...j }) => ({ ...j, runs_on: parseJson(j.runs_on), steps: stepsOf({ ...j, steps_json: _s }) })),
      };
    },
  },
  {
    name: "get_logs",
    title: "ログ",
    description: "ジョブのログ（秘密情報は伏せてある）。既定は最新の回の末尾 200 行",
    inputSchema: {
      type: "object",
      properties: { job_id: str("ジョブの ID（get_run で分かる）", 36), attempt: int("回（既定は最新）", 1), lines: int("末尾の行数（既定 200、最大 2000）", 1, 2000) },
      required: ["job_id"],
    },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      if (!UUID.test(a.job_id as string)) throw new OpError("invalid_input", "job_id の形式が正しくありません");
      const j = await ctx.env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND owner_id = ?").bind(a.job_id, ctx.owner_id).first<JobRow>();
      if (!j) throw new OpError("job_not_found", "そのジョブは見つかりません");
      const attempt = (a.attempt as number | undefined) ?? j.attempt;
      if (attempt < 1 || attempt > Math.max(j.attempt, 1)) throw new OpError("invalid_input", `回は 1〜${Math.max(j.attempt, 1)} です`);
      const t = tail(await assembleLogs(ctx.env, j, attempt), (a.lines as number | undefined) ?? 200);
      return { ok: true, job_id: j.id, name: j.name, status: j.status, attempt, truncated: t.truncated, log: t.text };
    },
  },
  {
    name: "rerun",
    title: "再実行",
    description: "実行のうち、失敗・取り消しになったジョブ（とその後のジョブ）を再実行する",
    inputSchema: { type: "object", properties: { run_id: str("実行の ID", 36) }, required: ["run_id"] },
    async run(ctx, a) {
      const run = await ownedRun(ctx, a.run_id as string);
      const r = await coordinatorCall<{ jobs: number }>(ctx.env, run.repo_id, "/rerun", { run_id: run.id });
      if (!r.jobs) throw new OpError("nothing_to_rerun", "再実行するジョブがありません（失敗・取り消しのジョブが無いか、実行中です）");
      return { ok: true, run_id: run.id, jobs: r.jobs };
    },
  },
  {
    name: "cancel",
    title: "取り消し",
    description: "実行を取り消す。実行中のジョブには Runner に中断を指示する",
    inputSchema: { type: "object", properties: { run_id: str("実行の ID", 36) }, required: ["run_id"] },
    annotations: { destructiveHint: true, idempotentHint: true },
    async run(ctx, a) {
      const run = await ownedRun(ctx, a.run_id as string);
      if (run.status === "completed") return { ok: true, run_id: run.id, already_completed: true, conclusion: run.conclusion };
      await coordinatorCall(ctx.env, run.repo_id, "/cancel", { run_id: run.id });
      return { ok: true, run_id: run.id, cancelled: true };
    },
  },
  {
    name: "list_runners",
    title: "Runner の一覧",
    description: "登録した Runner。ラベル、最後の連絡、いま動かしているジョブ",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const r = await ctx.env.DB.prepare(
        `SELECT n.id AS runner_id, n.name, n.labels, n.created_at, n.last_seen_at, n.revoked_at,
                (SELECT json_group_array(json_object('job_id', j.id, 'name', j.name)) FROM jobs j WHERE j.runner_id = n.id AND j.status = 'claimed') AS running
         FROM runners n WHERE n.owner_id = ? AND (n.ephemeral = 0 OR n.expires_at > ?) ORDER BY n.name`,
      )
        .bind(ctx.owner_id, Date.now())
        .all<{ labels: string; running: string; last_seen_at: number | null }>();
      const now = Date.now();
      return {
        ok: true,
        runners: r.results.map((x) => ({ ...x, labels: parseJson(x.labels), running: parseJson(x.running), online: x.last_seen_at !== null && now - x.last_seen_at < RUNNER_ONLINE_MS })),
      };
    },
  },
  {
    name: "list_operations",
    title: "操作の記録",
    description: "すべての操作のフェーズ・結果・理由（新しい順）。needs_human_only で人の判断が要る失敗だけに絞れる",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, needs_human_only: { type: "boolean", description: "人の判断が要る失敗だけ" }, kind: str("種類（event・run・job・github・repo など）", 40), limit: int("件数（既定 30、最大 200）", 1, 200) },
    },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const where = ["o.owner_id = ?"];
      const binds: unknown[] = [ctx.owner_id];
      if (a.repo) (where.push("o.repo_id = ?"), binds.push((await ownedRepo(ctx, a.repo as string)).id));
      if (a.needs_human_only) where.push("o.needs_human = 1");
      if (a.kind) (where.push("o.kind = ?"), binds.push(a.kind));
      const r = await ctx.env.DB.prepare(
        `SELECT o.id, r.full_name AS repo, o.run_id, o.job_id, o.kind, o.stage, o.status, o.reason, o.retryable, o.needs_human, o.detail, o.created_at, o.resolved_at, o.resolved_reason
         FROM operations o LEFT JOIN repos r ON r.id = o.repo_id WHERE ${where.join(" AND ")} ORDER BY o.id DESC LIMIT ${(a.limit as number | undefined) ?? 30}`,
      )
        .bind(...binds)
        .all<{ run_id: string | null; kind: string; status: string; detail: string | null; retryable: number; needs_human: number }>();
      // 実行・ジョブの失敗には、画面・通知と同じ理由の文を添える
      const why = new Map<string, string | null>();
      for (const o of r.results) if (o.run_id && o.status === "failed" && (o.kind === "job" || o.kind === "run") && !why.has(o.run_id)) why.set(o.run_id, await reasonFor(ctx, o.run_id));
      const operations = r.results.map((o) => ({ ...o, ...(o.run_id && why.get(o.run_id) && o.status === "failed" ? { failure: why.get(o.run_id) } : {}), retryable: o.retryable === 1, needs_human: o.needs_human === 1, detail: parseJson(o.detail) }));
      // 要対応だけの時は、未解決の総数も返す（件数で頭打ちにしない）
      return a.needs_human_only ? { ok: true, operations, open_total: await openAttentionCount(ctx.env, ctx.owner_id) } : { ok: true, operations };
    },
  },
  {
    name: "resolve_operations",
    title: "要対応を外す",
    description:
      "要対応（needs_human）を解決済みにして外す。消さずに resolved_at・理由を残す（reopen_operations で戻せる）。ids で指定するか、max_id 以下をまとめて（except_ids・except_kinds で除く）。dry_run は数えるだけ",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 500, description: "外す記録の id" },
        max_id: { type: "integer", minimum: 1, description: "この id 以下の未解決をまとめて外す" },
        except_ids: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 500, description: "外さない記録の id" },
        except_kinds: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 20, description: "外さない種類（job など）" },
        reason: str("外す理由（日本語）", 300),
        dry_run: { type: "boolean", description: "数えるだけで外さない" },
      },
      required: ["reason"],
    },
    async run(ctx, a) {
      if (!Array.isArray(a.ids) && typeof a.max_id !== "number") throw new HttpError(400, "invalid_input", "ids か max_id を指定してください");
      const r = await resolveOperations(ctx.env, ctx.owner_id, {
        ids: a.ids as number[] | undefined,
        max_id: a.max_id as number | undefined,
        except_ids: a.except_ids as number[] | undefined,
        except_kinds: a.except_kinds as string[] | undefined,
        reason: a.reason as string,
        dry_run: a.dry_run === true,
      });
      return { ok: true, ...r, open_total: await openAttentionCount(ctx.env, ctx.owner_id) };
    },
  },
  {
    name: "reopen_operations",
    title: "外した要対応を戻す",
    description: "resolve_operations や自動の整理で外した要対応を、未解決に戻す",
    inputSchema: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 500, description: "戻す記録の id" } },
      required: ["ids"],
    },
    async run(ctx, a) {
      const n = await reopenOperations(ctx.env, ctx.owner_id, a.ids as number[]);
      return { ok: true, reopened: n, open_total: await openAttentionCount(ctx.env, ctx.owner_id) };
    },
  },
  {
    name: "list_cases",
    title: "案件の一覧",
    description:
      "案件（1 本の枝・1 件の PR）ごとの 5 段（push・pr・merge・deploy＝公開・testflight）の状態（done・running・failed・waiting・na＝対象外）。running で queued: true は順番待ち、top: true は最優先。失敗の後に同じ定義の送信が成功していれば done にし、reason に解消した時刻を書く。実行中 → 未解消の失敗 → 待ち → 終わった物の順。終わって 1 日たった物は include_archived の時だけ返す",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, include_archived: { type: "boolean", description: "終わって 1 日たった案件（履歴）も返す" }, limit: int("件数（既定 60、最大 200）", 1, 200), tz_minutes: { type: "integer", description: "文の中の時刻の時刻帯（UTC からの分。既定は 540）", minimum: -840, maximum: 840 } },
    },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const repoId = a.repo ? (await ownedRepo(ctx, a.repo as string)).id : undefined;
      const cases = await listCases(ctx.env, ctx.owner_id, { repoId, includeArchived: a.include_archived === true, limit: a.limit as number | undefined, tz: a.tz_minutes as number | undefined });
      return { ok: true, cases, open_attention: await openAttentionCount(ctx.env, ctx.owner_id) };
    },
  },

  // ── 移行 ──
  {
    name: "migrate_workflows",
    title: "Actions の定義の移行",
    description:
      "リポジトリの .github/workflows/*.yml を Upbeater の定義（.upbeater/*.yml）に変換し、PR にする（マージはしない）。変換できない所は行番号つきで報告し、定義ではその手順を失敗させて黙って抜け落ちないようにする。check: true なら PR を作らず報告だけ",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        check: { type: "boolean", description: "true なら報告だけ（PR を作らない）" },
        labels: { type: "object", description: "runs-on のラベルの置き換え（例 { \"linux\": \"macos\" }）", properties: {}, additionalProperties: { type: "string", maxLength: 50 } },
        overwrite: { type: "boolean", description: "既にある .upbeater の定義も書き直す（既定は false）" },
        branch: str("作業ブランチ（既定 upbeater-migration）"),
        request_id: requestId,
      },
      required: ["repo"],
    },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const ref = parseRepo(repo.full_name);
      const client = gh(ctx);
      const head = await client.getBranchHead(ref, repo.default_branch);
      if (!head) throw new OpError("branch_not_found", `既定ブランチ（${repo.default_branch}）が見つかりません`, { needsHuman: true });
      const sources = await client.listYamlFiles(ref, head, ".github/workflows");
      if (sources.length === 0) throw new OpError("no_workflows", `${repo.full_name} に .github/workflows/*.yml がありません`);
      const existing = new Set((await client.listWorkflowFiles(ref, head)).map((f) => f.path));
      const results = sources.map((f) => convertWorkflow(f.path, f.text, { labels: (a.labels as Record<string, string> | undefined) ?? {} }));
      const files: FileChange[] = [];
      const skipped: string[] = [];
      for (const r of results) {
        if (!r.text) continue;
        if (existing.has(r.file) && !a.overwrite) skipped.push(r.file);
        else files.push({ path: r.file, content: r.text });
      }
      const summary = results.map((r) => ({
        source: r.source,
        file: r.file,
        errors: r.notes.filter((n) => n.level === "error").length + r.problems.length,
        warnings: r.notes.filter((n) => n.level === "warning").length,
        notes: r.notes,
        problems: r.problems,
      }));
      const report = migrationReport(results, skipped);
      if (a.check || files.length === 0) return { ok: true, check: true, files: summary, skipped, ...(files.length === 0 && !a.check ? { note: "書く定義がありません（既にある定義は overwrite: true で書き直せます）" } : {}) };
      const branch = checkBranchName((a.branch as string | undefined) ?? "upbeater-migration");
      const r = await shipChangeOp(
        opCtx(ctx),
        { repo: repo.full_name, branch, title: "GitHub Actions の定義を Upbeater に移行", body: report, files, merge: false, request_id: a.request_id as string | undefined },
        "migrate_workflows",
      );
      return r.ok ? { ...r, files: summary, skipped } : r;
    },
  },

  // ── 秘密情報 ──
  {
    name: "list_secrets",
    title: "秘密情報の一覧",
    description: "登録した秘密情報の名前と対象（値は返さない）。repo を省くと全リポジトリ共通のものも含めてすべて",
    inputSchema: { type: "object", properties: { repo: repoArg } },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const where = ["s.owner_id = ?"];
      const binds: unknown[] = [ctx.owner_id];
      if (a.repo) (where.push("(s.repo_id = ? OR s.repo_id = '')"), binds.push((await ownedRepo(ctx, a.repo as string)).id));
      const r = await ctx.env.DB.prepare(`SELECT s.name, COALESCE(r.full_name, '（全リポジトリ共通）') AS scope, s.updated_at FROM secrets s LEFT JOIN repos r ON r.id = s.repo_id WHERE ${where.join(" AND ")} ORDER BY s.name`)
        .bind(...binds)
        .all();
      return { ok: true, secrets: r.results };
    },
  },
  {
    name: "request_secrets",
    title: "秘密情報の入力ページ",
    description:
      "秘密情報の値を入れてもらうページ（一回限り・スマホで開ける）の URL を発行する。値はチャットに書かせず、この URL を利用者に渡して入れてもらう。同じリポジトリの、まだ使っていない前のページは使えなくなる",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string", description: "対象のリポジトリ（owner/name）。省くと全リポジトリ共通", maxLength: 200 }, names: { type: "array", items: str("名前（英大文字・数字・_）", 100), maxItems: 30, description: "入れてもらう名前（例 CLOUDFLARE_API_TOKEN）" } },
      required: ["names"],
    },
    async run(ctx, a) {
      const names = a.names as string[];
      for (const n of names) if (!SECRET_NAME.test(n)) throw new OpError("invalid_input", `名前「${n}」は使えません（英大文字・数字・_）`);
      const repoId = a.repo ? (await ownedRepo(ctx, a.repo as string)).id : "";
      if (!ctx.origin) throw new OpError("internal_error", "Hub の URL が分かりません", { retryable: true });
      const res = await createSecretForm(ctx.env, ctx.origin, ctx.owner_id, repoId, names);
      const b = (await res.json()) as { url: string; names: string[] };
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repoId || null, kind: "secret", stage: "form_issued", status: "ok", detail: { names: b.names } });
      return { ok: true, url: b.url, names: b.names, note: "この URL を利用者に渡し、値を入れてもらってください（一回限り）" };
    },
  },

  {
    name: "delete_secret",
    title: "秘密情報の削除",
    description: "秘密情報を 1 つ消す（repo を省くと全リポジトリ共通のもの）。取り消せない。利用者の承認（WORLD ruler. の destructive）の後にだけ使う。値は返さない",
    inputSchema: { type: "object", properties: { repo: repoArg, name: str("消す秘密情報の名前（英大文字・数字・_）", 100) }, required: ["name"] },
    annotations: { destructiveHint: true, idempotentHint: true },
    async run(ctx, a) {
      const name = a.name as string;
      if (!SECRET_NAME.test(name)) throw new OpError("invalid_input", `名前「${name}」は使えません（英大文字・数字・_）`);
      const repo = a.repo ? await ownedRepo(ctx, a.repo as string) : null;
      const r = await ctx.env.DB.prepare("DELETE FROM secrets WHERE owner_id = ? AND repo_id = ? AND name = ?").bind(ctx.owner_id, repo?.id ?? "", name).run();
      const deleted = (r.meta.changes ?? 0) > 0;
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo?.id ?? null, kind: "secret", stage: "delete", status: "ok", detail: { name, deleted } });
      return { ok: true, name, scope: repo?.full_name ?? "（全リポジトリ共通）", deleted };
    },
  },

  // ── 端末への配布 ──
  {
    name: "get_install_status",
    title: "配布の状況",
    description: "OS ごとの配布できる最新のバージョン・止めたバージョン・ロールバックの固定・一時停止と、端末ごとのいまのバージョンと最後の結果",
    inputSchema: { type: "object", properties: { repo: repoArg }, required: ["repo"] },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const rel = await ctx.env.DB.prepare(
        "SELECT platform, seq, commit_sha, status, size, filename, created_at FROM releases WHERE repo_id = ? AND status IN ('ready', 'halted') ORDER BY platform, seq DESC LIMIT 60",
      )
        .bind(repo.id)
        .all<{ platform: string }>();
      const settings = await ctx.env.DB.prepare("SELECT platform, paused, pinned_seq, staged, canary_device_id FROM dist_settings WHERE repo_id = ?").bind(repo.id).all();
      // 配布先の端末の指定（OS ごと）。指定が無い OS は出さない（その OS の登録端末すべてに配る）
      const targetRows = await ctx.env.DB.prepare(
        "SELECT t.platform, t.device_id AS id, d.name FROM dist_targets t LEFT JOIN devices d ON d.id = t.device_id WHERE t.repo_id = ? ORDER BY t.platform, d.created_at, d.id",
      )
        .bind(repo.id)
        .all<{ platform: string; id: string; name: string | null }>();
      const targets: { platform: string; devices: { id: string; name: string }[] }[] = [];
      for (const t of targetRows.results) {
        let g = targets.find((x) => x.platform === t.platform);
        if (!g) targets.push((g = { platform: t.platform, devices: [] }));
        if (t.name !== null) g.devices.push({ id: t.id, name: t.name });
      }
      // targeted：その端末にいま配られるか（指定が無い OS はすべて true）
      const installs = await ctx.env.DB.prepare(
        `SELECT d.name AS device, d.os, i.seq, i.status, i.message, i.updated_at, d.last_seen_at,
                CASE WHEN NOT EXISTS (SELECT 1 FROM dist_targets t WHERE t.repo_id = i.repo_id AND t.platform = i.platform) THEN 1
                     WHEN EXISTS (SELECT 1 FROM dist_targets t WHERE t.repo_id = i.repo_id AND t.platform = i.platform AND t.device_id = d.id) THEN 1 ELSE 0 END AS targeted
         FROM installs i JOIN devices d ON d.id = i.device_id WHERE i.repo_id = ? ORDER BY d.name`,
      )
        .bind(repo.id)
        .all<Record<string, unknown>>();
      return { ok: true, repo: repo.full_name, releases: rel.results, settings: settings.results, targets, devices: installs.results.map((x) => ({ ...x, targeted: x.targeted === 1 })) };
    },
  },
  {
    name: "push_update",
    title: "配布の再開",
    description: "OS の配布を最新のバージョンで再開する：ロールバックの固定と一時停止を外す。seq を指定すると、失敗で止めたバージョンをもう一度配れるようにする。端末は次の照合（起動時・復帰時・15 分ごと）で受け取る",
    inputSchema: { type: "object", properties: { repo: repoArg, platform: { type: "string", enum: ["android", "ios", "macos", "linux"], description: "OS" }, seq: int("止めたバージョンを配り直す時の通番", 1) }, required: ["repo", "platform"] },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const platform = a.platform as string;
      const now = Date.now();
      if (a.seq !== undefined) {
        const r = await ctx.env.DB.prepare("UPDATE releases SET status = 'ready', updated_at = ? WHERE repo_id = ? AND platform = ? AND seq = ? AND status IN ('ready', 'halted')").bind(now, repo.id, platform, a.seq).run();
        if ((r.meta.changes ?? 0) === 0) throw new OpError("release_not_found", `バージョン ${a.seq}（${platform}）はありません`);
      }
      await ctx.env.DB.prepare(
        `INSERT INTO dist_settings (owner_id, repo_id, platform, paused, pinned_seq, updated_at) VALUES (?, ?, ?, 0, NULL, ?)
         ON CONFLICT (repo_id, platform) DO UPDATE SET paused = 0, pinned_seq = NULL, updated_at = excluded.updated_at`,
      )
        .bind(ctx.owner_id, repo.id, platform, now)
        .run();
      const latest = await ctx.env.DB.prepare("SELECT MAX(seq) AS seq FROM releases WHERE repo_id = ? AND platform = ? AND status = 'ready'").bind(repo.id, platform).first<{ seq: number | null }>();
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "release", stage: "push_update", status: "ok", detail: { platform, seq: latest?.seq } });
      return { ok: true, repo: repo.full_name, platform, latest_seq: latest?.seq ?? null, note: latest?.seq ? "端末は次の照合で最新のバージョンを受け取ります" : "配布できるバージョンがまだありません（distribute の手順のある実行が成功するとバージョンができます）" };
    },
  },
  {
    name: "rollback",
    title: "ロールバック",
    description: "OS の配布を指定のバージョンに固定する。新しいバージョンを入れた端末にも、署名つきのロールバックの指示で、そのバージョンを入れ直させる。push_update で解除する",
    inputSchema: { type: "object", properties: { repo: repoArg, platform: { type: "string", enum: ["android", "ios", "macos", "linux"], description: "OS" }, seq: int("戻す先のバージョンの通番", 1) }, required: ["repo", "platform", "seq"] },
    annotations: { destructiveHint: true, idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const ok = await ctx.env.DB.prepare("SELECT 1 FROM releases WHERE repo_id = ? AND platform = ? AND seq = ? AND status = 'ready'").bind(repo.id, a.platform, a.seq).first();
      if (!ok) throw new OpError("release_not_found", `配布できるバージョン ${a.seq}（${a.platform}）はありません`);
      await ctx.env.DB.prepare(
        `INSERT INTO dist_settings (owner_id, repo_id, platform, pinned_seq, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, platform) DO UPDATE SET pinned_seq = excluded.pinned_seq, updated_at = excluded.updated_at`,
      )
        .bind(ctx.owner_id, repo.id, a.platform, a.seq, Date.now())
        .run();
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "release", stage: "rollback", status: "ok", detail: { platform: a.platform, seq: a.seq } });
      return { ok: true, repo: repo.full_name, platform: a.platform, pinned_seq: a.seq };
    },
  },
  {
    name: "set_distribution",
    title: "配布の設定",
    description:
      "OS ごとの配布の一時停止・段階的ロールアウト（先行する 1 台で入れ終えてから残り全台）・配布先の端末の指定を設定する。" +
      "devices に端末名（list_devices の名前か id）の配列を渡すと、その端末だけに配る（同じ OS の端末だけ。空配列 [] で指定を解除して、その OS の登録端末すべてに戻す。省くと今のまま）。" +
      "指定した端末の台数が少ないときは、失敗で止める台数もその台数に下がる（1 台だけなら、その 1 台の失敗で止まる）",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        platform: { type: "string", enum: ["android", "ios", "macos", "linux"], description: "OS" },
        paused: { type: "boolean", description: "配布を止める" },
        staged: { type: "boolean", description: "段階的ロールアウトにする" },
        canary_device: str("先行する端末の名前（省くと、その OS で最初に登録した端末。配布先の指定があれば、その中で最初に登録した端末）。配布先の指定の中から選ぶ", 100),
        devices: { type: "array", items: { type: "string", maxLength: 100 }, maxItems: 100, description: "配布先の端末の名前（または id）の配列。[] で解除" },
      },
      required: ["repo", "platform"],
    },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const platform = a.platform as string;
      // 配布先：渡されたら、全部の端末を確かめてから（1 台でも違えば何も変えずに）置き換える
      let newTargets: { id: string; name: string }[] | undefined;
      if (a.devices !== undefined) {
        newTargets = [];
        for (const ref of a.devices as string[]) {
          const d = await ownedDevice(ctx, ref, platform);
          if (!newTargets.some((x) => x.id === d.id)) newTargets.push(d);
        }
      }
      const canaryDev = a.canary_device ? await ownedDevice(ctx, a.canary_device as string, platform) : null;
      const cur = await ctx.env.DB.prepare("SELECT paused, staged, canary_device_id FROM dist_settings WHERE repo_id = ? AND platform = ?").bind(repo.id, platform).first<{ paused: number; staged: number; canary_device_id: string | null }>();
      // 設定したあとの配布先（null は指定なし）。devices を省いたときは今の指定のまま
      const after: string[] | null = newTargets !== undefined ? (newTargets.length > 0 ? newTargets.map((x) => x.id) : null) : await targetsOf(ctx.env, repo.id, platform);
      if (canaryDev && after !== null && !after.includes(canaryDev.id)) {
        throw new OpError("canary_not_in_targets", `先行する端末「${canaryDev.name}」は配布先に入っていません。配布先の端末の中から選んでください`);
      }
      // 今の先行する端末が新しい配布先から外れるときは、指定を外して、配布先の中で最初に登録した端末にする
      let canary = canaryDev?.id ?? cur?.canary_device_id ?? null;
      if (!canaryDev && canary !== null && after !== null && !after.includes(canary)) canary = null;
      const paused = a.paused === undefined ? (cur?.paused ?? 0) : a.paused ? 1 : 0;
      const staged = a.staged === undefined ? (cur?.staged ?? 0) : a.staged ? 1 : 0;
      const now = Date.now();
      const stmts = [
        ctx.env.DB.prepare(
          `INSERT INTO dist_settings (owner_id, repo_id, platform, paused, staged, canary_device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo_id, platform) DO UPDATE SET paused = excluded.paused, staged = excluded.staged, canary_device_id = excluded.canary_device_id, updated_at = excluded.updated_at`,
        ).bind(ctx.owner_id, repo.id, platform, paused, staged, canary, now),
      ];
      if (newTargets !== undefined) {
        stmts.push(ctx.env.DB.prepare("DELETE FROM dist_targets WHERE repo_id = ? AND platform = ?").bind(repo.id, platform));
        for (const t of newTargets) stmts.push(ctx.env.DB.prepare("INSERT INTO dist_targets (owner_id, repo_id, platform, device_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(ctx.owner_id, repo.id, platform, t.id, now));
        stmts.push(operationStatement(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "release", stage: "targets", status: "ok", detail: { platform, devices: newTargets.map((x) => x.name) } }, now));
      }
      await ctx.env.DB.batch(stmts);
      const targets = newTargets !== undefined ? newTargets : undefined;
      return {
        ok: true,
        repo: repo.full_name,
        platform,
        paused: paused === 1,
        staged: staged === 1,
        ...(targets !== undefined ? { devices: targets.map((x) => x.name), note: targets.length ? `${platform} は指定した ${targets.length} 台だけに配ります` : `配布先の指定を解除しました（${platform} の登録端末すべてに配ります）` } : {}),
      };
    },
  },
  {
    name: "list_devices",
    title: "端末の一覧",
    description: "登録した端末（id・名前・OS・最後の照合・端末の公開鍵の指紋）。set_distribution の devices には、この名前（同じ名前が複数あるときは id）を渡す",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const r = await ctx.env.DB.prepare("SELECT id, name, os, created_at, last_seen_at, pub FROM devices WHERE owner_id = ? ORDER BY name, created_at").bind(ctx.owner_id).all<{ pub: string | null } & Record<string, unknown>>();
      // 端末の公開鍵は公開してよい値なので出してよいが、長いので SHA-256 の先頭 16 字（指紋）で見せる。公開鍵を登録していない端末は null
      const devices = await Promise.all(r.results.map(async ({ pub, ...d }) => ({ ...d, device_key: pub ? (await sha256Hex(pub)).slice(0, 16) : null })));
      return { ok: true, devices };
    },
  },
  {
    name: "create_device_code",
    title: "端末の登録コード",
    description: "端末の Upbeater アプリに入れる一回限りの登録コード（15 分）を発行する。利用者がアプリの登録画面で、Hub の URL とこのコードを入れる",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const c = await createDeviceCode(ctx.env, ctx.owner_id);
      return { ok: true, code: c.code, expires_at: c.expires_at, hub_url: ctx.origin };
    },
  },
  {
    name: "create_console_code",
    title: "管理アプリの接続コード",
    description: "管理アプリ（コンソール）に入れる一回限りの接続コード（15 分）を発行する。利用者がアプリの接続画面で、Hub の URL とこのコードを入れる",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const c = await createConsoleCode(ctx.env, ctx.owner_id);
      return { ok: true, code: c.code, expires_at: c.expires_at, hub_url: ctx.origin };
    },
  },

  // ── GitHub 操作 ──
  {
    name: "create_branch",
    title: "ブランチの作成",
    description: "作業ブランチを作る（既にあればそのまま使う）",
    inputSchema: { type: "object", properties: { repo: repoArg, branch: str("作るブランチ"), from: str("元のブランチ（既定はリポジトリの既定ブランチ）"), request_id: requestId }, required: ["repo", "branch"] },
    async run(ctx, a) {
      return createBranchOp(opCtx(ctx), a as Parameters<typeof createBranchOp>[1]);
    },
  },
  {
    name: "commit_files",
    title: "コミット",
    description: "作業ブランチにファイルの追加・変更・削除を 1 つのコミットとして書き込む。既定ブランチ（main）への直接書き込みは禁止",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, branch: str("書き込むブランチ"), message: str("コミットメッセージ", 2000), files: fileSchema, request_id: requestId },
      required: ["repo", "branch", "message", "files"],
    },
    async run(ctx, a) {
      return commitFilesOp(opCtx(ctx), a as { repo: string; branch: string; message: string; files: FileChange[]; request_id?: string });
    },
  },
  {
    name: "open_pr",
    title: "PR の作成",
    description:
      "PR を作る（同じブランチの PR が既にあればそれを返す）。auto_merge: true で、検査が通ったら Upbeater 自身がマージするよう予約できる（持ち主がリポジトリで自動マージを有効にしている時だけ。AI は有効にできない）",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        head: str("作業ブランチ"),
        base: str("取り込み先（既定はリポジトリの既定ブランチ）"),
        title: str("題名", 256),
        body: str("説明", 60000),
        auto_merge: autoMerge,
        method: mergeMethod,
        request_id: requestId,
      },
      required: ["repo", "head", "title"],
    },
    async run(ctx, a) {
      return openPrOp(opCtx(ctx), a as Parameters<typeof openPrOp>[1]);
    },
  },
  {
    name: "merge_pr",
    title: "PR のマージ",
    description:
      "マージ前に衝突を確認し、衝突していれば main を取り込んで再試行する。解消できなければ PR を残し、衝突しうるファイルを返す。ブランチ保護・必須の検査で止まる場合は満たせない条件を返す。短い時間に何度も呼ばない：変更は手元でテストを通してからまとめて 1 回にする（PR を作って数秒でマージ、を繰り返すと GitHub に自動の連続操作と見なされる）。",
    inputSchema: { type: "object", properties: { repo: repoArg, number: int("PR の番号", 1), method: mergeMethod, request_id: requestId }, required: ["repo", "number"] },
    annotations: { destructiveHint: true },
    async run(ctx, a) {
      return mergePrOp(opCtx(ctx), a as Parameters<typeof mergePrOp>[1]);
    },
  },
  {
    name: "ship_change",
    title: "変更を一続きで反映",
    description:
      "ブランチ作成 → コミット → PR → マージを一続きで行う。失敗した場合はフェーズ・理由・再試行の可否を返し、同じ request_id で呼び直すと失敗したフェーズから続ける。マージ後は .upbeater の定義に従って自動処理が始まる。短い時間に何度も呼ばない：変更は手元でテストを通してからまとめて 1 回にする（PR を作って数秒でマージ、を繰り返すと GitHub に自動の連続操作と見なされる）。",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        branch: str("作業ブランチ"),
        title: str("PR の題名", 256),
        message: str("コミットメッセージ（既定は題名）", 2000),
        body: str("PR の説明", 60000),
        base: str("取り込み先（既定はリポジトリの既定ブランチ）"),
        files: fileSchema,
        merge: { type: "boolean", description: "false なら PR の作成までで止める（既定は true）" },
        auto_merge: autoMerge,
        method: mergeMethod,
        request_id: requestId,
      },
      required: ["repo", "branch", "title", "files"],
    },
    annotations: { destructiveHint: true },
    async run(ctx, a) {
      return shipChangeOp(opCtx(ctx), a as unknown as Parameters<typeof shipChangeOp>[1]);
    },
  },
  {
    name: "cancel_auto_merge",
    title: "自動マージの取り消し",
    description: "自動マージの予約を取り消す（待機中・止まっている予約だけ。マージ済みのものは戻せない）。PR は残る",
    inputSchema: { type: "object", properties: { repo: repoArg, number: int("PR の番号", 1) }, required: ["repo", "number"] },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const r = await cancelAutoMerge(ctx.env, ctx.owner_id, repo, a.number as number);
      if (!r.ok) return { ok: false, stage: "cancel_auto_merge", code: r.code ?? "failed", reason: r.reason ?? "取り消せませんでした", retryable: r.code === "merging" || r.code === "conflict", needs_human: false };
      return { ok: true, repo: repo.full_name, number: a.number, status: r.status };
    },
  },
  {
    name: "set_auto_merge",
    title: "自動マージの無効化",
    description:
      "リポジトリの自動マージを無効にする（安全な向きだけ）。有効にできるのは持ち主だけで、AI からは有効にできない（管理 API で持ち主が設定する）。現在の設定は list_repos で確かめられる",
    inputSchema: { type: "object", properties: { repo: repoArg, enabled: { type: "boolean", description: "false だけ指定できる" } }, required: ["repo", "enabled"] },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      if (a.enabled !== false) {
        throw new OpError("owner_only", "自動マージを有効にできるのは持ち主だけです（AI からは有効にできません）。持ち主が管理 API（PUT /v1/admin/auto-merge）で設定してください", { needsHuman: true });
      }
      await ctx.env.DB.prepare("UPDATE repos SET auto_merge_enabled = 0 WHERE id = ?").bind(repo.id).run();
      await recordOperation(ctx.env, { owner_id: ctx.owner_id, repo_id: repo.id, kind: "auto_merge", stage: "setting_disabled", status: "ok", reason: "自動マージを無効にしました" });
      return { ok: true, repo: repo.full_name, enabled: false };
    },
  },
  {
    name: "get_notify_settings",
    title: "完了通知の設定の確認",
    description:
      "リポジトリの完了通知（マージ・公開・TestFlight への提出。iPhone と Mac に鳴る）のオン・オフを返す。設定の無いリポジトリは、すべてオン（既定）。repo を省くと、設定を変えたことのあるリポジトリの一覧と既定値を返す",
    inputSchema: { type: "object", properties: { repo: { type: "string", description: "リポジトリ（owner/name）。省略可", maxLength: 200 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      if (typeof a.repo === "string") {
        const ref = checkRepoName(a.repo);
        const full = `${ref.owner}/${ref.name}`.toLowerCase();
        return { ok: true, repo: full, delivery_configured: apnsConfigured(ctx.env), ...(await getNotifySettings(ctx.env, full)) };
      }
      const rows = await ctx.env.DB.prepare("SELECT repo_full_name, merge_enabled, deploy_enabled, testflight_enabled FROM notify_settings ORDER BY repo_full_name LIMIT 200").all<{
        repo_full_name: string;
        merge_enabled: number;
        deploy_enabled: number;
        testflight_enabled: number;
      }>();
      return {
        ok: true,
        /** サーバーからの通知（APNs）が実際に送れる状態か（認証キーがそろっているか）。false の間、アプリは自前の確認で通知する */
        delivery_configured: apnsConfigured(ctx.env),
        defaults: NOTIFY_DEFAULTS,
        repos: rows.results.map((r) => ({ repo: r.repo_full_name, merge: r.merge_enabled === 1, deploy: r.deploy_enabled === 1, testflight: r.testflight_enabled === 1 })),
      };
    },
  },
  {
    name: "set_notify_settings",
    title: "完了通知の設定",
    description: "リポジトリごとに、完了通知の種類（merge=マージ・deploy=公開・testflight=TestFlight への提出）をオン・オフする。指定した種類だけ変わる",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoArg,
        merge: { type: "boolean", description: "マージの完了を通知する" },
        deploy: { type: "boolean", description: "公開（デプロイ）の完了を通知する" },
        testflight: { type: "boolean", description: "TestFlight への提出の完了を通知する" },
      },
      required: ["repo"],
    },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const repo = await ownedRepo(ctx, a.repo as string);
      const patch: Partial<NotifySettings> = {};
      for (const k of ["merge", "deploy", "testflight"] as const) if (typeof a[k] === "boolean") patch[k] = a[k] as boolean;
      const next = await setNotifySettings(ctx.env, repo.full_name, patch);
      return { ok: true, repo: repo.full_name, ...next };
    },
  },
  {
    name: "get_testflight_settings",
    title: "TestFlight の待ち時間の確認",
    description:
      "TestFlight のまとめ送りの待ち時間（静けさの待ち・最長の待ち。分）を返す。全体の既定と、アプリごとの上書き（登録名。大文字小文字は同じアプリ）。repo を渡すと、そのアプリに効く値も返す。判定の間隔は各アプリの .upbeater/testflight.yml の schedule（既定 10 分）",
    inputSchema: { type: "object", properties: { repo: { type: "string", description: "アプリのリポジトリ（owner/name か name）。省略可", maxLength: 200 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const s = await loadWaitSettings(ctx.env, ctx.owner_id);
      const out: { ok: true } & Record<string, unknown> = { ok: true, ...s, limits: WAIT_LIMITS, builtin: WAIT_DEFAULTS };
      // Mac への反映の結果（queued / running / success / failure）。failure の時、Mac は前の値のまま
      if (s.applied_run !== null && ctx.env.TESTFLIGHT_SETTINGS_REPO) {
        const r = await ctx.env.DB.prepare("SELECT r.status, r.conclusion FROM runs r JOIN repos p ON p.id = r.repo_id WHERE p.owner_id = ? AND lower(p.full_name) = ? AND r.number = ?")
          .bind(ctx.owner_id, ctx.env.TESTFLIGHT_SETTINGS_REPO.toLowerCase(), s.applied_run)
          .first<{ status: string; conclusion: string | null }>();
        out.apply_status = r ? (r.status === "completed" ? r.conclusion : r.status) : null;
        if (out.apply_status === "failure" || out.apply_status === "cancelled") out.note = "Mac への反映に失敗しました。Mac は前の値のままです。もう一度保存してください";
      }
      if (typeof a.repo === "string" && a.repo) out.effective = { app: a.repo.split("/").pop()!.toLowerCase(), ...effectiveWait(s, a.repo.split("/").pop()!) };
      return out;
    },
  },
  {
    name: "set_testflight_settings",
    title: "TestFlight の待ち時間の設定",
    description:
      "TestFlight のまとめ送りの待ち時間を変える。default は全体の既定、apps は登録名ごとの上書き（null で上書きを外す）。範囲：静けさ 0〜240 分（0 は変更を見たら次の判定ですぐ送る）・最長 10〜1440 分・最長 ≧ 静けさ。範囲外は保存せず理由を返す。Runner の Mac の config.json へは Upbeater の定義（testflight-settings.yml）の手動実行で渡し、次の送り判定から効く",
    inputSchema: {
      type: "object",
      properties: {
        default: { type: "object", description: "全体の既定", properties: { quiet_minutes: int("静けさの待ち（分）", 0, 240), max_wait_minutes: int("最長の待ち（分）", 10, 1440) }, required: ["quiet_minutes", "max_wait_minutes"] },
        apps: {
          type: "object",
          description: "登録名（例 world-rulers.）→ { quiet_minutes, max_wait_minutes }。大文字小文字は同じアプリ",
          properties: {},
          additionalProperties: { type: "object", properties: { quiet_minutes: int("静けさの待ち（分）", 0, 240), max_wait_minutes: int("最長の待ち（分）", 10, 1440) }, required: ["quiet_minutes", "max_wait_minutes"] },
        },
        remove_apps: { type: "array", description: "上書きを外す登録名（全体の既定に戻す）", maxItems: 20, items: str("登録名", 100) },
      },
    },
    async run(ctx, a) {
      const cur = await loadWaitSettings(ctx.env, ctx.owner_id);
      const removed = Object.fromEntries(((a.remove_apps as string[] | undefined) ?? []).map((n) => [n, null]));
      const req = { ...(a.default !== undefined ? { default: a.default } : {}), ...(a.apps !== undefined || Object.keys(removed).length ? { apps: { ...removed, ...((a.apps as object) ?? {}) } } : {}) };
      const plan = planPatch(cur, req);
      if (!plan.ok) throw new OpError("invalid_input", plan.error);
      const target = ctx.env.TESTFLIGHT_SETTINGS_REPO;
      if (!target) throw new OpError("not_configured", "設定を Mac へ渡す定義のリポジトリ（TESTFLIGHT_SETTINGS_REPO）が決まっていません", { needsHuman: true });
      const repo = await ownedRepo(ctx, target);
      const settings = JSON.stringify(plan.patch);
      if (settings.length > 1000) throw new OpError("invalid_input", "一度に変える量が多すぎます。アプリを分けて設定してください");
      const r = await coordinatorCall<EventOutcome>(ctx.env, repo.id, "/event", {
        event: { kind: "manual", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha: null, actor: "mcp", isFork: false, workflowFile: SETTINGS_WORKFLOW, inputs: { settings } },
        useDefaultBranch: true,
      });
      if (r.status === "created" && r.runs.length === 0) throw new OpError("no_run", `${SETTINGS_WORKFLOW} が ${repo.full_name} にありません`);
      if (r.status === "skipped" || r.status === "failed") throw new OpError(r.status === "failed" ? "github_error" : "skipped", r.reason, { needsHuman: r.status === "failed" });
      const run = r.status === "created" ? r.runs[0]!.number : null;
      const next = { ...plan.next, updated_at: Date.now(), applied_run: run };
      await saveWaitSettings(ctx.env, ctx.owner_id, next);
      // GitHub に届かず後で起こす時（queued_retry）は、実行の番号がまだ無いので反映の結果を追えない。その旨を返す
      const note = run === null ? "Mac へは少し後に反映します（GitHub に届かないため）。反映を確かめるには、Mac で upbeater-testflight settings get を見てください" : "次の送り判定から新しい値で計算します（待ちを最初からやり直しません）";
      return { ok: true, ...next, limits: WAIT_LIMITS, pending: run === null, note };
    },
  },
  {
    name: "send_testflight_now",
    title: "今すぐ TestFlight へ送る",
    description:
      "アプリを main の最新で TestFlight へ送る（組み立ては必ず Mac）。同じアプリの送信がすでに待ち・実行中なら 2 本目を起こさず already を返す。priority を top にすると、待っているほかの実行より先に始める（待ち中の送信は繰り上げる。枠が埋まっていれば、やり直せる検査・ビルドを中断する）。前回と同じ内容でも送り、same_as_last で知らせる",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, workflows: { type: "array", description: "送る定義ファイル（例 .upbeater/testflight.yml）。省くと既定の物すべて", items: str("定義ファイルのパス", 200), maxItems: 20 }, priority },
      required: ["repo"],
    },
    async run(ctx, a) {
      const files = a.workflows as string[] | undefined;
      const r = await sendTool(ctx, a.repo as string, { kind: "testflight", ...(files?.length ? { files } : {}), ...(a.priority === "top" ? { top: Date.now() } : {}) });
      const one = r.results[0];
      return { ...r.out, ...(one ? { run: one.run, run_id: one.run_id, same_as_last: one.same_as_last === true, status: one.started ? "running" : "queued" } : {}) };
    },
  },
  {
    name: "publish_now",
    title: "今すぐ公開する",
    description:
      "アプリを main の最新で公開する（send_testflight_now と対になる）。公開の定義が複数ある時は workflows で選ぶ（省くと既定の物すべて。list_timeline の apps に一覧がある）。定義の on に manual が無くても起こせる。同じ公開がすでに待ち・実行中なら 2 本目を起こさない。priority を top にすると、待っているほかの実行より先に始める。DB の構造変更・バックアップ・検査は公開に含めない",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, workflows: { type: "array", description: "公開する定義ファイル（例 .upbeater/deploy.yml）。省くと既定の物すべて", items: str("定義ファイルのパス", 200), maxItems: 20 }, priority },
      required: ["repo"],
    },
    async run(ctx, a) {
      const files = a.workflows as string[] | undefined;
      const r = await sendTool(ctx, a.repo as string, { kind: "deploy", ...(files?.length ? { files } : {}), ...(a.priority === "top" ? { top: Date.now() } : {}) });
      return { ...r.out, results: r.results };
    },
  },
  {
    name: "promote_run",
    title: "待ちを最優先にする",
    description: "待っている公開・TestFlight を、待ち行列の先頭にする。まだ始まっておらず main の最新より古い時は、最新に置き換えて先頭にする",
    inputSchema: { type: "object", properties: { run_id: str("実行の ID", 36) }, required: ["run_id"] },
    async run(ctx, a) {
      const run = await ownedRun(ctx, a.run_id as string);
      if (run.status === "completed") throw new OpError("already_completed", "この実行はもう終わっています");
      const plain = await plainSend(ctx, run);
      const top = Date.now();
      if (plain) {
        const r = await sendTool(ctx, plain.repo, { kind: plain.kind, files: [run.workflow_file], top });
        return { ...r.out, results: r.results };
      }
      const r = await coordinatorCall<{ jobs: number }>(ctx.env, run.repo_id, "/promote", { run_id: run.id, top });
      return { ok: true, run_id: run.id, message: r.jobs ? "先頭で始めます" : "もう最優先です" };
    },
  },
  {
    name: "retry_run",
    title: "最優先でやり直す",
    description: "失敗した実行をやり直す。公開・TestFlight は、古い内容で上書きしないよう main の最新で新しく送る。別の枝・タグ・入力を指定した実行と、それ以外の実行は失敗したジョブを再実行する。priority の既定は top",
    inputSchema: { type: "object", properties: { run_id: str("実行の ID", 36), priority }, required: ["run_id"] },
    async run(ctx, a) {
      const run = await ownedRun(ctx, a.run_id as string);
      if (run.status !== "completed") throw new OpError("not_completed", "この実行はまだ終わっていません");
      const top = a.priority === "normal" ? undefined : Date.now();
      const plain = await plainSend(ctx, run);
      if (plain) {
        const r = await sendTool(ctx, plain.repo, { kind: plain.kind, files: [run.workflow_file], ...(top ? { top } : {}) });
        return { ...r.out, results: r.results };
      }
      const r = await coordinatorCall<{ jobs: number }>(ctx.env, run.repo_id, "/rerun", { run_id: run.id });
      if (!r.jobs) throw new OpError("nothing_to_rerun", "やり直すジョブがありません");
      if (top) await coordinatorCall(ctx.env, run.repo_id, "/promote", { run_id: run.id, top });
      return { ok: true, run_id: run.id, jobs: r.jobs, message: top ? "先頭でやり直します" : "やり直します" };
    },
  },
  {
    name: "list_timeline",
    title: "時系列",
    description:
      "公開・TestFlight の時系列。upcoming（これから。始まる順）・running（いま）・done（終わった事。新しい順）・stopped（最後が失敗のままの物と、いつから止まっているか）を、文まで作って返す。失敗には、何で失敗したか・影響・前との関係・次にすること・該当のログが付く。apps は、アプリごとの公開・TestFlight の定義、最後に送った時刻、まだ送っていない変更。見送り・成功した検査・定期の見回りは返さない",
    inputSchema: {
      type: "object",
      properties: { repo: repoArg, before: int("続きを読む時：前の答えの next_before"), limit: int("終わった事の件数（既定 30、最大 100）", 1, 100), tz_minutes: { type: "integer", description: "文の中の時刻の時刻帯（UTC からの分。既定は日本時間の 540）", minimum: -840, maximum: 840 } },
    },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const repoId = a.repo ? (await ownedRepo(ctx, a.repo as string)).id : undefined;
      return { ok: true, ...(await listTimeline(ctx.env, ctx.owner_id, { repoId, before: a.before as number | undefined, limit: a.limit as number | undefined, tz: a.tz_minutes as number | undefined })) };
    },
  },
  {
    name: "register_push_device",
    title: "通知を受ける端末の登録",
    description:
      "Upbeater アプリ（iPhone・Mac）が、完了通知を受ける端末（APNs のデバイストークン）を登録する。アプリが通知の許可を得た後に自動で呼ぶ。同じトークンを何度呼んでも増えない",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "APNs のデバイストークン（16 進）", maxLength: 200 },
        platform: { type: "string", enum: ["ios", "macos"], description: "端末の種類" },
        bundle_id: str("アプリのバンドル ID（apns-topic）", 100),
        environment: { type: "string", enum: ["production", "sandbox"], description: "TestFlight・App Store は production、開発ビルドは sandbox" },
      },
      required: ["token", "platform", "bundle_id", "environment"],
    },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      const token = (a.token as string).toLowerCase();
      if (!/^[0-9a-f]{32,200}$/.test(token)) throw new OpError("invalid_token", "デバイストークンの形が正しくありません");
      if (!/^[A-Za-z0-9.-]{3,100}$/.test(a.bundle_id as string)) throw new OpError("invalid_bundle_id", "バンドル ID の形が正しくありません");
      const r = await registerPushDevice(ctx.env, { owner_id: ctx.owner_id, token, platform: a.platform as "ios" | "macos", bundle_id: a.bundle_id as string, environment: a.environment as "production" | "sandbox" });
      return { ok: true, registered: true, changed: r.changed, delivery_configured: apnsConfigured(ctx.env) };
    },
  },
  {
    name: "unregister_push_device",
    title: "通知を受ける端末の登録の解除",
    description: "完了通知を受ける端末の登録を解除する（アプリの通知をオフにした時・接続を解除した時）",
    inputSchema: { type: "object", properties: { token: { type: "string", description: "APNs のデバイストークン", maxLength: 200 } }, required: ["token"] },
    annotations: { idempotentHint: true },
    async run(ctx, a) {
      return { ok: true, removed: await unregisterPushDevice(ctx.env, ctx.owner_id, (a.token as string).toLowerCase()) };
    },
  },
  {
    name: "get_request",
    title: "GitHub 操作の状況",
    description: "依頼 ID の GitHub 操作の状況（実行中・成功・失敗、最後のフェーズ、結果または失敗の理由）",
    inputSchema: { type: "object", properties: { request_id: str("依頼 ID", 100) }, required: ["request_id"] },
    annotations: { readOnlyHint: true },
    async run(ctx, a) {
      const r = await ctx.env.DB.prepare("SELECT request_id, tool, status, stage, result, error, created_at, updated_at FROM github_requests WHERE owner_id = ? AND request_id = ?")
        .bind(ctx.owner_id, a.request_id)
        .first<{ result: string | null; error: string | null }>();
      if (!r) return { ok: false, code: "not_found", reason: "その依頼 ID は見つかりません" };
      // 自動マージの予約があれば、いまの状態と履歴（予約・待機・マージ・失敗の理由）を添える
      const am = await ctx.env.DB.prepare(
        "SELECT a.repo_id, a.pr_number, a.status, a.code, a.reason, a.head_sha, a.attempts, a.merge_commit_sha, a.next_check_at, a.updated_at FROM auto_merges a WHERE a.owner_id = ? AND a.request_id = ?",
      )
        .bind(ctx.owner_id, a.request_id)
        .first<{ repo_id: string; pr_number: number }>();
      let auto_merge: unknown;
      if (am) {
        const { repo_id, ...cur } = am;
        const hist = await ctx.env.DB.prepare(
          "SELECT stage, status, reason, needs_human, detail, created_at FROM operations WHERE owner_id = ? AND repo_id = ? AND kind = 'auto_merge' AND json_extract(detail, '$.pr_number') = ? ORDER BY id DESC LIMIT 20",
        )
          .bind(ctx.owner_id, repo_id, am.pr_number)
          .all<{ needs_human: number; detail: string | null }>();
        auto_merge = { ...cur, history: hist.results.map((h) => ({ ...h, needs_human: h.needs_human === 1, detail: parseJson(h.detail) })) };
      }
      return { ok: true, ...r, result: parseJson(r.result), error: parseJson(r.error), ...(auto_merge ? { auto_merge } : {}) };
    },
  },
];

/** ツールを実行する。失敗は例外にせず、フェーズ・理由・再試行の可否として返す */
export async function callTool(ctx: ToolContext, name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new InvalidParams(`ツール「${name}」はありません`);
  const args = validate(tool.inputSchema, rawArgs) as Record<string, unknown>;
  try {
    return await tool.run(ctx, args);
  } catch (e) {
    if (e instanceof OpError) return { ok: false, stage: name, code: e.code, reason: e.message, retryable: e.opts.retryable ?? false, needs_human: e.opts.needsHuman ?? false, ...(e.opts.details ? { details: e.opts.details } : {}) };
    if (e instanceof GitHubError) return { ok: false, stage: name, code: "github_error", reason: e.message, retryable: e.retryable, needs_human: e.needsHuman };
    if (e instanceof HttpError) return { ok: false, stage: name, code: e.code, reason: e.message, retryable: false, needs_human: false };
    console.error("ツールの実行に失敗", name);
    return { ok: false, stage: name, code: "internal_error", reason: "一時的な内部エラー", retryable: true, needs_human: false };
  }
}
