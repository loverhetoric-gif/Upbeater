/**
 * 失敗の理由の読み出しと置き場（docs/DESIGN.md「C. 失敗の理由」）。
 * 分析の結果はログと同じ場所（BLOBS の logs/<owner>/<job>/<attempt>/failure.v<規則のバージョン>）に置く。SQLite には書かない。
 * 画面・通知・MCP・WORLD ruler. への知らせは、すべてここで作った文を使う
 */
import type { Env, JobRow, JobSpec, RunRow, SendKind } from "./env";
import { explainDefinition, explainFailure, FAILURE_VERSION, publishProgress, publishSteps, type Failure, type PublishProgress } from "./failure";
import { sendKind } from "./notify";
import { leafJobs } from "./outcome";
import { assembleLogs, logPrefix, parseSteps } from "./routes/runner";
import { lastDelivered } from "./send";

/** 時刻の表示の既定（日本時間）。画面は端末の時刻帯を渡す */
export const DEFAULT_TZ_MINUTES = 540;

const parts = (at: number, tz: number) => new Date(at + tz * 60_000);
/** 今日は「18:25」、昨日以前は「12月20日 18:25」 */
export function clock(at: number, now: number, tz = DEFAULT_TZ_MINUTES): string {
  const d = parts(at, tz);
  const n = parts(now, tz);
  const hm = `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return d.toISOString().slice(0, 10) === n.toISOString().slice(0, 10) ? hm : `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${hm}`;
}

/** 失敗したジョブの理由。ログが届き終わっていれば結果を置き、次からはそれを読む */
export async function explainJob(env: Env, job: JobRow, kind: SendKind | null): Promise<Failure> {
  const key = `${logPrefix(job.owner_id, job.id, job.attempt)}failure.v${FAILURE_VERSION}`;
  try {
    const hit = await env.BLOBS.get(key);
    if (hit) return JSON.parse(await hit.text()) as Failure;
  } catch {
    // 壊れた控えは作り直す
  }
  let log = "";
  let unreadable = false;
  try {
    if (job.attempt > 0) log = await assembleLogs(env, job);
  } catch {
    unreadable = true;
  }
  const f = explainFailure({ kind, reason: job.reason, steps: parseSteps(job.steps_json ?? null), log, unreadable });
  // ログの終わりの行まで欠けずに届いた物だけを置く（途中のログから作った理由を残さない）。
  // 終わりの行が無いまま 1 時間たった物は、もう届かないとみなして置く（一覧のたびに読み直さない）
  const settled = !unreadable && job.finished_at !== null && Date.now() - job.finished_at > 60 * 60_000;
  if (settled || (/^■ 結果：/m.test(log.slice(-4000)) && !log.includes("[ログの欠落："))) {
    await env.BLOBS.put(key, JSON.stringify(f), { httpMetadata: { contentType: "application/json" } }).catch(() => undefined);
  }
  return f;
}

export interface RunFailure extends Failure {
  job_id: string | null;
  job: string | null;
  /** 今どうなっているか */
  impact: string;
  /** 同じ実行で失敗したほかのジョブ */
  others: { job_id: string; job: string; what: string; detail: string | null }[];
}

type RunLike = Pick<RunRow, "repo_id" | "number" | "workflow_file" | "workflow_name" | "conclusion" | "problems" | "created_at">;

export function runKind(run: Pick<RunRow, "workflow_file" | "workflow_name">, jobs: Pick<JobRow, "spec">[]): SendKind | null {
  for (const j of jobs) {
    const s = JSON.parse(j.spec) as JobSpec;
    if (s.kind !== undefined) return s.kind;
  }
  return sendKind(run.workflow_file, run.workflow_name);
}

type ProgressJob = Pick<JobRow, "job_key" | "needs" | "status" | "claimed_at" | "spec" | "steps_json">;

/**
 * 実行の全ジョブを合わせて、公開がどこまで進んだか。partial は、終わった公開と終わっていない公開がある。
 * 公開の手順が見つからない実行は、最後のジョブが 1 つも始まっていなければ before
 */
export function runProgress(jobs: ProgressJob[]): PublishProgress | "partial" {
  const states = jobs.flatMap((j): PublishProgress[] => {
    const defs = (JSON.parse(j.spec) as JobSpec).steps;
    if (publishSteps(defs).length === 0) return [];
    if (j.status === "succeeded") return ["after"];
    return [j.claimed_at === null ? "before" : publishProgress(defs, parseSteps(j.steps_json ?? null))];
  });
  if (states.length === 0) return leafJobs(jobs).every((j) => j.claimed_at === null) ? "before" : "unknown";
  if (states.every((s) => s === states[0])) return states[0]!;
  if (states.includes("started")) return "started";
  return states.includes("after") ? "partial" : "unknown";
}

/** 送る前に必ず通る工程の失敗（組み立てと送信が 1 つの手順でも、ここで止まれば送られていない） */
const BEFORE_UPLOAD = new Set(["test", "compile", "signing", "definition"]);

function impactOf(run: RunLike, kind: SendKind | null, f: Failure, jobs: JobRow[], live: number | null, now: number, tz: number): string {
  const name = run.workflow_name || run.workflow_file;
  if (!kind) return /migrat|構造の変更/i.test(`${run.workflow_file} ${name}`) && f.rule !== "definition" ? "データベースの構造の変更が、途中まで反映された可能性があります" : `この回の「${name}」は終わっていません`;
  const p = jobs.length === 0 ? "before" : runProgress(jobs);
  if (kind === "testflight") {
    const old = live ? `TestFlight にあるのは ${clock(live, now, tz)} に送った物です` : "";
    if (p === "before" || (p !== "after" && BEFORE_UPLOAD.has(f.rule))) return `TestFlight へ送られていません${old ? `。${old}` : ""}`;
    return p === "after" ? "送信の手順は終わりましたが、その後の手順で止まりました" : "TestFlight に届いたかどうかは確かめられていません";
  }
  if (p === "before") return `公開されていません${live ? `。${clock(live, now, tz)} に公開した物が動いたままです` : ""}`;
  if (p === "partial") return "一部は公開済みです。残りは公開されていません";
  return p === "after" ? "公開の手順は終わりましたが、その後の手順で止まりました。途中まで反映された可能性があります" : "途中まで反映された可能性があります";
}

/** 失敗した実行の理由。何で失敗したか（what・detail）・今どうなっているか（impact）・次にすること（next）・該当のログ（log） */
export async function explainRun(env: Env, run: RunLike, jobs: JobRow[], opts: { now?: number; tz?: number; live?: number | null } = {}): Promise<RunFailure | null> {
  const now = opts.now ?? Date.now();
  const tz = opts.tz ?? DEFAULT_TZ_MINUTES;
  const kind = runKind(run, jobs);
  // 今動いている物：この実行より前に送れた最後の物
  const live = opts.live !== undefined ? opts.live : kind ? ((await lastDelivered(env, run.repo_id, run.workflow_file, run.number))?.updated_at ?? null) : null;
  if (run.conclusion === "definition_error") {
    let problems: { file?: string; line?: number; message?: string }[] = [];
    try {
      problems = JSON.parse(run.problems ?? "[]") as typeof problems;
    } catch {
      problems = [];
    }
    const f = explainDefinition(problems);
    return { ...f, job_id: null, job: null, impact: impactOf(run, kind, f, [], live, now, tz), others: [] };
  }
  const failed = jobs.filter((j) => j.status === "failed").sort((a, b) => (a.finished_at ?? a.updated_at) - (b.finished_at ?? b.updated_at));
  if (failed.length === 0) return null;
  const all: Failure[] = [];
  for (const j of failed) all.push(await explainJob(env, j, kind));
  const [first, ...rest] = all as [Failure, ...Failure[]];
  return {
    ...first,
    sig: all.map((f) => f.sig).sort().join(" & "),
    job_id: failed[0]!.id,
    job: failed[0]!.name,
    impact: impactOf(run, kind, first, jobs, live, now, tz),
    others: rest.map((f, i) => ({ job_id: failed[i + 1]!.id, job: failed[i + 1]!.name, what: f.what, detail: f.detail })),
  };
}

/** ログの行を文の中に引用する規則と、引用を外した文 */
const QUOTING: Record<string, string> = { sql: "データベースへの命令（SQL）に誤りがあります", declared: "手順が誤りを知らせて止まりました" };

/**
 * 通知・一覧に出す 1 文。理由を作れない時も、実行を止めない。
 * quote: false は、ログの行の引用を外す（LOVE connect HUB の封筒にはログの本文を入れない。規格の event.upbeater.run.failed）
 */
export async function failureSentence(env: Env, run: RunLike, jobs: JobRow[], opts: { quote?: boolean } = {}): Promise<string> {
  try {
    const f = await explainRun(env, run, jobs, { live: null });
    if (f && opts.quote === false) return QUOTING[f.rule] ?? f.what;
    if (f) return f.rule === "test" ? f.what : [f.what, f.rule === "unknown" ? f.detail : null].filter(Boolean).join("。");
  } catch {
    console.error("失敗の理由を作れませんでした");
  }
  return "原因を自動で特定できませんでした";
}
