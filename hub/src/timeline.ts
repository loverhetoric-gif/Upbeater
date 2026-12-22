/**
 * 時系列（docs/DESIGN.md「E. 画面：案件カード」の、送るアプリの一覧・待ちの順番・その他の実行と、経過の画面で使う）。これから・いま・終わった事・止まっている物を、文まで作って返す。
 * 時刻の数値（ms）も一緒に返し、時刻の列はアプリが端末の時刻帯で書く。
 */
import type { Env, JobRow, JobSpec, RunRow, SendKind } from "./env";
import { clock, DEFAULT_TZ_MINUTES, explainRun, runKind, runProgress, type RunFailure } from "./failure-store";
import { appName, loadAppNames, type AppNames } from "./icons";
import { sendKind } from "./notify";
import { delivered, deliveredSql, leafJobs } from "./outcome";
import { PREEMPT_REASON } from "./preempt";
import { REPLACED_REASON, SUPERSEDED_REASON } from "./runs";
import { parseSteps, type StepState } from "./routes/runner";
import { lastDelivered, runnerOnline, sendTargets, type SendTarget } from "./send";
import type { Workflow } from "./workflow";

// ───────── 返す形 ─────────

export interface TimelineFailure {
  what: string;
  detail: string | null;
  impact: string;
  /** 前との関係（同じ失敗の回数と時刻・別の原因か）。無ければ null */
  relation: string | null;
  next: string;
  retry: boolean | null;
  fix_prs: { number: number; title: string; draft: boolean }[];
  log: string[];
  job_id: string | null;
  others: { job_id: string; job: string; what: string; detail: string | null }[];
}

export interface TimelineItem {
  run_id: string;
  run: number;
  repo: string;
  app: string;
  workflow: string;
  kind: SendKind | null;
  state: "waiting" | "running" | "done" | "failed" | "cancelled";
  /** 並べる時刻：待ちは作った時刻、実行中は開始、終わった物は終わった時刻 */
  at: number;
  started_at: number | null;
  /** 何が・どうなったか */
  text: string;
  /** 何の変更か（PR の題名。接頭辞を除く） */
  change: string | null;
  /** 待ち：何の後に始まるか。実行中：何をしているか */
  note: string | null;
  top: boolean;
  failure?: TimelineFailure;
  /** 後で送れている失敗。畳んで出す */
  resolved?: { at: number; text: string };
}

export interface Stopped {
  run_id: string;
  repo: string;
  app: string;
  since: number | null;
  text: string;
  sub: string;
}

export interface TargetState {
  files: Pick<SendTarget, "file" | "name" | "default" | "blocked">[];
  last_at: number | null;
  /** まだ送っていない変更の件数と題名（新しい順に 5 件まで） */
  unsent: number;
  changes: string[];
  /** 変更の題名が分からない時・前回と同じ時の文 */
  note: string | null;
}

export interface TimelineApp {
  repo: string;
  app: string;
  deploy: TargetState | null;
  testflight: TargetState | null;
}

export interface Timeline {
  now: number;
  online: boolean;
  apps: TimelineApp[];
  stopped: Stopped[];
  upcoming: TimelineItem[];
  running: TimelineItem[];
  done: TimelineItem[];
  /** 続きを読む時に before に渡す値。もう無ければ null */
  next_before: number | null;
}

// ───────── 言葉 ─────────

/** PR の題名から feat・fix などの接頭辞と、末尾の番号を除く */
export function cleanTitle(t: string): string {
  return t
    .replace(/^\s*(?:feat|fix|docs?|chore|refactor|tests?|perf|build|ci|style|revert)(?:\([^)]*\))?!?\s*[:：]\s*/i, "")
    .replace(/\s*\(#\d+\)\s*$/, "")
    .trim();
}

type State = TimelineItem["state"];

/** 1 行の文。suffix は、公開の定義が複数あるアプリで、どの公開かを添える */
export function sentence(app: string, kind: SendKind | null, state: State, name: string, suffix = "", definition = false): string {
  if (definition) return `${app} の「${name}」を始められなかった`;
  if (kind === "deploy") {
    const t: Record<State, string> = { waiting: "を公開する", running: "を公開している", done: "を公開した", failed: "を公開できなかった", cancelled: "の公開を取り消した" };
    return `${app} ${t[state]}${suffix}`;
  }
  if (kind === "testflight") {
    const t: Record<State, string> = { waiting: "を TestFlight へ送る", running: "を TestFlight へ送っている", done: "を TestFlight へ送った", failed: "を TestFlight へ送れなかった", cancelled: "の TestFlight への送信を取り消した" };
    return `${app} ${t[state]}`;
  }
  const t: Record<State, string> = { waiting: "を始める", running: "を実行している", done: "が終わった", failed: "が失敗した", cancelled: "を取り消した" };
  return `${app} の「${name}」${t[state]}`;
}

const verbOf = (kind: SendKind | null, name: string) => (kind === "deploy" ? "公開" : kind === "testflight" ? "TestFlight への送信" : `「${name}」`);

// ───────── 読み出し ─────────

interface Repo {
  id: string;
  full_name: string;
  default_branch: string;
  paused: number;
}
interface CaseRow {
  repo_id: string;
  branch: string | null;
  pr_number: number | null;
  title: string | null;
  state: string;
  draft: number;
  merge_sha: string | null;
  merged_at: number | null;
  created_at: number;
}
type Run = RunRow;
type HistoryRow = Pick<RunRow, "id" | "number" | "sha" | "status" | "conclusion" | "created_at" | "updated_at"> & { ok: number };

/** 1 回の読み出しの中で使い回す物 */
class Context {
  private readonly jobs = new Map<string, JobRow[]>();
  private readonly failures = new Map<string, RunFailure | null>();
  private readonly histories = new Map<string, HistoryRow[]>();
  readonly cases = new Map<string, CaseRow[]>();
  readonly targets = new Map<string, SendTarget[]>();
  /** 定義がいまもある定義ファイル（repo_id:file）と、定期で動くか */
  readonly files = new Map<string, { name: string; schedule: boolean }>();

  constructor(
    readonly env: Env,
    readonly owner: string,
    readonly repos: Map<string, Repo>,
    readonly names: AppNames,
    readonly now: number,
    readonly tz: number,
  ) {}

  app(repoId: string): string {
    return appName(this.names, this.repos.get(repoId)?.full_name ?? "");
  }
  async jobsOf(runId: string): Promise<JobRow[]> {
    let j = this.jobs.get(runId);
    if (!j) {
      j = (await this.env.DB.prepare("SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at, id").bind(runId).all<JobRow>()).results;
      this.jobs.set(runId, j);
    }
    return j;
  }
  async failure(run: Run, live: number | null): Promise<RunFailure | null> {
    if (!this.failures.has(run.id)) this.failures.set(run.id, await explainRun(this.env, run, await this.jobsOf(run.id), { now: this.now, tz: this.tz, live }));
    return this.failures.get(run.id)!;
  }
  /** 同じ失敗かを見分ける値だけ（ジョブごとの分析は置き場から読むので、二度目は速い） */
  async signature(runId: string): Promise<string | null> {
    const run = await this.run(runId);
    return run ? ((await explainRun(this.env, run, await this.jobsOf(run.id), { now: this.now, tz: this.tz, live: null }))?.sig ?? null) : null;
  }
  /** 同じ定義の、終わった実行（新しい順。取り消し・見送りは除く）。ok は送れた・成功した物 */
  async history(repoId: string, file: string): Promise<HistoryRow[]> {
    const key = `${repoId}:${file}`;
    let h = this.histories.get(key);
    if (!h) {
      const isSend = this.kindOf(repoId, file) !== null;
      h = (
        await this.env.DB.prepare(
          `SELECT * FROM (SELECT r.id, r.number, r.sha, r.status, r.conclusion, r.created_at, r.updated_at, CASE WHEN r.conclusion = 'success' THEN 1 ELSE 0 END AS ok FROM runs r
             WHERE r.repo_id = ? AND r.workflow_file = ? AND r.status = 'completed' AND r.event != 'pull_request'
               AND (r.conclusion IN ('failure', 'definition_error') OR (r.conclusion = 'success' ${isSend ? `AND ${deliveredSql("r")}` : ""})))
           ORDER BY number DESC LIMIT 200`,
        )
          .bind(repoId, file)
          .all<HistoryRow>()
      ).results;
      this.histories.set(key, h);
    }
    return h;
  }
  kindOf(repoId: string, file: string): SendKind | null {
    const t = this.targets.get(repoId)?.find((x) => x.file === file);
    return t ? t.kind : this.files.has(`${repoId}:${file}`) ? null : sendKind(file, "");
  }
  caseOf(repoId: string, sha: string): CaseRow | undefined {
    return this.cases.get(repoId)?.find((c) => c.merge_sha === sha);
  }
  /** 公開の定義が複数ある時、どの公開かを添える */
  suffix(repoId: string, kind: SendKind | null, name: string): string {
    return kind === "deploy" && (this.targets.get(repoId)?.filter((t) => t.kind === "deploy").length ?? 0) > 1 ? `（${name}）` : "";
  }
  async run(id: string): Promise<Run | null> {
    return this.env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<Run>();
  }
}

async function load(env: Env, owner: string, repoId: string | undefined, now: number, tz: number): Promise<Context> {
  const repos = (await env.DB.prepare("SELECT id, full_name, default_branch, paused FROM repos WHERE owner_id = ?").bind(owner).all<Repo>()).results;
  const ctx = new Context(env, owner, new Map(repos.map((r) => [r.id, r])), await loadAppNames(env), now, tz);
  const wf = (await env.DB.prepare("SELECT repo_id, file, definition FROM workflows WHERE owner_id = ? AND definition IS NOT NULL").bind(owner).all<{ repo_id: string; file: string; definition: string }>()).results;
  const byRepo = new Map<string, Workflow[]>();
  for (const w of wf) {
    if (repoId && w.repo_id !== repoId) continue;
    try {
      const d = JSON.parse(w.definition) as Workflow;
      byRepo.set(w.repo_id, [...(byRepo.get(w.repo_id) ?? []), d]);
      ctx.files.set(`${w.repo_id}:${w.file}`, { name: d.name, schedule: (d.on.schedule?.length ?? 0) > 0 });
    } catch {
      // 読めない定義は無い物として扱う
    }
  }
  for (const [id, ws] of byRepo) ctx.targets.set(id, sendTargets(ws, ctx.repos.get(id)?.default_branch ?? "main"));
  const cases = (
    await env.DB.prepare(
      `SELECT repo_id, branch, pr_number, title, state, draft, merge_sha, merged_at, created_at FROM cases WHERE owner_id = ? ${repoId ? "AND repo_id = ?" : ""} AND (state = 'open' OR merged_at IS NOT NULL) ORDER BY updated_at DESC LIMIT 3000`,
    )
      .bind(owner, ...(repoId ? [repoId] : []))
      .all<CaseRow>()
  ).results;
  for (const c of cases) {
    const l = ctx.cases.get(c.repo_id);
    if (l) l.push(c);
    else ctx.cases.set(c.repo_id, [c]);
  }
  return ctx;
}

function changeOf(ctx: Context, run: Pick<Run, "repo_id" | "sha">): string | null {
  const c = ctx.caseOf(run.repo_id, run.sha);
  return c?.title ? cleanTitle(c.title) : run.sha ? `コミット ${run.sha.slice(0, 7)}` : null;
}

function base(ctx: Context, run: Run, jobs: JobRow[], state: State, at: number): TimelineItem {
  const kind = runKind(run, jobs);
  const app = ctx.app(run.repo_id);
  const name = run.workflow_name || run.workflow_file;
  return {
    run_id: run.id,
    run: run.number,
    repo: ctx.repos.get(run.repo_id)?.full_name ?? "",
    app,
    workflow: run.workflow_file,
    kind,
    state,
    at,
    started_at: jobs.reduce<number | null>((a, j) => (j.claimed_at && (a === null || j.claimed_at < a) ? j.claimed_at : a), null),
    text: sentence(app, kind, state, name, ctx.suffix(run.repo_id, kind, name), run.conclusion === "definition_error"),
    change: changeOf(ctx, run),
    note: null,
    top: jobs.some((j) => (JSON.parse(j.spec) as JobSpec).top !== undefined),
  };
}

// ───────── これから・いま ─────────

const PREP = /^(checkout|setup-[\w-]+|cache|リポジトリの取得|npm ci\b.*|npm install\b.*|flutter pub get|xcodegen .*|部品を入れる|.*pub get)$/;
const stepLabel = (s: Pick<StepState, "name" | "idx">) => (s.name && !PREP.test(s.name) ? s.name : "準備");

async function live(ctx: Context, repoId?: string): Promise<{ upcoming: TimelineItem[]; running: TimelineItem[]; online: boolean }> {
  const online = await runnerOnline(ctx.env, ctx.owner, ctx.now);
  // ほかのアプリの後に始まる物もあるので、絞り込みの時も全部読んでから分ける
  const runs = (await ctx.env.DB.prepare("SELECT * FROM runs WHERE owner_id = ? AND status != 'completed' AND created_at > ? ORDER BY created_at LIMIT 200").bind(ctx.owner, ctx.now - 7 * 86_400_000).all<Run>()).results;
  const running: { item: TimelineItem; jobs: JobRow[]; run: Run }[] = [];
  const waiting: { item: TimelineItem; jobs: JobRow[]; run: Run; top: number | null; since: number }[] = [];
  /** 画面に出さない物（検査・定期の見回りなど）も含めた、動いているジョブの呼び名 */
  const busy: { name: string; run: Run }[] = [];
  for (const run of runs) {
    const jobs = await ctx.jobsOf(run.id);
    const kind = runKind(run, jobs);
    const claimed = jobs.filter((j) => j.status === "claimed");
    const appLabel = `${ctx.app(run.repo_id)} の${verbOf(kind, run.workflow_name)}`;
    if (claimed.length) busy.push({ name: appLabel, run });
    const preempted = jobs.some((j) => j.status === "queued" && j.reason === PREEMPT_REASON);
    if (!kind && !preempted) continue;
    // 定期の送り判定だけの実行は出さない（送るジョブが待ち・実行中になったら出す）
    const leaves = leafJobs(jobs);
    if (kind && run.event === "schedule" && !leaves.some((j) => j.status === "queued" || j.status === "blocked" || j.status === "claimed")) continue;
    if (claimed.length) {
      const item = base(ctx, run, jobs, "running", Math.min(...claimed.map((j) => j.claimed_at ?? run.created_at)));
      const steps = parseSteps(claimed[0]!.steps_json ?? null) ?? [];
      const cur = steps.findLast((s) => s.status === "running") ?? steps.at(-1);
      item.note = cur ? `${stepLabel(cur)}${stepLabel(cur) === "準備" ? "をしている" : "を実行中"}${cur.started_at ? `（${clock(cur.started_at, ctx.now, ctx.tz)} から）` : ""}` : "準備をしている";
      running.push({ item, jobs, run });
    } else {
      const tops = jobs.flatMap((j) => (JSON.parse(j.spec) as JobSpec).top ?? []);
      const item = base(ctx, run, jobs, "waiting", run.created_at);
      if (preempted) item.note = PREEMPT_REASON;
      waiting.push({ item, jobs, run, top: tops.length ? Math.min(...tops) : null, since: run.created_at });
    }
  }
  waiting.sort((a, b) => (a.top ?? Infinity) - (b.top ?? Infinity) || a.since - b.since);
  let before: string | null = null;
  for (const w of waiting) {
    const note = w.item.note;
    if (!note) {
      const kind = w.item.kind;
      const same = running.find((r) => r.run.repo_id === w.run.repo_id && r.run.workflow_file === w.run.workflow_file);
      const mine = `${ctx.app(w.run.repo_id)} の${verbOf(kind, w.run.workflow_name)}`;
      if (!online) w.item.note = w.top !== null ? "Mac がオフラインです。つながり次第、先頭で送ります" : "Mac がオフラインです。つながり次第、順番に始めます";
      else if (same) w.item.note = `いま動いている同じ${verbOf(kind, w.run.workflow_name)}の後に始まります`;
      else if (before) w.item.note = `${before}の後に始まります`;
      else if (busy.length) w.item.note = `いま動いている ${busy.map((b) => b.name).slice(0, 2).join("・")}の後に始まります`;
      else w.item.note = "まもなく始まります";
      before = mine;
    }
  }
  const mineOnly = (i: { run: Run }) => !repoId || i.run.repo_id === repoId;
  return { upcoming: waiting.filter(mineOnly).map((w) => w.item), running: running.filter(mineOnly).sort((a, b) => b.item.at - a.item.at).map((r) => r.item), online };
}

// ───────── 失敗 ─────────

/** 続いた失敗（間に成功を挟まない）と、解消した成功 */
export function streakOf(history: HistoryRow[], number: number): { streak: HistoryRow[]; resolved: HistoryRow | null; live: HistoryRow | null } {
  const i = history.findIndex((h) => h.number === number);
  if (i < 0) return { streak: [], resolved: null, live: null };
  let newer = i;
  while (newer > 0 && !history[newer - 1]!.ok) newer--;
  let older = i;
  while (older < history.length - 1 && !history[older + 1]!.ok) older++;
  return { streak: history.slice(newer, older + 1), resolved: newer > 0 ? history[newer - 1]! : null, live: history[older + 1] ?? null };
}

/** 直す PR：失敗した試験のファイルの名前が枝の名前に入っている、最初の失敗の後に開いた PR */
export function fixPulls(cases: Pick<CaseRow, "branch" | "pr_number" | "title" | "state" | "draft" | "created_at">[], files: string[], since: number): TimelineFailure["fix_prs"] {
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const stems = [...new Set(files.map((f) => squash(f.split("/").pop()!.replace(/([._-](test|spec))?\.\w+$/i, ""))))].filter((s) => s.length >= 5);
  if (stems.length === 0) return [];
  return cases
    .filter((c) => c.state === "open" && c.pr_number !== null && c.created_at >= since && stems.some((s) => squash(c.branch ?? "").includes(s)))
    .sort((a, b) => b.pr_number! - a.pr_number!)
    .slice(0, 3)
    .map((c) => ({ number: c.pr_number!, title: cleanTitle(c.title ?? c.branch ?? ""), draft: c.draft === 1 }));
}

/** 続いた失敗のうち、同じ原因の物（新しい順）。調べるのは近い方から 6 件まで */
async function sameFailures(ctx: Context, run: Pick<Run, "id">, f: RunFailure, streak: HistoryRow[]): Promise<{ same: HistoryRow[]; otherBefore: HistoryRow | null }> {
  const at = streak.findIndex((s) => s.id === run.id);
  const near = streak.slice(Math.max(0, at - 3), at + 4);
  const same: HistoryRow[] = [];
  let otherBefore: HistoryRow | null = null;
  for (const s of near) {
    if (s.id === run.id) {
      same.push(s);
      continue;
    }
    if ((await ctx.signature(s.id)) === f.sig) same.push(s);
    else if (!otherBefore && streak.indexOf(s) > at) otherBefore = s;
  }
  return { same, otherBefore };
}

async function failedItem(ctx: Context, run: Run): Promise<TimelineItem | null> {
  const jobs = await ctx.jobsOf(run.id);
  const item = base(ctx, run, jobs, "failed", run.updated_at);
  const { streak, resolved, live: prev } = streakOf(await ctx.history(run.repo_id, run.workflow_file), run.number);
  const f = await ctx.failure(run, item.kind ? (prev?.updated_at ?? null) : null);
  if (!f) return null;
  const { same, otherBefore } = await sameFailures(ctx, run, f, streak);
  const others = same.filter((s) => s.id !== run.id);
  const times = others.map((s) => clock(s.updated_at, ctx.now, ctx.tz)).reverse();
  const relation = others.length ? `${times.join("・")} にも同じ失敗（${same.length} 回続けて）` : otherBefore ? `前の ${clock(otherBefore.updated_at, ctx.now, ctx.tz)} の失敗とは、別の原因です` : null;
  const first = streak.at(-1)?.created_at ?? run.created_at;
  const prs = resolved ? [] : fixPulls(ctx.cases.get(run.repo_id) ?? [], f.tests.flatMap((t) => (t.file ? [t.file] : [])), first);
  const next = prs.length ? `直す PR が開いています：${prs.map((p) => `#${p.number}「${p.title}」${p.draft ? "（下書き）" : ""}`).join("、")}` : f.next;
  item.failure = { what: f.what, detail: f.detail, impact: f.impact, relation, next, retry: f.retry, fix_prs: prs, log: f.log, job_id: f.job_id, others: f.others };
  // 後で送れている失敗は、「今も出ていない」と読める書き方をしない
  if (resolved) item.failure.impact = f.impact.replace(/^公開されていません.*/, "この回は公開されませんでした").replace(/^TestFlight へ送られていません.*/, "この回は TestFlight へ送られませんでした");
  if (resolved) item.resolved = { at: resolved.updated_at, text: `${clock(resolved.updated_at, ctx.now, ctx.tz)} の${item.kind === "deploy" ? "公開" : item.kind === "testflight" ? "送信" : "成功"}で解消` };
  return item;
}

// ───────── 終わった事 ─────────

const HIDDEN_CANCEL = new Set([SUPERSEDED_REASON, REPLACED_REASON]);

/** 新しい実行に置き換わった取り消しか（実行中に置き換わった物は、終わるまでに同じ定義の新しい実行ができている） */
async function wasReplaced(ctx: Context, run: Run, jobs: JobRow[]): Promise<boolean> {
  if (jobs.some((j) => j.status === "cancelled" && HIDDEN_CANCEL.has(j.reason ?? ""))) return true;
  return !!(await ctx.env.DB.prepare("SELECT 1 AS x FROM runs WHERE repo_id = ? AND workflow_file = ? AND number > ? AND created_at <= ? LIMIT 1").bind(run.repo_id, run.workflow_file, run.number, run.updated_at).first());
}

async function finished(ctx: Context, repoId: string | undefined, before: number | undefined, limit: number): Promise<{ items: TimelineItem[]; next: number | null }> {
  const out: TimelineItem[] = [];
  let cursor = before ?? ctx.now + 1;
  // 見送りの実行が多いので、SQL で除いてから読む。1 回に読むのは 4 回分まで
  for (let page = 0; page < 4 && out.length < limit; page++) {
    const rows = (
      await ctx.env.DB.prepare(
        `SELECT r.* FROM runs r WHERE r.owner_id = ? ${repoId ? "AND r.repo_id = ?" : ""} AND r.status = 'completed' AND r.updated_at < ? AND r.event != 'pull_request'
           AND (r.conclusion IN ('failure', 'definition_error', 'cancelled') OR (r.conclusion = 'success' AND ${deliveredSql("r")}))
         ORDER BY r.updated_at DESC LIMIT ${limit * 3}`,
      )
        .bind(ctx.owner, ...(repoId ? [repoId] : []), cursor)
        .all<Run>()
    ).results;
    for (const run of rows) {
      if (out.length >= limit) return { items: out, next: cursor };
      cursor = run.updated_at;
      if (run.conclusion === "failure" || run.conclusion === "definition_error") {
        const i = await failedItem(ctx, run);
        if (i) out.push(i);
        continue;
      }
      const jobs = await ctx.jobsOf(run.id);
      // 検査・定期の見回りなど、送らない実行の成功と取り消しは出さない
      if (!runKind(run, jobs)) continue;
      if (run.conclusion === "success") out.push(base(ctx, run, jobs, "done", run.updated_at));
      else if (!(await wasReplaced(ctx, run, jobs))) out.push(base(ctx, run, jobs, "cancelled", run.updated_at));
    }
    if (rows.length < limit * 3) return { items: out, next: null };
  }
  return { items: out, next: cursor };
}

// ───────── 止まっている物 ─────────

/** 最後の実行が失敗のままの、送る定義と定期の定義 */
async function stoppedList(ctx: Context, runningNow: TimelineItem[]): Promise<Stopped[]> {
  const out: Stopped[] = [];
  for (const [key, def] of ctx.files) {
    const at = key.indexOf(":");
    const [repoId, file] = [key.slice(0, at), key.slice(at + 1)];
    if (ctx.repos.get(repoId)?.paused) continue;
    const kind = ctx.kindOf(repoId, file);
    if (!kind && !def.schedule) continue;
    const history = await ctx.history(repoId, file);
    if (history.length === 0 || history[0]!.ok) continue;
    const { streak, live: last } = streakOf(history, history[0]!.number);
    const run = await ctx.run(history[0]!.id);
    const f = run ? await ctx.failure(run, last?.updated_at ?? null) : null;
    if (!run || !f) continue;
    const { same } = await sameFailures(ctx, run, f, streak);
    const app = ctx.app(repoId);
    const what = kind === "deploy" ? `の公開${ctx.suffix(repoId, kind, def.name)}` : kind === "testflight" ? "の TestFlight への送信" : `の「${def.name}」`;
    const text = last ? `${app} ${what}が ${clock(last.updated_at, ctx.now, ctx.tz)} から止まっています` : `${app} ${what}は、成功した記録がありません`;
    const subs: string[] = [];
    if (same.length > 1) subs.push(f.rule === "test" ? `同じ試験が ${same.length} 回続けて不合格` : `同じ失敗が ${same.length} 回続いています`);
    else subs.push(streak.length > 1 ? `${streak.length} 回続けて失敗。最後は、${f.what}` : f.what);
    // 出ていない変更：止まった後の実行が送ろうとした、別々のコミットの数
    const shas = new Set(streak.map((s) => s.sha));
    if (kind) subs.push(`変更 ${shas.size} 件がまだ出ていません`);
    if (runningNow.some((r) => r.repo === ctx.repos.get(repoId)?.full_name && r.workflow === file)) subs.push("いま、新しい送信が動いています");
    out.push({ run_id: run.id, repo: ctx.repos.get(repoId)!.full_name, app, since: last?.updated_at ?? null, text, sub: subs.join("。") });
  }
  return out.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
}

// ───────── 送る操作の材料 ─────────

async function targetState(ctx: Context, repoId: string, kind: SendKind, headSha: string | null): Promise<TargetState | null> {
  const files = (ctx.targets.get(repoId) ?? []).filter((t) => t.kind === kind);
  if (files.length === 0) return null;
  const main = files.filter((t) => t.default);
  // 既定で選ぶ定義のうち、最も前に送った物を起点に数える
  let last: { sha: string; created_at: number; updated_at: number } | null = null;
  let never = false;
  for (const t of main.length ? main : files) {
    const d = await lastDelivered(ctx.env, repoId, t.file);
    if (!d) never = true;
    else if (!last || d.updated_at < last.updated_at) last = d;
  }
  const merged = (ctx.cases.get(repoId) ?? []).filter((c) => c.state === "merged" && c.merged_at !== null);
  const since = last ? (ctx.caseOf(repoId, last.sha)?.merged_at ?? last.created_at) : 0;
  const unsent = never && !last ? [] : merged.filter((c) => c.merged_at! > since).sort((a, b) => b.merged_at! - a.merged_at!);
  const note = !last ? "送った記録がありません" : unsent.length ? null : headSha && headSha !== last.sha ? `最新のコミットは ${headSha.slice(0, 7)}（変更の題名は分かりません）` : "前回と同じ内容です";
  return {
    files: files.map(({ file, name, default: d, blocked }) => ({ file, name, default: d, ...(blocked ? { blocked } : {}) })),
    last_at: last?.updated_at ?? null,
    unsent: unsent.length,
    changes: unsent.slice(0, 5).map((c) => cleanTitle(c.title ?? c.branch ?? "")),
    note,
  };
}

async function appsOf(ctx: Context): Promise<TimelineApp[]> {
  const heads = new Map((await ctx.env.DB.prepare("SELECT id, last_seen_sha FROM repos WHERE owner_id = ?").bind(ctx.owner).all<{ id: string; last_seen_sha: string | null }>()).results.map((r) => [r.id, r.last_seen_sha]));
  const out: TimelineApp[] = [];
  for (const [id, targets] of ctx.targets) {
    const repo = ctx.repos.get(id);
    if (!repo || repo.paused || targets.length === 0) continue;
    const [deploy, testflight] = [await targetState(ctx, id, "deploy", heads.get(id) ?? null), await targetState(ctx, id, "testflight", heads.get(id) ?? null)];
    out.push({ repo: repo.full_name, app: ctx.app(id), deploy, testflight });
  }
  // 最近動いたアプリを先に
  const recent = (a: TimelineApp) => Math.max(a.deploy?.last_at ?? 0, a.testflight?.last_at ?? 0);
  return out.sort((a, b) => recent(b) - recent(a) || a.app.localeCompare(b.app));
}

export async function listTimeline(env: Env, owner: string, opts: { repoId?: string; before?: number; limit?: number; tz?: number; now?: number } = {}): Promise<Timeline> {
  const now = opts.now ?? Date.now();
  // アプリの一覧は絞り込みの時も全部返す（上の並びを保つ）
  const ctx = await load(env, owner, undefined, now, opts.tz ?? DEFAULT_TZ_MINUTES);
  const done = await finished(ctx, opts.repoId, opts.before, Math.min(Math.max(opts.limit ?? 30, 1), 100));
  // 続きを読む時は、終わった事だけを返す
  if (opts.before) return { now, online: true, apps: [], stopped: [], upcoming: [], running: [], done: done.items, next_before: done.next };
  const l = await live(ctx, opts.repoId);
  const name = opts.repoId ? ctx.repos.get(opts.repoId)?.full_name : undefined;
  const stopped = (await stoppedList(ctx, l.running)).filter((s) => !name || s.repo === name);
  return { now, online: l.online, apps: await appsOf(ctx), stopped, upcoming: l.upcoming, running: l.running, done: done.items, next_before: done.next };
}

/** 1 つの実行の、今の時系列の行（題名・状態・操作を決める）。見送りと成功した検査などは null */
export async function timelineItem(env: Env, owner: string, run: RunRow, opts: { tz?: number; now?: number } = {}): Promise<TimelineItem | null> {
  const ctx = await load(env, owner, run.repo_id, opts.now ?? Date.now(), opts.tz ?? DEFAULT_TZ_MINUTES);
  if (run.status !== "completed") {
    const l = await live(ctx, run.repo_id);
    return [...l.upcoming, ...l.running].find((i) => i.run_id === run.id) ?? null;
  }
  if (run.conclusion === "failure" || run.conclusion === "definition_error") return failedItem(ctx, run);
  const jobs = await ctx.jobsOf(run.id);
  if (!runKind(run, jobs)) return null;
  if (run.conclusion === "success") return delivered(jobs) ? base(ctx, run, jobs, "done", run.updated_at) : null;
  return base(ctx, run, jobs, "cancelled", run.updated_at);
}

// ───────── 1 つの実行の経過 ─────────

export interface Progress {
  events: { at: number; text: string; failed?: boolean }[];
  /** 行わなかった手順（1 行） */
  skipped: string | null;
}

/** 時刻つきの経過：マージ → 準備 → 試験を開始 → 不合格 → 公開は行わずに終了 */
export async function progressOf(env: Env, run: RunRow, jobs: JobRow[]): Promise<Progress> {
  const events: Progress["events"] = [];
  const kind = runKind(run, jobs);
  const c = await env.DB.prepare("SELECT pr_number, title, merged_at FROM cases WHERE repo_id = ? AND merge_sha = ? LIMIT 1").bind(run.repo_id, run.sha).first<{ pr_number: number | null; title: string | null; merged_at: number | null }>();
  if (c?.merged_at) events.push({ at: c.merged_at, text: `マージ${c.pr_number ? `（PR #${c.pr_number}）` : ""}` });
  const top = jobs.map((j) => (JSON.parse(j.spec) as JobSpec).top).find((t) => t !== undefined);
  if (run.event === "manual") events.push({ at: run.created_at, text: `${verbOf(kind, run.workflow_name)}を受け付け${top === run.created_at ? "（最優先）" : ""}` });
  if (top !== undefined && top !== run.created_at) events.push({ at: top, text: "最優先にした" });
  const many = jobs.filter((j) => j.claimed_at).length > 1;
  const skipped: string[] = [];
  const stoppedBefore = kind !== null && runProgress(jobs) === "before";
  for (const j of jobs) {
    const tag = many ? `${j.name}：` : "";
    const steps = parseSteps(j.steps_json ?? null) ?? [];
    if (j.claimed_at) events.push({ at: j.claimed_at, text: `${tag}準備` });
    for (const s of steps) {
      const label = stepLabel(s);
      if (s.status === "skipped") {
        skipped.push(s.name ?? `手順 ${s.idx + 1}`);
        continue;
      }
      if (label !== "準備" && s.started_at) events.push({ at: s.started_at, text: `${tag}${label}を開始` });
      if (s.status === "failure" && s.finished_at) events.push({ at: s.finished_at, text: `${tag}${label === "準備" ? (s.name ?? "準備") : label}${/試験|テスト|test/i.test(label) ? "が不合格" : "に失敗"}`, failed: true });
    }
    if (j.status === "failed" && !steps.some((s) => s.status === "failure")) events.push({ at: j.finished_at ?? j.updated_at, text: `${tag}失敗`, failed: true });
  }
  if (run.status === "completed") {
    const verb = kind === "deploy" ? "公開" : kind === "testflight" ? "送信" : "実行";
    const end = run.conclusion === "success" ? `${verb}が終わった` : run.conclusion === "cancelled" ? "取り消し" : stoppedBefore ? `${verb}は行わずに終了` : "終了";
    events.push({ at: run.updated_at, text: end });
  }
  const main = skipped.find((s) => /公開|送る|deploy|publish/i.test(s)) ?? skipped[0];
  return { events: events.sort((a, b) => a.at - b.at), skipped: skipped.length === 0 ? null : skipped.length === 1 ? `「${main}」は行っていません` : `「${main}」など ${skipped.length} の手順は行っていません` };
}
