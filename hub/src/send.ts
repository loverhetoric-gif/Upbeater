/**
 * 手動の公開・TestFlight の送信（docs/DESIGN.md「A. 手動の公開・TestFlight」）。
 * 探す・繰り上げる・置き換える・作る、を RepoCoordinator の直列の処理 1 回で行う（2 回押しても 1 本）。
 */
import { listensToBranchPush } from "./apptargets";
import type { Env, JobRow, RepoRow, RunRow, SendKind } from "./env";
import { sendKind } from "./notify";
import { deliveredSql, leafJobs } from "./outcome";
import { RUNNER_ONLINE_MS } from "./routes/runner";
import { cancelRun, createRun, promoteRun, runJobs, runTop, SEND_ACTOR, SUPERSEDED_REASON } from "./runs";
import type { Workflow } from "./workflow";

export interface SendTarget {
  file: string;
  name: string;
  kind: SendKind;
  /** main への push で動くか（手動だけの定義は、ほかに push で動く物があれば既定で選ばない） */
  on_push: boolean;
  /** 既定で選ぶか */
  default: boolean;
  /** 送れない理由（必須の入力があるなど） */
  blocked?: string;
}

/** 定義から、手動で送れる物を選ぶ */
export function sendTargets(workflows: Workflow[], branch: string): SendTarget[] {
  const all = workflows.flatMap((w): SendTarget[] => {
    const kind = sendKind(w.file, w.name, w.publish);
    if (!kind) return [];
    const required = Object.entries(w.on.manual?.inputs ?? {}).filter(([, i]) => i.required && (i.default === undefined || i.default === ""));
    return [
      {
        file: w.file,
        name: w.name,
        kind,
        on_push: listensToBranchPush(w, branch),
        default: true,
        ...(required.length ? { blocked: `入力（${required.map(([k]) => k).join("・")}）が必要なため、ここからは送れません` } : {}),
      },
    ];
  });
  const deployOnPush = all.some((t) => t.kind === "deploy" && t.on_push);
  return all.map((t) => ({ ...t, default: !t.blocked && (t.kind === "testflight" || t.on_push || !deployOnPush) })).sort((a, b) => a.file.localeCompare(b.file));
}

/** 定義の写し（workflows 表）を読む */
export async function storedWorkflows(env: Env, repoId: string): Promise<Workflow[]> {
  const rows = (await env.DB.prepare("SELECT definition FROM workflows WHERE repo_id = ? AND definition IS NOT NULL ORDER BY file").bind(repoId).all<{ definition: string }>()).results;
  return rows.flatMap((r) => {
    try {
      return [JSON.parse(r.definition) as Workflow];
    } catch {
      return [];
    }
  });
}

export interface SendRequest {
  kind: SendKind;
  /** 送る定義。省くと既定で選ぶ物 */
  files?: string[];
  /** 最優先を押した時刻。省くと普通の順 */
  top?: number;
}

export interface SendResult {
  workflow: string;
  name: string;
  status: "created" | "already" | "promoted" | "replaced" | "refused";
  run_id?: string;
  run?: number;
  /** 前回送れた物と同じコミットか */
  same_as_last?: boolean;
  /** 動いている送信が、最新より古いコミットの物か */
  behind?: boolean;
  /** 動いている（始まっている）か */
  started?: boolean;
  reason?: string;
}

/** 最後に送れた実行（beforeNumber を渡すと、その番号より前の最後） */
export async function lastDelivered(env: Env, repoId: string, file: string, beforeNumber?: number): Promise<Pick<RunRow, "id" | "sha" | "number" | "created_at" | "updated_at"> | null> {
  return env.DB.prepare(
    `SELECT r.id, r.sha, r.number, r.created_at, r.updated_at FROM runs r WHERE r.repo_id = ? AND r.workflow_file = ? AND r.status = 'completed' AND r.conclusion = 'success' AND r.number < ? AND ${deliveredSql("r")} ORDER BY r.number DESC LIMIT 1`,
  )
    .bind(repoId, file, beforeNumber ?? Number.MAX_SAFE_INTEGER)
    .first();
}

type Shape = Pick<RunRow, "event" | "ref" | "branch" | "inputs">;

/** 手動の送信と同じ物を送る実行か（既定の枝・既定の入力）。タグ・別の枝・入力を指定した実行は、まとめも置き換えもしない */
export function isPlainSend(run: Shape, defaultBranch: string, defaults: Record<string, string>): boolean {
  if (run.event === "pull_request" || run.branch !== defaultBranch || run.ref?.startsWith("refs/tags/")) return false;
  const given = run.inputs ? (JSON.parse(run.inputs) as Record<string, unknown>) : {};
  return Object.entries(given).every(([k, v]) => String(v) === (defaults[k] ?? ""));
}

/** 手動の入力の既定値 */
export function defaultInputs(w: Pick<Workflow, "on"> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, i] of Object.entries(w?.on.manual?.inputs ?? {})) if (i.default !== undefined) out[k] = i.default;
  return out;
}

const LIVE = new Set<JobRow["status"]>(["blocked", "queued", "claimed"]);

/** 待ち・実行中の送信（新しい順）。定期の判定だけの実行は、送るジョブが待ち・実行中の時だけ数える */
async function activeSends(env: Env, repo: RepoRow, file: string, defaults: Record<string, string>): Promise<{ run: RunRow; started: boolean }[]> {
  const runs = (
    await env.DB.prepare("SELECT * FROM runs WHERE repo_id = ? AND workflow_file = ? AND status != 'completed' AND event != 'pull_request' ORDER BY number DESC").bind(repo.id, file).all<RunRow>()
  ).results;
  const out: { run: RunRow; started: boolean }[] = [];
  for (const run of runs) {
    if (!isPlainSend(run, repo.default_branch, defaults)) continue;
    const jobs = await runJobs(env, run.id);
    if (run.event === "schedule" && !leafJobs(jobs).some((j) => LIVE.has(j.status))) continue;
    out.push({ run, started: jobs.some((j) => j.status === "claimed" || j.claimed_at !== null) });
  }
  return out;
}

export interface BrokenDefinition {
  file: string;
  reason: string;
}

/** 最新のコミット（head）の定義で送る。RepoCoordinator の直列の処理の中だけで呼ぶ */
export async function sendNow(env: Env, repo: RepoRow, head: string, workflows: Workflow[], req: SendRequest, now = Date.now(), broken: BrokenDefinition[] = []): Promise<SendResult[]> {
  const targets = sendTargets(workflows, repo.default_branch).filter((t) => t.kind === req.kind);
  const defaults = targets.filter((t) => t.default);
  const chosen: (SendTarget | string)[] = req.files ? req.files.map((f) => targets.find((t) => t.file === f) ?? f) : defaults.length ? defaults : targets;
  const out: SendResult[] = [];
  // 誤りがあって読めない定義は、黙って除かずに誤りの場所を返す
  for (const b of broken) if (req.files ? req.files.includes(b.file) : sendKind(b.file, "") === req.kind) out.push({ workflow: b.file, name: b.file, status: "refused", reason: `定義ファイルに誤りがあります（${b.reason}）` });
  for (const t of chosen) {
    if (typeof t === "string" && broken.some((b) => b.file === t)) continue;
    if (typeof t === "string") {
      out.push({ workflow: t, name: t, status: "refused", reason: `${t} は${req.kind === "deploy" ? "公開" : "TestFlight"}の定義ではないか、main にありません` });
      continue;
    }
    const base = { workflow: t.file, name: t.name };
    if (t.blocked) {
      out.push({ ...base, status: "refused", reason: t.blocked });
      continue;
    }
    const wf = workflows.find((w) => w.file === t.file)!;
    const inputs = defaultInputs(wf);
    const active = await activeSends(env, repo, t.file, inputs);
    const same = (await lastDelivered(env, repo.id, t.file))?.sha === head;
    // 最新のコミットの送信がもうある：2 本目を作らない。最優先なら繰り上げる
    const current = active.find((a) => a.run.sha === head);
    if (current) {
      const changed = req.top ? await promoteRun(env, repo, current.run.id, req.top, now) : 0;
      out.push({ ...base, status: changed > 0 && !current.started ? "promoted" : "already", run_id: current.run.id, run: current.run.number, started: current.started, same_as_last: same });
      continue;
    }
    const waiting = active.filter((a) => !a.started);
    if (waiting.length === 0 && active.length > 0) {
      const a = active[0]!;
      if (req.top) await promoteRun(env, repo, a.run.id, req.top, now);
      out.push({ ...base, status: "already", run_id: a.run.id, run: a.run.number, started: true, behind: true });
      continue;
    }
    // 古いコミットの、まだ始まっていない送信は最新に置き換える（最優先だった物は最優先のまま）
    let top = req.top;
    for (const w of waiting) {
      top = top ?? (await runTop(env, w.run.id)) ?? undefined;
      await cancelRun(env, repo, w.run.id, now, SUPERSEDED_REASON);
    }
    const run = await createRun(
      env,
      repo,
      wf,
      { kind: "manual", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha: head, actor: SEND_ACTOR, isFork: false, inputs },
      now,
      { forced: true, ...(top ? { top } : {}) },
    );
    out.push({ ...base, status: waiting.length ? "replaced" : "created", run_id: run.run_id, run: run.number, same_as_last: same });
  }
  return out;
}

/** 送信を受け取れる Runner がつながっているか */
export async function runnerOnline(env: Env, ownerId: string, now = Date.now()): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM runners WHERE owner_id = ? AND revoked_at IS NULL AND ephemeral = 0 AND last_seen_at > ? LIMIT 1").bind(ownerId, now - RUNNER_ONLINE_MS).first());
}

/** 受け付けた後の文（画面・MCP で同じ） */
export function sendMessage(kind: SendKind, results: SendResult[], top: boolean, online: boolean): string {
  const refused = results.filter((r) => r.status === "refused");
  const ok = results.filter((r) => r.status !== "refused");
  if (ok.length === 0) return refused[0]?.reason ?? (kind === "deploy" ? "公開の定義がありません" : "TestFlight の定義がありません");
  const parts: string[] = [];
  if (ok.every((r) => r.status === "already" && r.started)) parts.push("送っています");
  else if (!online) parts.push(top ? "Mac がオフラインです。つながり次第、先頭で送ります" : "Mac がオフラインです。つながり次第、順番に送ります");
  else if (ok.every((r) => r.status === "already")) parts.push(top ? "もう先頭で待っています" : "もう順番を待っています");
  else parts.push(top ? "先頭で送ります" : "送ります");
  if (ok.some((r) => r.behind)) parts.push("いま送っているのは、最新より前の変更です");
  if (ok.every((r) => r.same_as_last)) parts.push("前回と同じ内容です");
  for (const r of refused) parts.push(`${r.name}：${r.reason}`);
  return parts.join("。");
}
