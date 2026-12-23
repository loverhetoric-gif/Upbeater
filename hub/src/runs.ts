/**
 * 実行の管理：イベントから run と job を作り、needs の順に待ち行列へ入れる。
 * concurrency の同じ group では古いジョブを取り消し、同時に動くのは常に 1 つ（公開系の直列化）。
 * 状態の遷移は RepoCoordinator（リポジトリごとの Durable Object）の中で直列に行う。
 */
import { apnsConfigured } from "./apns";
import { planAfterMerge, listensToBranchPush, KIND_LABEL, type AppKind } from "./apptargets";
import { enqueueCheck } from "./checks";
import type { Env, JobRow, JobSpec, RepoRow, RunRow } from "./env";
import { TERMINAL } from "./env";
import { queueMissingNotice } from "./hubout";
import { failureSentence, runKind } from "./failure-store";
import { classifyWorkflow, enqueueDone, enqueueFailure, sendKind } from "./notify";
import { delivered, deliveredSql } from "./outcome";
import { isPreemptible } from "./preempt";
import { operationStatement, recordOperation } from "./operations";
import { comboLabel, evaluateIf, expandMatrix, parseWorkflow, topoOrder, triggerMatches, type Event, type Job, type Problem, type Supersede, type Workflow } from "./workflow";

export interface EventInfo {
  kind: Event["kind"];
  ref: string | null;
  branch: string | null;
  tag?: string | null;
  sha: string;
  actor: string | null;
  isFork: boolean;
  changedFiles?: string[];
  /** 手動・定期実行で対象にする定義ファイル */
  workflowFile?: string;
  inputs?: Record<string, string>;
}

export function toMatchEvent(e: EventInfo): Event {
  switch (e.kind) {
    case "push":
      return e.tag ? { kind: "push", tag: e.tag } : { kind: "push", branch: e.branch ?? "", ...(e.changedFiles ? { changedFiles: e.changedFiles } : {}) };
    case "pull_request":
      return { kind: "pull_request", baseBranch: e.branch ?? "" };
    case "delete":
      return { kind: "delete", branch: e.branch ?? "" };
    default:
      return { kind: e.kind };
  }
}

/** 「検査は手元で行う」がオンか（既定はオン。"0"・"false"・"off" だけがオフ） */
export function localChecksEnabled(env: Pick<Env, "LOCAL_CHECKS">): boolean {
  const v = (env.LOCAL_CHECKS ?? "").trim().toLowerCase();
  return !["0", "false", "off"].includes(v);
}

/**
 * 「検査は手元で行う」で、このイベントでは実行を 1 件も作らないか。
 * PR と、既定の枝以外への push が対象（タグ・手動・定期・ブランチの削除は今まで通り）
 */
export function skipEventForLocalChecks(env: Pick<Env, "LOCAL_CHECKS">, repo: Pick<RepoRow, "default_branch">, e: Pick<EventInfo, "kind" | "branch" | "tag">): boolean {
  if (!localChecksEnabled(env)) return false;
  if (e.kind === "pull_request") return true;
  return e.kind === "push" && !e.tag && e.branch !== repo.default_branch;
}

/** 既定の枝以外への push で、写しの定義に枝の名指しがあるかを確かめる場面か（「検査は手元で行う」がオンの時だけ） */
export function needsNamedBranchCheck(env: Pick<Env, "LOCAL_CHECKS">, repo: Pick<RepoRow, "default_branch">, e: Pick<EventInfo, "kind" | "branch" | "tag">): boolean {
  return localChecksEnabled(env) && e.kind === "push" && !e.tag && !!e.branch && e.branch !== repo.default_branch;
}

/** 定義のうち、この枝を on.push.branches で名指しした（型の一致を含む）定義のファイル名。枝の指定の無い定義は含めない */
export function namedBranchFiles(defs: Pick<Workflow, "file" | "on">[], branch: string): string[] {
  return defs.filter((w) => !isUnnamedPush(w) && triggerMatches(w.on, { kind: "push", branch })).map((w) => w.file);
}

/** 既定の枝の定義の写し（syncWorkflows の workflows 表）から、この枝を名指しした定義のファイル名を読む。GitHub は読まず、D1 にも書かない */
export async function loadNamedBranchFiles(env: Env, repo: Pick<RepoRow, "id">, branch: string): Promise<string[]> {
  const rows = (await env.DB.prepare("SELECT file, definition FROM workflows WHERE repo_id = ? AND definition IS NOT NULL").bind(repo.id).all<{ file: string; definition: string }>()).results;
  const defs = rows.flatMap((r) => {
    try {
      const w = JSON.parse(r.definition) as Pick<Workflow, "on">;
      return w && typeof w.on === "object" && w.on ? [{ file: r.file, on: w.on }] : [];
    } catch {
      return [];
    }
  });
  return namedBranchFiles(defs, branch);
}

/** 枝の指定の無い push の定義か（on.push があり、branches が無い・空）。「検査は手元で行う」で既定の枝への push でも動かさない */
export function isUnnamedPush(w: Pick<Workflow, "on">): boolean {
  return w.on.push !== undefined && (w.on.push.branches?.length ?? 0) === 0;
}

export interface CreatedRun {
  run_id: string;
  number: number;
  workflow: string;
  conclusion?: string;
}

/** concurrency の group の ${{ matrix.x }}・${{ ref }}・${{ branch }}・${{ event }} を、この実行の値に置き換える */
export function concurrencyGroup(group: string, e: Pick<EventInfo, "kind" | "ref" | "branch">, combo?: Record<string, unknown> | null): string {
  return group.replace(/\$\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (m, name: string) => {
    if (name.startsWith("matrix.")) return String(combo?.[name.slice(7)] ?? "");
    if (name === "ref") return e.ref ?? "";
    if (name === "branch") return e.branch ?? "";
    if (name === "event") return e.kind;
    return m;
  });
}

/** 古い実行の自動取り消しの方式（定義で省くと、公開・TestFlight は実行中も、それ以外は始まっていないものだけ。cancel-in-progress: false を明示した定義は取り消さない） */
export function supersedeMode(w: Pick<Workflow, "file" | "name" | "supersede" | "jobs" | "publish">): Supersede {
  if (w.supersede) return w.supersede;
  // publish: true だけで公開とした定義は、実行中を中断しない（名前から公開と分かる物だけの既定）
  const release = classifyWorkflow(w.file, w.name) !== null && sendKind(w.file, w.name, w.publish) !== null;
  // ジョブの concurrency で cancel-in-progress: false を明示した定義は、実行中のものを中断しない。
  // 公開・TestFlight は始まっていない古い実行だけ取り消し、それ以外はすべて順番に実行する
  if (w.jobs.some((j) => j.concurrency && !j.concurrency.cancelInProgress)) return release ? "queued" : "off";
  return release ? "in-progress" : "queued";
}

/** 重いジョブの推定に使う、手順の中の組み立ての道具（特定のアプリに依らない一般的な道具の名前だけ） */
const HEAVY_TOOLS = /(^|[\s;&|(`'"/])(xcodebuild|fastlane|gradlew?|flutter\s+build)(?=$|[\s;&|)`'"])/m;

/** 重いジョブか：定義の heavy を優先し、省くと TestFlight の定義・install-ios・重い組み立ての道具で推定する */
export function isHeavyJob(w: Pick<Workflow, "file" | "name">, j: Pick<Job, "heavy" | "steps">): boolean {
  if (typeof j.heavy === "boolean") return j.heavy;
  if (classifyWorkflow(w.file, w.name) === "testflight") return true;
  return j.steps.some((s) => (s.kind === "uses" && /(^|\/)install-ios(@|$)/.test(s.uses)) || (s.kind === "run" && HEAVY_TOOLS.test(s.run)));
}

/** 古い実行を探す範囲（runs_owner_created の索引で読む行を絞る） */
export const SUPERSEDE_WINDOW_MS = 48 * 60 * 60_000;

/**
 * 同じリポジトリ・同じ定義ファイル・同じ枝への push の古い実行を取り消す（新しい実行を作った直後に呼ぶ）。
 * queued は 1 件もジョブを受け取っていない実行だけ、in-progress は実行中のものも取り消す。戻り値は取り消した実行の数
 */
export async function supersedeOlderRuns(
  env: Env,
  repo: RepoRow,
  newRun: { id: string; workflow_file: string; branch: string | null; created_at: number },
  mode: Supersede,
  now = Date.now(),
): Promise<number> {
  if (mode === "off" || !newRun.branch) return 0;
  const older = await env.DB.prepare(
    `SELECT id, event FROM runs WHERE owner_id = ? AND created_at >= ? AND created_at <= ? AND repo_id = ? AND workflow_file = ? AND branch = ? AND (event = 'push' OR (event = 'manual' AND actor = '${SEND_ACTOR}')) AND status != 'completed' AND id != ?
     ORDER BY created_at`,
  )
    .bind(repo.owner_id, newRun.created_at - SUPERSEDE_WINDOW_MS, newRun.created_at, repo.id, newRun.workflow_file, newRun.branch, newRun.id)
    .all<{ id: string; event: string }>();
  let n = 0;
  for (const o of older.results) {
    // 手動の送信は、始まっていれば中断しない
    if (mode === "queued" || o.event === "manual") {
      // 1 件でもジョブを受け取った（始まった）実行は最後まで動かす
      const started = await env.DB.prepare("SELECT 1 AS x FROM jobs WHERE run_id = ? AND (claimed_at IS NOT NULL OR status = 'claimed') LIMIT 1").bind(o.id).first();
      if (started) continue;
    }
    // 最優先を押した送信が新しい push に置き換わる時は、新しい方を最優先にする
    const top = await runTop(env, o.id);
    await cancelRun(env, repo, o.id, now, SUPERSEDED_REASON);
    if (top !== null) await promoteRun(env, repo, newRun.id, top, now);
    n++;
  }
  return n;
}

/** 画面・MCP の手動の送信が作った実行の actor（event は manual） */
export const SEND_ACTOR = "send";

/** 同じコミットを手動の送信がもう送っている（待ち・実行中・送れた）か。遅れて届いた push で同じ物を二度送らないために使う */
async function sentByHand(env: Env, repo: RepoRow, w: Workflow, sha: string): Promise<boolean> {
  if (!sendKind(w.file, w.name, w.publish)) return false;
  return !!(await env.DB.prepare(
    `SELECT 1 AS x FROM runs r WHERE r.repo_id = ? AND r.sha = ? AND r.workflow_file = ? AND r.event = 'manual' AND r.actor = ? AND (r.status != 'completed' OR (r.conclusion = 'success' AND ${deliveredSql("r")})) LIMIT 1`,
  )
    .bind(repo.id, sha, w.file, SEND_ACTOR)
    .first());
}

/** 新しい実行・更新に置き換わって取り消された時の理由（時系列には出さない） */
export const SUPERSEDED_REASON = "新しい実行に置き換わりました";
export const REPLACED_REASON = "新しい更新に置き換わりました";

/** 実行の最優先の時刻（押されていなければ null） */
export async function runTop(env: Env, runId: string): Promise<number | null> {
  return (await env.DB.prepare("SELECT MIN(json_extract(spec, '$.top')) AS top FROM jobs WHERE run_id = ?").bind(runId).first<{ top: number | null }>())?.top ?? null;
}

/**
 * 実行を最優先にする：終わっていないすべてのジョブに押した時刻を付ける（既に最優先なら、先に押した時刻のまま）。
 * concurrency の順番待ちなら、同じ group のまだ受け取られていない普通のジョブと入れ替える。戻り値は変えたジョブの数
 */
export async function promoteRun(env: Env, repo: RepoRow, runId: string, top: number, now = Date.now()): Promise<number> {
  const r = await env.DB.prepare(
    "UPDATE jobs SET spec = json_set(spec, '$.top', ?) WHERE run_id = ? AND status IN ('waiting', 'blocked', 'queued', 'claimed') AND json_extract(spec, '$.top') IS NULL",
  )
    .bind(top, runId)
    .run();
  for (const j of await runJobs(env, runId)) if (j.status === "blocked" && j.concurrency_group) await yieldGroup(env, repo, j.concurrency_group, now);
  return r.meta.changes ?? 0;
}

/** 最優先のジョブが順番待ちの group で、まだ受け取られていない普通のジョブが先頭にいれば、先頭を譲らせる */
async function yieldGroup(env: Env, repo: RepoRow, group: string, now: number): Promise<void> {
  const active = (await env.DB.prepare("SELECT * FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND status IN ('queued', 'claimed')").bind(repo.id, group).all<JobRow>()).results;
  if (active.some((a) => a.status === "claimed" || (JSON.parse(a.spec) as JobSpec).top)) return;
  for (const a of active) {
    // 読んだ後に受け取られていれば変えない
    await env.DB.prepare("UPDATE jobs SET status = 'blocked', reason = ?, updated_at = ? WHERE id = ? AND status = 'queued'").bind("最優先の送信を待っています", now, a.id).run();
  }
  await releaseGroup(env, repo, group, now);
}

async function nextNumber(env: Env, repo: RepoRow): Promise<number> {
  const r = await env.DB.prepare("UPDATE repos SET next_run_number = next_run_number + 1 WHERE id = ? RETURNING next_run_number - 1 AS n")
    .bind(repo.id)
    .first<{ n: number }>();
  return r!.n;
}

function problemsSummary(problems: Problem[]): string {
  return problems.map((p) => `${p.file}:${p.line}:${p.column} ${p.message}`).join("\n");
}

/**
 * 定義ファイルの一覧とイベントから run を作る。
 * opts.catchUpFrom：遅れて届いた古い push の分を新しい基準の版（e.sha）で起こす時の、古い版の SHA。on.push.paths のある定義だけを対象にし、
 * どちらかの版で実行済みの定義は起こさない（paths の無い定義は、新しい push ですでに動いている）。マージ後の組み立てと入れ替えは起こさない
 */
export async function createRuns(env: Env, repo: RepoRow, e: EventInfo, files: { path: string; text: string }[], now = Date.now(), opts: { catchUpFrom?: string } = {}): Promise<CreatedRun[]> {
  const created: CreatedRun[] = [];
  // 既定の枝以外への push は、既定の枝の写しでその枝を名指しした定義だけを動かす（docs/DESIGN.md「検査は手元で行う」の 1）
  let named: Set<string> | null = null;
  if (skipEventForLocalChecks(env, repo, e)) {
    if (!needsNamedBranchCheck(env, repo, e)) return created;
    named = new Set(await loadNamedBranchFiles(env, repo, e.branch!));
    if (named.size === 0) return created;
  }
  // 既定の枝への push では、枝の指定の無い push の定義（すべての push で動く検査）を動かさない。名指しの定義（公開・TestFlight など）は動かす
  const skipUnnamed = (localChecksEnabled(env) && e.kind === "push" && !e.tag && e.branch === repo.default_branch) || named !== null;
  const parsedAll: Workflow[] = [];
  for (const f of files) {
    if (e.workflowFile && f.path !== e.workflowFile) continue;
    // 写しで名指しされていない定義は、枝の中の中身を読まない（誤りの知らせも出さない）
    if (named && !named.has(f.path)) continue;
    // 読む前に確かめる（定義の誤りを二重に残さない）
    if (opts.catchUpFrom && (await env.DB.prepare("SELECT 1 AS x FROM runs WHERE repo_id = ? AND sha IN (?, ?) AND workflow_file = ? LIMIT 1").bind(repo.id, opts.catchUpFrom, e.sha, f.path).first())) continue;
    const parsed = parseWorkflow(f.path, f.text);
    if (!parsed.ok) {
      // 既定の枝以外の枝の定義の誤りは知らせない（知らせるのは既定の枝だけ）
      if (named) continue;
      // 誤りは実行前に報告し、GitHub にも失敗として表示する（手動・定期では対象のファイルだけ）
      const id = crypto.randomUUID();
      const number = await nextNumber(env, repo);
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, ref, branch, sha, actor, is_fork, status, conclusion, problems, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 'definition_error', ?, ?, ?)`,
        ).bind(id, repo.owner_id, repo.id, number, f.path, f.path, e.kind, e.ref, e.branch, e.sha, e.actor, e.isFork ? 1 : 0, JSON.stringify(parsed.problems), now, now),
        operationStatement(env, { owner_id: repo.owner_id, repo_id: repo.id, run_id: id, kind: "run", stage: "definition", status: "failed", reason: problemsSummary(parsed.problems).slice(0, 1500), needs_human: true }, now),
      ]);
      await enqueueCheck(env, repo, id, {
        name: `Upbeater / ${f.path}`,
        head_sha: e.sha,
        external_id: id,
        status: "completed",
        conclusion: "failure",
        completed_at: new Date(now).toISOString(),
        output: {
          title: "定義ファイルの誤り",
          summary: problemsSummary(parsed.problems),
          annotations: parsed.problems.slice(0, 50).map((p) => ({ path: p.file, start_line: p.line, end_line: p.line, annotation_level: "failure" as const, message: p.message })),
        },
      });
      created.push({ run_id: id, number, workflow: f.path, conclusion: "definition_error" });
      continue;
    }
    const w = parsed.workflow;
    parsedAll.push(w);
    if (skipUnnamed && isUnnamedPush(w)) continue;
    if (opts.catchUpFrom && !w.on.push?.paths) continue;
    if (!triggerMatches(w.on, toMatchEvent(e))) continue;
    if (e.kind === "push" && !e.tag && e.branch === repo.default_branch && (await sentByHand(env, repo, w, e.sha))) continue;
    const run = await createRun(env, repo, w, e, now);
    created.push(run);
    // 同じ枝への push の古い実行を取り消す（タグ・PR・手動・定期は対象外）
    if (e.kind === "push" && !e.tag && e.branch) {
      await supersedeOlderRuns(env, repo, { id: run.run_id, workflow_file: w.file, branch: e.branch, created_at: now }, supersedeMode(w), now);
    }
  }
  // マージ（既定の枝への push）の後は、定義の on に頼らず Mac・iPhone の両方を組み立てて入れる
  if (e.kind === "push" && !e.tag && e.branch === repo.default_branch && !e.workflowFile && !opts.catchUpFrom) {
    created.push(...(await dispatchAfterMerge(env, repo, e, parsedAll, created, now)).runs);
  }
  return created;
}

/**
 * マージ後の Mac・iPhone の組み立てと入れ替え（docs/DESIGN.md「マージ後の Mac・iPhone の組み立てと入れ替え」）。
 * この push で読んだ定義だけを使う（GitHub を新しく読まない）。入れるジョブだけの実行を作り、種類があるのに定義が無ければ知らせる
 */
export async function dispatchAfterMerge(
  env: Env,
  repo: RepoRow,
  e: EventInfo,
  workflows: Workflow[],
  already: CreatedRun[],
  now = Date.now(),
): Promise<{ runs: CreatedRun[]; kinds: AppKind[]; missing: AppKind[] }> {
  const plan = planAfterMerge(workflows);
  const out: CreatedRun[] = [];
  // 同じ定義ファイルの Mac と iPhone（install.yml の mac・iphone など）は 1 つの実行にまとめる
  const byFile = new Map<string, { kinds: AppKind[]; jobs: string[] }>();
  for (const i of plan.installers) {
    const g = byFile.get(i.file) ?? { kinds: [], jobs: [] };
    g.kinds.push(i.kind);
    g.jobs.push(...i.jobs.filter((j) => !g.jobs.includes(j)));
    byFile.set(i.file, g);
  }
  for (const [file, g] of byFile) {
    const w = workflows.find((x) => x.file === file);
    if (!w) continue;
    const inst = { file, kind: g.kinds.join("+"), jobs: w.jobs.map((j) => j.id).filter((id) => g.jobs.includes(id)) };
    // この push で、その定義の実行を作った（二重に動かさない）
    if (already.some((c) => c.workflow === inst.file)) continue;
    // 既定の枝への push を聞く定義は、その paths に従う（外れたなら動かさない）
    // （「検査は手元で行う」で動かさない、枝の指定の無い push の定義は聞いていないとみなす）
    const skippedUnnamed = localChecksEnabled(env) && isUnnamedPush(w);
    if (!skippedUnnamed && listensToBranchPush(w, repo.default_branch)) continue;
    // 同じコミット・同じ定義の実行がすでにある（Webhook の再送・定期照合での二度目）
    const dup = await env.DB.prepare("SELECT 1 AS x FROM runs WHERE repo_id = ? AND sha = ? AND workflow_file = ? LIMIT 1").bind(repo.id, e.sha, inst.file).first();
    if (dup) continue;
    const run = await createRun(env, repo, w, e, now, { jobs: inst.jobs, afterMerge: inst.kind });
    out.push(run);
    // まだ始まっていない古い入れ替えは取り消し、最新だけを入れる（実行中は中断しない）
    if (e.branch) await supersedeOlderRuns(env, repo, { id: run.run_id, workflow_file: w.file, branch: e.branch, created_at: now }, "queued", now);
  }
  for (const kind of plan.missing) await noteMissing(env, repo, e.sha, kind, now);
  return { runs: out, kinds: plan.kinds, missing: plan.missing };
}

/**
 * 種類はあるのに入れる定義が無い：要対応として残し（同じ原因の未解決は 1 行に束ね、回数を数える）、
 * WORLD ruler. のハブへ知らせる（封筒の ID で、同じマージでは二度送らない）
 */
async function noteMissing(env: Env, repo: RepoRow, sha: string, kind: AppKind, now: number): Promise<void> {
  const name = KIND_LABEL[kind];
  await recordOperation(
    env,
    { owner_id: repo.owner_id, repo_id: repo.id, kind: "after_merge", stage: "missing", status: "failed", needs_human: true, reason: `main へのマージ後に ${name} へ入れる定義がありません（.upbeater/ に ${name} を組み立てて入れるジョブを足してください）`, detail: { kind, sha } });
  await queueMissingNotice(env, { repo: repo.full_name, repoId: repo.id, kind, sha }, now).catch(() => false);
}

export async function createRun(env: Env, repo: RepoRow, w: Workflow, e: EventInfo, now: number, opts: { jobs?: string[]; afterMerge?: string; forced?: boolean; top?: number } = {}): Promise<CreatedRun> {
  const id = crypto.randomUUID();
  const number = await nextNumber(env, repo);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, ref, branch, sha, actor, is_fork, status, inputs, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    ).bind(id, repo.owner_id, repo.id, number, w.file, w.name, e.kind, e.ref, e.branch, e.sha, e.actor, e.isFork ? 1 : 0, e.inputs ? JSON.stringify(e.inputs) : null, now, now),
  ];
  let order = 0;
  // 公開・TestFlight の定義は、リポジトリ × 定義ファイルごとの列で 1 件ずつ動かす
  const kind = sendKind(w.file, w.name, w.publish);
  const lane = kind || classifyWorkflow(w.file, w.name) ? w.file : null;
  const heavy = new Map(w.jobs.map((j) => [j.id, isHeavyJob(w, j)]));
  const only = opts.jobs ? new Set(opts.jobs) : null;
  for (const j of topoOrder(w.jobs)) {
    if (only && !only.has(j.id)) continue;
    const combos = j.matrix ? expandMatrix(j.matrix) : [null];
    for (const combo of combos) {
      const spec: JobSpec = {
        steps: j.steps,
        env: { ...w.env, ...j.env },
        secrets: j.secrets,
        timeout: j.timeout,
        artifacts: j.artifacts,
        ...(j.cache ? { cache: j.cache } : {}),
        ...(heavy.get(j.id) ? { heavy: true } : {}),
        ...(lane ? { lane } : {}),
        kind,
        ...(opts.forced ? { forced: true } : {}),
        ...(opts.top ? { top: opts.top } : {}),
        ...(isPreemptible(w, j) ? { preemptible: true } : {}),
      };
      const group = j.concurrency ? concurrencyGroup(j.concurrency.group, e, combo) : null;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, matrix, needs, if_expr, runs_on, spec, concurrency_group, cancel_in_progress, rerunnable, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          repo.owner_id,
          id,
          repo.id,
          j.id,
          combo ? `${j.name ?? j.id} (${comboLabel(combo)})` : (j.name ?? j.id),
          combo ? JSON.stringify(combo) : null,
          JSON.stringify(j.needs),
          j.if ?? null,
          JSON.stringify(j.runsOn),
          JSON.stringify(spec),
          group,
          j.concurrency?.cancelInProgress === false ? 0 : 1,
          j.rerunnable ? 1 : 0,
          now + order++, // 作った順を保つ
          now,
        ),
      );
    }
  }
  stmts.push(operationStatement(env, { owner_id: repo.owner_id, repo_id: repo.id, run_id: id, kind: "run", stage: "created", status: "ok", detail: { workflow: w.file, event: e.kind, sha: e.sha, number, ...(opts.afterMerge ? { after_merge: opts.afterMerge, jobs: opts.jobs } : {}) } }, now));
  await env.DB.batch(stmts);
  await advanceRun(env, repo, id, now);
  return { run_id: id, number, workflow: w.file };
}

export async function runJobs(env: Env, runId: string): Promise<JobRow[]> {
  return (await env.DB.prepare("SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at, id").bind(runId).all<JobRow>()).results;
}

const isTerminal = (s: string) => (TERMINAL as readonly string[]).includes(s);

async function setStatus(env: Env, job: JobRow, status: JobRow["status"], reason: string | null, now: number): Promise<void> {
  await env.DB.prepare("UPDATE jobs SET status = ?, reason = ?, updated_at = ?, finished_at = CASE WHEN ? IN ('succeeded','failed','cancelled','skipped') THEN ? ELSE finished_at END WHERE id = ?")
    .bind(status, reason, now, status, now, job.id)
    .run();
  job.status = status;
  job.reason = reason;
}

/**
 * 待ちのジョブを進める：needs がすべて終わったものの if を評価し、concurrency の門を通す。
 * 何度呼んでも同じ結果になる（冪等）。
 */
export async function advanceRun(env: Env, repo: RepoRow, runId: string, now = Date.now()): Promise<void> {
  const run = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first<RunRow>();
  if (!run || run.status === "completed") return;
  const jobs = await runJobs(env, runId);
  let changed = true;
  while (changed) {
    changed = false;
    for (const j of jobs) {
      if (j.status !== "waiting") continue;
      const needs = JSON.parse(j.needs) as string[];
      const deps = jobs.filter((d) => needs.includes(d.job_key));
      if (deps.some((d) => !isTerminal(d.status))) continue;
      const vars: Record<string, string | number | boolean | null> = {
        event: run.event,
        branch: run.branch,
        ref: run.ref,
        sha: run.sha,
        repo: repo.full_name,
        actor: run.actor,
      };
      for (const [k, v] of Object.entries(j.matrix ? (JSON.parse(j.matrix) as Record<string, string>) : {})) vars[`matrix.${k}`] = v;
      for (const [k, v] of Object.entries(run.inputs ? (JSON.parse(run.inputs) as Record<string, string>) : {})) vars[`inputs.${k}`] = v;
      for (const d of deps) vars[`needs.${d.job_key}.result`] = d.status === "succeeded" ? "success" : d.status === "skipped" ? "skipped" : d.status === "cancelled" ? "cancelled" : "failure";
      const status = {
        anyFailed: deps.some((d) => d.status === "failed" || (d.status === "skipped" && d.reason === "依存先の失敗")),
        anyCancelled: deps.some((d) => d.status === "cancelled"),
      };
      let run_ = false;
      try {
        run_ = evaluateIf(j.if_expr ?? undefined, { vars, status });
      } catch {
        run_ = false;
      }
      if (!run_) {
        await setStatus(env, j, "skipped", status.anyFailed || status.anyCancelled ? "依存先の失敗" : "条件（if）に合いません", now);
        await reportJob(env, repo, run, j, now);
        changed = true;
        continue;
      }
      await gate(env, repo, run, j, now);
      changed = true;
    }
  }
  await finishRunIfDone(env, repo, run, jobs, now);
}

/** concurrency の門：古いものを取り消し、group で同時に動くのは 1 つだけにする */
async function gate(env: Env, repo: RepoRow, run: RunRow, j: JobRow, now: number): Promise<void> {
  if (!j.concurrency_group) {
    await setStatus(env, j, "queued", null, now);
    await reportJob(env, repo, run, j, now);
    return;
  }
  if (j.cancel_in_progress) {
    // 同じ group の古いジョブ（まだ始まっていないもの）は取り消す。実行中のものには中断を指示する
    const older = await env.DB.prepare(
      `SELECT * FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND id != ? AND created_at < ? AND status IN ('waiting', 'blocked', 'queued', 'claimed')`,
    )
      .bind(repo.id, j.concurrency_group, j.id, j.created_at)
      .all<JobRow>();
    const mine = JSON.parse(j.spec) as JobSpec;
    for (const o of older.results) {
      const theirs = JSON.parse(o.spec) as JobSpec;
      // 始まっている公開・TestFlight は、どちらかが手動の送信なら中断せず、終わるのを待つ
      if (o.status === "claimed" && theirs.kind && (mine.forced || theirs.forced)) continue;
      if (theirs.top && !mine.top && o.run_id !== run.id) {
        // 置き換える相手が最優先なら、最優先を引き継ぐ
        mine.top = theirs.top;
        j.spec = JSON.stringify(mine);
        await promoteRun(env, repo, run.id, theirs.top, now);
      }
      if (o.status === "claimed") {
        await env.DB.prepare("UPDATE jobs SET cancel_requested = 1, spec = json_remove(spec, '$.preempting'), updated_at = ? WHERE id = ? AND status = 'claimed'").bind(now, o.id).run();
      } else {
        await setStatus(env, o, "cancelled", REPLACED_REASON, now);
        const orun = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(o.run_id).first<RunRow>();
        if (orun) {
          await reportJob(env, repo, orun, o, now);
          if (o.run_id !== run.id) await advanceRun(env, repo, o.run_id, now);
        }
      }
    }
  }
  const busy = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND id != ? AND (status IN ('queued', 'claimed') OR (status = 'blocked' AND created_at < ?))`,
  )
    .bind(repo.id, j.concurrency_group, j.id, j.created_at)
    .first<{ n: number }>();
  await setStatus(env, j, (busy?.n ?? 0) > 0 ? "blocked" : "queued", (busy?.n ?? 0) > 0 ? "同じ concurrency の実行を待っています" : null, now);
  await reportJob(env, repo, run, j, now);
  if ((busy?.n ?? 0) > 0 && (JSON.parse(j.spec) as JobSpec).top) await yieldGroup(env, repo, j.concurrency_group, now);
}

/** group の先頭で待っているジョブを動かす（前のジョブが終わった時に呼ぶ） */
export async function releaseGroup(env: Env, repo: RepoRow, group: string, now = Date.now()): Promise<void> {
  const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND status IN ('queued', 'claimed')")
    .bind(repo.id, group)
    .first<{ n: number }>();
  if ((active?.n ?? 0) > 0) return;
  const next = await env.DB.prepare("SELECT * FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND status = 'blocked' ORDER BY json_extract(spec, '$.top') IS NULL, json_extract(spec, '$.top'), created_at, id LIMIT 1")
    .bind(repo.id, group)
    .first<JobRow>();
  if (!next) return;
  await setStatus(env, next, "queued", null, now);
  const run = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(next.run_id).first<RunRow>();
  if (run) await reportJob(env, repo, run, next, now);
}

async function finishRunIfDone(env: Env, repo: RepoRow, run: RunRow, jobs: JobRow[], now: number): Promise<void> {
  const fresh = await runJobs(env, run.id);
  void jobs;
  const all = fresh.length > 0 && fresh.every((j) => isTerminal(j.status));
  if (all) {
    const conclusion = fresh.some((j) => j.status === "failed") ? "failure" : fresh.some((j) => j.status === "cancelled") ? "cancelled" : "success";
    await env.DB.batch([
      env.DB.prepare("UPDATE runs SET status = 'completed', conclusion = ?, updated_at = ? WHERE id = ? AND status != 'completed'").bind(conclusion, now, run.id),
      operationStatement(env, { owner_id: run.owner_id, repo_id: repo.id, run_id: run.id, kind: "run", stage: "completed", status: conclusion === "failure" ? "failed" : "ok", detail: { conclusion } }, now),
    ]);
    // 完了通知：公開・TestFlight のワークフローの成功（pull_request の検査は対象外。送るジョブが動かなかった見送りの実行は通知しない）
    if (conclusion === "success" && run.event !== "pull_request" && delivered(fresh)) {
      const kind = runKind(run, fresh);
      if (kind) await enqueueDone(env, { repo: repo.full_name, kind, key: run.id, title: `${run.workflow_name}（実行 #${run.number}）` }, now);
    }
    // 公開・TestFlight の送信の失敗はエラーとして知らせる（手動は人が待っている。main への push は定期の拾い直しが無いので、知らせないと気づけない）。
    // 定期の判定が起こした失敗は WORLD ruler. への失敗の報告だけ
    const failedKind = conclusion === "failure" && (run.event === "manual" || run.event === "push") ? runKind(run, fresh) : null;
    if (failedKind && apnsConfigured(env)) {
      await enqueueFailure(env, { repo: repo.full_name, kind: `${failedKind}_failed`, key: run.id, title: await failureSentence(env, run, fresh) }, now);
    }
    return;
  }
  const running = fresh.some((j) => j.status === "claimed");
  await env.DB.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ? AND status != 'completed'").bind(running ? "running" : "queued", now, run.id).run();
}

/** ジョブの状態を GitHub に表示する（待ち行列に積むだけ。失敗しても実行は止めない） */
export async function reportJob(env: Env, repo: RepoRow, run: RunRow, j: JobRow, now = Date.now()): Promise<void> {
  const status = j.status === "claimed" ? "in_progress" : isTerminal(j.status) ? "completed" : "queued";
  const conclusion =
    j.status === "succeeded" ? "success" : j.status === "failed" ? "failure" : j.status === "cancelled" ? "cancelled" : j.status === "skipped" ? "skipped" : undefined;
  await enqueueCheck(env, repo, j.id, {
    name: `${run.workflow_name} / ${j.name}`,
    head_sha: run.sha,
    external_id: j.id,
    status,
    ...(conclusion ? { conclusion, completed_at: new Date(now).toISOString() } : {}),
    output: { title: j.reason ?? (conclusion ?? status), summary: `実行 #${run.number}（${run.event}）・試行 ${j.attempt}` },
  });
}

/** ジョブが終わった後の処理：依存先を進め、concurrency の次を動かす */
export async function afterJobFinished(env: Env, repo: RepoRow, jobId: string, now = Date.now()): Promise<void> {
  const j = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(jobId).first<JobRow>();
  if (!j) return;
  const run = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(j.run_id).first<RunRow>();
  if (run) await reportJob(env, repo, run, j, now);
  await advanceRun(env, repo, j.run_id, now);
  if (j.concurrency_group) {
    await releaseGroup(env, repo, j.concurrency_group, now);
  }
}

/** 同じ concurrency の組に順番待ちのジョブがある（jobs の行に対する条件）。受け取りの待ちの上限は、後ろを塞いでいるジョブだけを取り消す */
export const HAS_WAITER = `concurrency_group IS NOT NULL AND EXISTS (SELECT 1 FROM jobs b WHERE b.repo_id = jobs.repo_id AND b.concurrency_group = jobs.concurrency_group AND b.status = 'blocked')`;

/**
 * 受け取りの待ちの上限を過ぎたジョブを取り消し、後続と concurrency の次のジョブを進める（Coordinator の直列の処理の中で呼ぶ）。
 * 取り消しと後続の処理を同じ直列の処理で行うので、呼び出しが届かなければ何も変わらず、次の定期処理でやり直す。
 */
export async function expireQueuedJob(env: Env, repo: RepoRow, jobId: string, reason: string, now = Date.now()): Promise<boolean> {
  // 取り消しの間に受け取られた物と、後ろの順番待ちが無くなった物は変えない
  const r = await env.DB.prepare(`UPDATE jobs SET status = 'cancelled', reason = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'queued' AND ${HAS_WAITER}`)
    .bind(reason, now, now, jobId)
    .run();
  if ((r.meta.changes ?? 0) !== 1) return false;
  await afterJobFinished(env, repo, jobId);
  return true;
}

/** 実行の取り消し（手動） */
export async function cancelRun(env: Env, repo: RepoRow, runId: string, now = Date.now(), reason = "手動で取り消しました"): Promise<void> {
  const jobs = await runJobs(env, runId);
  const run = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first<RunRow>();
  if (!run) return;
  for (const j of jobs) {
    if (j.status === "claimed") await env.DB.prepare("UPDATE jobs SET cancel_requested = 1, spec = json_remove(spec, '$.preempting'), updated_at = ? WHERE id = ?").bind(now, j.id).run();
    else if (!isTerminal(j.status)) {
      await setStatus(env, j, "cancelled", reason, now);
      await reportJob(env, repo, run, j, now);
      if (j.concurrency_group) await releaseGroup(env, repo, j.concurrency_group, now);
    }
  }
  await advanceRun(env, repo, runId, now);
}

/** 失敗・取り消しのジョブを再実行する（成功したものはそのまま） */
export async function rerunFailed(env: Env, repo: RepoRow, runId: string, now = Date.now()): Promise<number> {
  const jobs = await runJobs(env, runId);
  const keys = new Set(jobs.filter((j) => j.status === "failed" || j.status === "cancelled").map((j) => j.job_key));
  // 失敗の影響で飛ばされた後続も戻す
  let grew = true;
  while (grew) {
    grew = false;
    for (const j of jobs) {
      if (keys.has(j.job_key) || j.status !== "skipped") continue;
      if ((JSON.parse(j.needs) as string[]).some((n) => keys.has(n))) {
        keys.add(j.job_key);
        grew = true;
      }
    }
  }
  const targets = jobs.filter((j) => keys.has(j.job_key));
  for (const j of targets) {
    await env.DB.prepare(
      "UPDATE jobs SET status = 'waiting', reason = NULL, runner_id = NULL, job_token_hash = NULL, cancel_requested = 0, claimed_at = NULL, heartbeat_at = NULL, finished_at = NULL, spec = json_remove(spec, '$.top', '$.preempting'), updated_at = ? WHERE id = ?",
    )
      .bind(now, j.id)
      .run();
  }
  if (targets.length) {
    await env.DB.prepare("UPDATE runs SET status = 'queued', conclusion = NULL, updated_at = ? WHERE id = ?").bind(now, runId).run();
    await advanceRun(env, repo, runId, now);
  }
  return targets.length;
}
