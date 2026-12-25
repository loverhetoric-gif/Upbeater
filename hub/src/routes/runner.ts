/**
 * Runner 用 API（Runner から Hub へ取りに来る方式。エンドポイントを外部に開けない）
 * - POST /v1/runners/register             登録コード → Runner トークン（Hub はハッシュのみ保存）
 * - POST /v1/runners/claim                ラベルに合うジョブを 1 件受け取る（同じジョブを二重に渡さない）
 * - POST /v1/runners/jobs/:id/heartbeat   心拍。取り消し・時間超過なら中断を指示する
 * - POST /v1/runners/jobs/:id/logs        ログの断片（通番つき。重複・順不同を許し、欠けている通番を返す）
 * - POST /v1/runners/jobs/:id/steps       手順ごとの状態（古い Runner だけ。新しい Runner は心拍と終了の報告に載せる）
 * - POST /v1/runners/jobs/:id/complete    終了の報告（手順の状態を含む）
 * ジョブごとの報告は、受け取った時に渡したジョブトークンが必要（再実行に移った古い実行の報告は受け付けない）。
 */
import { isInstallPrecheck, isIphoneInstallJob, isLocalMacInstallJob, isScriptMacInstallJob } from "../apptargets";
import { settleReleases } from "../distribute";
import { coordinatorCall } from "../coordinator";
import { normalizeCode, randomToken, sha256Hex } from "../crypto";
import type { Env, JobRow, JobSpec, RepoRow, RunRow } from "../env";
import { createGitHubTokenProvider, GitHubError, parseRepo } from "../github";
import type { Job, Step } from "../workflow";
import { bearer, HttpError, int, json, readJson, str } from "../http";
import { operationStatement } from "../operations";
import { isHeavyJob } from "../runs";
import { PREEMPT_REASON, preemptOnHeartbeat, requeuePreempted } from "../preempt";
import { Masker, resolveSecrets } from "../secrets";
import { hasTestedStep, skipTested, testedEvidence } from "../tested";

export const RUNNER_TOKEN_PREFIX = "upb_r_";
export const HEARTBEAT_INTERVAL_MS = 30_000;
/**
 * jobs.heartbeat_at を書き直す最短の間隔。手順の状態が変わらない心拍は、前回の記録からこの時間がたつまで書かない
 * （30 秒ごとの心拍の書き込みを 1 分ごとに減らす。D1 の書き込み行数を減らす）
 */
export const HEARTBEAT_WRITE_INTERVAL_MS = 45_000;
/**
 * 記録された心拍がこの時間より古ければ、Runner が落ちたとみなす。
 * 心拍の記録は最大で約 1 分古くなるため、心拍を 2 回続けて取りこぼしても落ちたとみなさない幅を持たせる
 */
export const HEARTBEAT_TIMEOUT_MS = 150_000;
export const MAX_ATTEMPTS = 3;
/** Runner が「オンライン」とみなされる、最後の生存確認からの時間（受け取り判定・一覧の表示で共通） */
export const RUNNER_ONLINE_MS = 2 * 60_000;
/** last_seen_at を書き直す最短の間隔。オンライン判定のしきい値の半分（D1 の書き込み行数を減らす。判定は変わらない） */
export const RUNNER_SEEN_INTERVAL_MS = RUNNER_ONLINE_MS / 2;

/** 生存確認の記録。前回から間隔がたった時・ラベルが変わった時だけ書く（5 秒ごとの受け取りで毎回書かない） */
export function touchRunner(env: Env, runnerId: string, now: number, labelsJson?: string): D1PreparedStatement {
  return env.DB.prepare(
    "UPDATE runners SET last_seen_at = ?1, labels = COALESCE(?2, labels) WHERE id = ?3 AND (last_seen_at IS NULL OR last_seen_at <= ?4 OR (?2 IS NOT NULL AND labels != ?2))",
  ).bind(now, labelsJson ?? null, runnerId, now - RUNNER_SEEN_INTERVAL_MS);
}
const MAX_CHUNK = 256 * 1024;

interface RunnerRow {
  id: string;
  owner_id: string;
  name: string;
  labels: string;
  /** 使い捨ての Runner が受け取れるジョブ（それ以外は受け取れない） */
  job_id: string | null;
}

export async function authRunner(req: Request, env: Env): Promise<RunnerRow> {
  const t = bearer(req);
  if (!t || !t.startsWith(RUNNER_TOKEN_PREFIX)) throw new HttpError(401, "unauthorized");
  const r = await env.DB.prepare("SELECT id, owner_id, name, labels, job_id FROM runners WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").bind(await sha256Hex(t), Date.now()).first<RunnerRow>();
  if (!r) throw new HttpError(401, "unauthorized");
  return r;
}

/** このジョブの現在の実行であることを確かめる（二重実行の防止） */
export async function authJob(req: Request, env: Env, runner: RunnerRow, id: string, allowFinished = false): Promise<JobRow> {
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND owner_id = ?").bind(id, runner.owner_id).first<JobRow>();
  if (!job) throw new HttpError(404, "job_not_found");
  const token = req.headers.get("x-upbeater-job-token") ?? "";
  if (job.runner_id !== runner.id || !job.job_token_hash || (await sha256Hex(token)) !== job.job_token_hash) {
    throw new HttpError(409, "stale_job", "このジョブは別の実行に移っています。実行を中止してください");
  }
  if (!allowFinished && job.status !== "claimed") throw new HttpError(409, "job_not_active", `このジョブは ${job.status} です`);
  return job;
}

export async function handleRegisterRunner(req: Request, env: Env): Promise<Response> {
  const b = await readJson(req);
  const code = normalizeCode(str(b.code, "code", { max: 64 }));
  const name = str(b.name, "name", { max: 100 });
  const labels = Array.isArray(b.labels) ? [...new Set(b.labels.filter((l): l is string => typeof l === "string" && /^[A-Za-z0-9._-]{1,50}$/.test(l)))] : [];
  if (labels.length === 0) throw new HttpError(400, "invalid_labels", "ラベル（例：linux・macos）を指定してください");
  const now = Date.now();
  const id = crypto.randomUUID();
  const token = randomToken(RUNNER_TOKEN_PREFIX);
  const codeHash = await sha256Hex("runner." + code);
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE runner_registration_codes SET used_at = ?, runner_id = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?").bind(now, id, codeHash, now),
    env.DB.prepare(
      `INSERT INTO runners (id, owner_id, name, labels, token_hash, created_at, last_seen_at)
       SELECT ?, owner_id, ?, ?, ?, ?, ? FROM runner_registration_codes WHERE code_hash = ? AND runner_id = ?`,
    ).bind(id, name, JSON.stringify(labels), await sha256Hex(token), now, now, codeHash, id),
  ]);
  if ((results[1]?.meta.changes ?? 0) !== 1) throw new HttpError(400, "invalid_code", "登録コードが無効か、期限切れか、使用済みです");
  return json({ runner_id: id, token, labels }, 201);
}

// 判定は読み取りだけで行う（D1 の書き込みは増やさない）。受け取り済みの行は jobs_claimed の部分索引だけで読み、終わったジョブの履歴は読まない
/** 受け取りの SQL の候補の選び方 */
const pick = (extra: string, order = "j.created_at, j.id") => `SELECT j.id FROM jobs j WHERE j.owner_id = ?1 AND j.status = 'queued' AND (?2 IS NULL OR j.id = ?2)
         AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?3)))
         AND (?4 = 1 OR json_extract(j.spec, '$.heavy') IS NOT 1)
         AND (json_extract(j.spec, '$.lane') IS NULL OR NOT EXISTS (
           SELECT 1 FROM busy b WHERE b.repo_id = j.repo_id AND b.run_id != j.run_id AND b.lane = json_extract(j.spec, '$.lane')))
         ${extra}
       ORDER BY ${order} LIMIT 1`;
export const CLAIM_SQL = `UPDATE jobs SET status = 'claimed', runner_id = ?5, job_token_hash = ?6, attempt = attempt + 1, claimed_at = ?7, heartbeat_at = ?7, cancel_requested = 0, steps_json = NULL, updated_at = ?7
     WHERE id = (
       WITH busy AS (SELECT c.repo_id, c.run_id, json_extract(c.spec, '$.lane') AS lane FROM jobs c WHERE c.status = 'claimed')
       SELECT COALESCE(
         (${pick("AND json_extract(j.spec, '$.top') IS NOT NULL", "json_extract(j.spec, '$.top'), j.created_at, j.id")}),
         (${pick("AND NOT EXISTS (SELECT 1 FROM busy b WHERE b.repo_id = j.repo_id)")}),
         (${pick("")})))
       AND status = 'queued'
     RETURNING *`;

/** Mac の入れ替え専用の枠の種類（重くない・重い） */
type InstallLane = "light" | "heavy";

/**
 * Mac の入れ替え専用の枠で渡すジョブ：待ち行列の中の 1 件（最優先が先。同じ中では入れ替えのジョブを先に、古い順）。
 * - この Mac のアプリを置き換えるジョブ（見分けは isLocalMacInstallJob と固定の一覧 isScriptMacInstallJob）
 * - 同じ concurrency の組で、そういうジョブを後ろに待たせているジョブ（例：入れ替えの後の見張り）。
 *   組は 1 件ずつ順に動くので、これが通常の枠を待つと、後ろの入れ替えは専用の枠があっても始められない。重いジョブと iPhone に入れるジョブは除く
 * 同じリポジトリ・同じ定義の別の実行の、同じジョブが受け取り済みの間は選ばない（同じアプリを同時に入れ替えない）。
 * 公開の定義（lane あり）はどのジョブが受け取り済みでも選ばない（受け取りの SQL が断る 1 件が、後ろの入れ替えを止めないため）
 *
 * free は Runner の専用の枠の空き。空いていない種類は飛ばして、後ろの空いている種類のジョブを選ぶ。
 * null は種類を送らない古い Runner（専用の枠は 1 件だけ）で、種類を分けず、入れ替えの前段の検査も渡さない
 */
async function nextMacInstallJob(env: Env, ownerId: string, labels: string[], free: Set<InstallLane> | null): Promise<{ id: string; lane: InstallLane } | null> {
  type Row = Pick<JobRow, "id" | "repo_id" | "job_key" | "runs_on" | "spec" | "concurrency_group"> & Pick<RunRow, "workflow_file" | "workflow_name" | "event" | "branch"> & Pick<RepoRow, "full_name" | "default_branch">;
  const select = `SELECT j.id, j.repo_id, j.job_key, j.runs_on, j.spec, j.concurrency_group, r.workflow_file, r.workflow_name, r.event, r.branch, p.full_name, p.default_branch
     FROM jobs j JOIN runs r ON r.id = j.run_id JOIN repos p ON p.id = j.repo_id`;
  const fits = (r: Row) => (JSON.parse(r.runs_on) as string[]).every((l) => labels.includes(l));
  const installs = (r: Row) =>
    fits(r) && (isScriptMacInstallJob(r.full_name, r.workflow_file, r.job_key) || isLocalMacInstallJob({ file: r.workflow_file, name: r.workflow_name }, JSON.parse(r.spec) as Pick<Job, "steps">));
  const rows = await env.DB.prepare(
    `${select}
     WHERE j.owner_id = ? AND j.status = 'queued'
       AND NOT EXISTS (SELECT 1 FROM jobs c JOIN runs cr ON cr.id = c.run_id
         WHERE c.status = 'claimed' AND c.repo_id = j.repo_id AND c.run_id != j.run_id AND cr.workflow_file = r.workflow_file
           AND (c.job_key = j.job_key OR json_extract(j.spec, '$.lane') IS NOT NULL))
     ORDER BY json_extract(j.spec, '$.top') IS NULL, json_extract(j.spec, '$.top'), j.created_at, j.id`,
  ).bind(ownerId).all<Row>();
  // 入れ替えのジョブが無い時に渡すもの（組の先頭・入れ替えの前段の検査）
  let fallback: { id: string; lane: InstallLane } | null = null;
  for (const r of rows.results) {
    if (!fits(r)) continue;
    const spec = JSON.parse(r.spec) as JobSpec & Pick<Job, "steps">;
    // 専用の枠の重さは手順の中身で決める。定義の heavy: false は通常の重い枠を待たないための指定で、
    // xcodebuild・flutter build を重くない枠に数えると、重い組み立てがその数だけ重なる
    const lane: InstallLane = spec.heavy || isHeavyJob({ file: r.workflow_file, name: r.workflow_name }, { steps: spec.steps }) ? "heavy" : "light";
    if (free && !free.has(lane)) continue;
    // 入れ替えのジョブが見つかれば渡す（最優先の行は並びの先頭にある）
    if (installs(r)) return { id: r.id, lane };
    if (fallback) continue;
    const precheck = free !== null && r.event === "push" && r.branch === r.default_branch && isInstallPrecheck(r.full_name, r.workflow_file, r.job_key);
    if (!precheck) {
      if (!r.concurrency_group || spec.heavy || isIphoneInstallJob({ file: r.workflow_file, name: r.workflow_name }, spec)) continue;
      const behind = await env.DB.prepare(`${select} WHERE j.repo_id = ? AND j.concurrency_group = ? AND j.status = 'blocked'`).bind(r.repo_id, r.concurrency_group).all<Row>();
      if (!behind.results.some(installs)) continue;
    }
    if (spec.top) return { id: r.id, lane };
    fallback = { id: r.id, lane };
  }
  return fallback;
}

export async function handleClaim(req: Request, env: Env): Promise<Response> {
  const runner = await authRunner(req, env);
  const b = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const labels = Array.isArray(b.labels) && b.labels.length ? b.labels.filter((l): l is string => typeof l === "string") : (JSON.parse(runner.labels) as string[]);
  const now = Date.now();
  await touchRunner(env, runner.id, now, JSON.stringify(labels)).run();
  // 重い枠が埋まっている Runner は heavy_ok: false を付ける（付けない古い Runner には今までどおり渡す）
  let heavyOk = b.heavy_ok === false ? 0 : 1;
  // install_only: true は Mac の入れ替え専用の枠からの受け取り。Mac の入れ替えのジョブだけを、重い枠に数えずに渡す
  let jobId = runner.job_id;
  // install_lanes は専用の枠の空いている種類（付けない古い Runner は 1 件だけの枠）
  const free = Array.isArray(b.install_lanes) ? new Set(b.install_lanes.filter((l): l is InstallLane => l === "light" || l === "heavy")) : null;
  let installLane: InstallLane | undefined;
  if (b.install_only === true) {
    const next = runner.job_id ? null : await nextMacInstallJob(env, runner.owner_id, labels, free);
    if (!next) return new Response(null, { status: 204 });
    jobId = next.id;
    if (free) installLane = next.lane;
    heavyOk = 1;
  }
  const token = randomToken("upb_j_");
  // runs-on のラベルがすべてこの Runner にあるジョブを 1 件だけ受け取る（UPDATE は 1 件ずつ直列に実行される）。
  // ・重い枠が埋まっていれば重いジョブを渡さない
  // ・プロジェクトごとの列：同じリポジトリで同じ列（公開・TestFlight の定義）の別の実行のジョブが受け取り済みなら渡さない（同じ実行の中は並べて動かす）
  // ・最優先のジョブを、押した順に先頭で渡す（ほかの条件は同じ）
  // ・受け取り済みのジョブが無いリポジトリのジョブを先に（1 つのプロジェクトが枠を占めない）。どちらも古い順で、見つかった所で読むのをやめる
  const job = await env.DB.prepare(CLAIM_SQL)
    .bind(runner.owner_id, jobId, JSON.stringify(labels), heavyOk, runner.id, await sha256Hex(token), now)
    .first<JobRow>();
  if (!job) return new Response(null, { status: 204 });
  // 専用の枠で渡した印（受け取った時刻。待ち行列へ戻って通常の枠で受け取り直すと時刻が合わなくなる）。最優先の割り込みは、このジョブを重い枠に数えない
  if (b.install_only === true) await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.install_slot', claimed_at) WHERE id = ?").bind(job.id).run();

  const run = (await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(job.run_id).first<RunRow>())!;
  const repo = (await env.DB.prepare("SELECT * FROM repos WHERE id = ?").bind(job.repo_id).first<RepoRow>())!;
  const spec = JSON.parse(job.spec) as JobSpec;

  // 取得用の短期トークン（GitHub App のインストールトークン）
  let authHeader: string | null = null;
  let appToken: string | null = null;
  try {
    const t = await createGitHubTokenProvider(env).getToken(parseRepo(repo.full_name));
    appToken = t || null;
    if (t) authHeader = `Authorization: Basic ${btoa(`x-access-token:${t}`)}`;
  } catch (e) {
    if (!(e instanceof GitHubError) || e.retryable) {
      // 一時的な失敗：受け取りを取り消して待ち行列に戻す（回数は数えない）
      await env.DB.prepare("UPDATE jobs SET status = 'queued', runner_id = NULL, job_token_hash = NULL, attempt = attempt - 1, claimed_at = NULL WHERE id = ?").bind(job.id).run();
      return json({ error: "github_unavailable" }, 503, { "retry-after": "30" });
    }
    await env.DB.prepare("UPDATE jobs SET status = 'failed', reason = ?, finished_at = ?, updated_at = ? WHERE id = ?").bind(e.message, now, now, job.id).run();
    await coordinatorCall(env, repo.id, "/advance", { job_id: job.id });
    return json({ error: "job_failed", reason: e.message }, 409);
  }

  // 秘密情報：このジョブに指定された分だけ渡す。フォークからの PR には渡さない
  const secrets = run.is_fork ? {} : await resolveSecrets(env, repo.owner_id, repo.id, spec.secrets);
  // GITHUB_TOKEN：利用者が登録していなければ、Actions と同じように GitHub App のトークンを渡す（このリポジトリだけに効く短期トークン）
  if (!run.is_fork && spec.secrets.includes("GITHUB_TOKEN") && !secrets.GITHUB_TOKEN && appToken) secrets.GITHUB_TOKEN = appToken;
  // 同じ中身が合格済みなら、試験の手順だけを省く。確かめられない時は、そのまま試験する（tested.ts）
  const own = spec.steps as Step[];
  const tested = !run.is_fork && run.branch === repo.default_branch && hasTestedStep(own) ? await testedEvidence(env, repo.full_name, repo.default_branch, run.sha) : null;
  const steps = tested ? skipTested(own, tested) : own;
  await env.DB.batch([
    env.DB.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'").bind(now, run.id),
    operationStatement(env, { owner_id: repo.owner_id, repo_id: repo.id, run_id: run.id, job_id: job.id, kind: "job", stage: "claimed", status: "ok", detail: { runner: runner.name, attempt: job.attempt, secrets_withheld: run.is_fork === 1 && spec.secrets.length > 0, ...(tested ? { tested } : {}) } }, now),
  ]);
  await coordinatorCall(env, repo.id, "/advance-run", { run_id: run.id }).catch(() => undefined);
  const web = (env.GITHUB_WEB_BASE || "https://github.com").replace(/\/$/, "");
  return json({
    job: {
      id: job.id,
      attempt: job.attempt,
      name: job.name,
      job_key: job.job_key,
      run_id: run.id,
      run_number: run.number,
      matrix: job.matrix ? JSON.parse(job.matrix) : null,
      timeout_minutes: spec.timeout,
      rerunnable: job.rerunnable === 1,
      // Runner が重い枠を数えるのに使う
      heavy: spec.heavy === true,
      // 専用の枠で渡した時の種類。Runner はこの種類の枠に数える
      ...(installLane ? { install_lane: installLane } : {}),
    },
    job_token: token,
    repo: { full_name: repo.full_name, clone_url: `${web}/${repo.full_name}.git`, sha: run.sha, ref: run.ref, auth_header: authHeader },
    event: { kind: run.event, branch: run.branch, actor: run.actor, inputs: run.inputs ? JSON.parse(run.inputs) : {} },
    steps,
    env: { ...spec.env, CI: "true", UPBEATER: "true", UPBEATER_RUN_NUMBER: String(run.number), UPBEATER_SHA: run.sha, UPBEATER_REF: run.ref ?? "", UPBEATER_EVENT: run.event },
    secrets,
    secrets_withheld: run.is_fork === 1 && spec.secrets.length > 0,
    artifacts: spec.artifacts,
    cache: spec.cache ?? null,
    heartbeat_interval_ms: HEARTBEAT_INTERVAL_MS,
    // 手順の状態は心拍と終了の報告に載せる（手順ごとに /steps へ送らない。D1 の書き込みを減らす）
    steps_report: "batch",
  });
}

export const HEARTBEAT_SQL = "UPDATE jobs SET heartbeat_at = ?, updated_at = ?, steps_json = COALESCE(?, steps_json) WHERE id = ? AND status = 'claimed'";

export async function handleHeartbeat(req: Request, env: Env, id: string): Promise<Response> {
  const runner = await authRunner(req, env);
  const job = await authJob(req, env, runner, id, true);
  if (job.status !== "claimed") return json({ continue: false, status: job.status, reason: job.reason });
  const now = Date.now();
  const b = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const steps = stepsJson(b.steps);
  // 手順の状態が変わった時はすぐ書く（表示を遅らせない）。変わらない時は、前回の記録から間隔がたった時だけ書く
  const stepsChanged = steps !== null && steps !== job.steps_json;
  const due = (job.heartbeat_at ?? 0) <= now - HEARTBEAT_WRITE_INTERVAL_MS;
  const writes = [touchRunner(env, runner.id, now)];
  if (stepsChanged || due) {
    // 実行中の手順の表示：心拍に載った手順の状態を同じ更新で書く（書き込み行は増えない）
    writes.unshift(env.DB.prepare(HEARTBEAT_SQL).bind(now, now, steps, id));
  }
  await env.DB.batch(writes);
  // 枠が埋まっていて最優先のジョブが待っている：中断してよいジョブなら止めて枠を空ける
  if (await preemptOnHeartbeat(env, runner, job, now)) return json({ continue: false, cancel: true, reason: PREEMPT_REASON });
  return json({ continue: job.cancel_requested === 0, cancel: job.cancel_requested === 1 });
}

/** ジョブの秘密情報で伏せる（同じ isolate では使い回す） */
const maskerCache = new Map<string, { masker: Masker; at: number }>();
async function maskerFor(env: Env, job: JobRow): Promise<Masker> {
  const key = `${job.id}:${job.attempt}`;
  const hit = maskerCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.masker;
  const spec = JSON.parse(job.spec) as JobSpec;
  const resolved = await resolveSecrets(env, job.owner_id, job.repo_id, spec.secrets);
  if (spec.secrets.includes("GITHUB_TOKEN") && !resolved.GITHUB_TOKEN) {
    // 自動で渡した GitHub App のトークンも伏せる
    const repo = await env.DB.prepare("SELECT full_name FROM repos WHERE id = ?").bind(job.repo_id).first<{ full_name: string }>();
    const t = repo ? await createGitHubTokenProvider(env).getToken(parseRepo(repo.full_name)).catch(() => "") : "";
    if (t) resolved.GITHUB_TOKEN = t;
  }
  const values = Object.values(resolved);
  const masker = new Masker(values);
  if (maskerCache.size > 500) maskerCache.clear();
  maskerCache.set(key, { masker, at: Date.now() });
  return masker;
}

/** ログの断片の R2 のキー。前置き（logPrefix）は "/" で終える（回 1 の一覧に回 10〜19 を混ぜない） */
export const logPrefix = (ownerId: string, jobId: string, attempt: number) => `logs/${ownerId}/${jobId}/${attempt}/`;
const logKey = (job: JobRow, seq: number) => `${logPrefix(job.owner_id, job.id, job.attempt)}${String(seq).padStart(8, "0")}`;

/** R2 にある断片の通番（一覧を最後までたどる）。R2 の一覧は Class A の操作なので、必要な時だけ呼ぶ */
async function storedSeqs(env: Env, ownerId: string, jobId: string, attempt: number): Promise<Map<number, string>> {
  const prefix = logPrefix(ownerId, jobId, attempt);
  const out = new Map<number, string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await env.BLOBS.list({ prefix, cursor, limit: 1000 });
    for (const o of page.objects) {
      const seq = Number(o.key.slice(prefix.length));
      if (Number.isInteger(seq) && seq > 0) out.set(seq, o.key);
    }
    if (!page.truncated) return out;
    cursor = page.cursor;
  }
}

function gaps(have: (s: number) => boolean, upTo: number, from = 0): { contiguous: number; missing: number[] } {
  const missing: number[] = [];
  let contiguous = from;
  for (let s = from + 1; s <= upTo; s++) {
    if (have(s)) {
      if (missing.length === 0) contiguous = s;
    } else missing.push(s);
  }
  return { contiguous, missing: missing.slice(0, 1000) };
}

async function missingSeqs(env: Env, job: JobRow, upTo: number): Promise<{ contiguous: number; missing: number[] }> {
  const have = await storedSeqs(env, job.owner_id, job.id, job.attempt);
  return gaps((s) => have.has(s), Math.max(upTo, ...have.keys(), 0));
}

export async function handleLogs(req: Request, env: Env, id: string): Promise<Response> {
  const runner = await authRunner(req, env);
  // 終了の報告の後でも、欠けていた断片の再送は受け付ける
  const job = await authJob(req, env, runner, id, true);
  const b = await readJson(req, 2 * 1024 * 1024);
  if (!Array.isArray(b.chunks)) throw new HttpError(400, "invalid_chunks");
  const masker = await maskerFor(env, job);
  const seqs: number[] = [];
  for (const c of b.chunks as { seq?: unknown; text?: unknown }[]) {
    const seq = int(c.seq, "seq", 1);
    if (typeof c.text !== "string" || c.text.length > MAX_CHUNK) throw new HttpError(400, "invalid_chunk");
    // 台帳は D1 に書かない。キーが通番で決まるので、同じ通番の再送は上書きになる（冪等）
    await env.BLOBS.put(logKey(job, seq), masker.mask(c.text));
    seqs.push(seq);
  }
  const lastSeq = typeof b.last_seq === "number" ? b.last_seq : 0;
  // 新しい Runner は確かめ済みの通番（acked）を送る。今回の断片がその続きで途切れていなければ、R2 の一覧を取らずに答える
  // （断片が無いのに確かめ済みが最後の通番に届いていない時は、届いたが確かめていない断片があるので一覧で確かめる）
  const acked = b.acked;
  if (typeof acked === "number" && Number.isInteger(acked) && acked >= 0 && (seqs.length > 0 || acked >= lastSeq)) {
    const sent = new Set(seqs);
    // 最後の通番まで途切れずに届いた時だけ。途中までなら、前に届いて確かめていない断片があるかもしれないので一覧で確かめる
    const m = gaps((s) => sent.has(s), Math.max(lastSeq, ...seqs, acked), acked);
    if (m.missing.length === 0 && seqs.every((s) => s > acked)) return json({ ok: true, contiguous_through: m.contiguous, missing: [] });
  }
  const m = await missingSeqs(env, job, lastSeq);
  return json({ ok: true, contiguous_through: m.contiguous, missing: m.missing });
}

/** 手順の状態（jobs.steps_json に持つ。手順の番号をキーにした JSON） */
export interface StepState {
  idx: number;
  name: string | null;
  status: string;
  exit_code: number | null;
  started_at: number | null;
  finished_at: number | null;
}
const STEP_STATUS = /^(running|success|failure|skipped|cancelled)$/;

/** 心拍・終了の報告に載った手順の状態を、steps_json の文字列にする。無い・壊れている時は null（書き換えない） */
export function stepsJson(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const out: Record<string, StepState> = {};
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.trunc(x) : null);
  for (const s of v.slice(0, 500) as Record<string, unknown>[]) {
    if (!s || typeof s !== "object") continue;
    const idx = num(s.index);
    if (idx === null || idx < 0 || typeof s.status !== "string" || !STEP_STATUS.test(s.status)) continue;
    out[String(idx)] = {
      idx,
      name: typeof s.name === "string" ? s.name.slice(0, 200) : null,
      status: s.status,
      exit_code: num(s.exit_code),
      started_at: num(s.started_at),
      finished_at: s.status === "running" ? null : num(s.finished_at),
    };
  }
  return JSON.stringify(out);
}

/** 手順ごとの報告（古い Runner だけが送る。新しい Runner は心拍と終了の報告に載せる）。steps 表には書かず、jobs の 1 行を更新する */
export async function handleStep(req: Request, env: Env, id: string): Promise<Response> {
  const runner = await authRunner(req, env);
  const job = await authJob(req, env, runner, id);
  const b = await readJson(req);
  const idx = int(b.index, "index", 0);
  const status = str(b.status, "status", { max: 20, pattern: STEP_STATUS });
  const now = Date.now();
  const path = `$."${idx}"`;
  await env.DB.prepare(
    `UPDATE jobs SET steps_json = json_set(COALESCE(steps_json, '{}'), ?1, json_object(
       'idx', ?2, 'name', COALESCE(?3, json_extract(steps_json, ?1 || '.name')), 'status', ?4, 'exit_code', ?5,
       'started_at', COALESCE(json_extract(steps_json, ?1 || '.started_at'), ?6), 'finished_at', ?7))
     WHERE id = ?8 AND status = 'claimed'`,
  )
    .bind(path, idx, typeof b.name === "string" ? b.name.slice(0, 200) : null, status, typeof b.exit_code === "number" ? b.exit_code : null, now, status === "running" ? null : now, job.id)
    .run();
  return json({ ok: true });
}

/** ジョブの手順の状態：steps_json が正、無ければ従来の steps 表（2026-12-04 より前のジョブ） */
export function parseSteps(stepsJsonText: string | null): StepState[] | null {
  if (!stepsJsonText) return null;
  try {
    const o = JSON.parse(stepsJsonText) as Record<string, StepState>;
    return Object.values(o).sort((a, b) => a.idx - b.idx);
  } catch {
    return null;
  }
}

export async function handleComplete(req: Request, env: Env, id: string): Promise<Response> {
  const runner = await authRunner(req, env);
  const job = await authJob(req, env, runner, id, true);
  const b = await readJson(req);
  const conclusion = str(b.conclusion, "conclusion", { pattern: /^(success|failure|cancelled|skipped)$/ });
  const reason = typeof b.reason === "string" ? (await maskerFor(env, job)).mask(b.reason).slice(0, 1000) : null;
  const lastSeq = typeof b.last_seq === "number" ? b.last_seq : 0;
  // 最優先のための中断：失敗にせず待ち行列へ戻す（中断が届く前に終わった成功・失敗は、その結果のまま）
  if (job.status === "claimed" && conclusion === "cancelled" && (await requeuePreempted(env, id, Date.now()))) {
    await operationStatement(env, { owner_id: job.owner_id, repo_id: job.repo_id, run_id: job.run_id, job_id: id, kind: "job", stage: "preempted", status: "ok", reason: PREEMPT_REASON }).run();
    await coordinatorCall(env, job.repo_id, "/advance", { job_id: id });
    return json({ ok: true, status: "requeued", missing: [] });
  }
  if (job.status === "claimed") {
    const now = Date.now();
    const status = conclusion === "success" ? "succeeded" : conclusion === "cancelled" ? "cancelled" : conclusion === "skipped" ? "skipped" : "failed";
    await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET status = ?, reason = ?, finished_at = ?, updated_at = ?, steps_json = COALESCE(?, steps_json) WHERE id = ? AND status = 'claimed'").bind(
        status,
        reason ?? (job.cancel_requested ? "取り消しました" : null),
        now,
        now,
        stepsJson(b.steps),
        id,
      ),
      operationStatement(env, { owner_id: job.owner_id, repo_id: job.repo_id, run_id: job.run_id, job_id: id, kind: "job", stage: "completed", status: status === "failed" ? "failed" : "ok", reason }, now),
    ]);
    await settleReleases(env, id, status === "succeeded", now);
    await coordinatorCall(env, job.repo_id, "/advance", { job_id: id });
  }
  // 欠けているログの通番を返す（Runner は保持している分を再送する）
  const m = await missingSeqs(env, job, lastSeq);
  return json({ ok: true, status: job.status === "claimed" ? "recorded" : job.status, missing: m.missing });
}

/** ログを通番の順につなぐ。欠けている所は印を入れる。R2 の一覧が正、空なら従来の log_chunks（台帳を D1 に書いていた頃のジョブ） */
export async function assembleLogs(env: Env, job: JobRow, attempt = job.attempt): Promise<string> {
  const listed = await storedSeqs(env, job.owner_id, job.id, attempt);
  const rows =
    listed.size > 0
      ? [...listed].sort((a, b) => a[0] - b[0]).map(([seq, r2_key]) => ({ seq, r2_key }))
      : (await env.DB.prepare("SELECT seq, r2_key FROM log_chunks WHERE job_id = ? AND attempt = ? ORDER BY seq").bind(job.id, attempt).all<{ seq: number; r2_key: string }>()).results;
  let out = "";
  let expect = 1;
  for (const r of rows) {
    if (r.seq > expect) out += `\n[ログの欠落：通番 ${expect}〜${r.seq - 1}]\n`;
    out += (await (await env.BLOBS.get(r.r2_key))?.text()) ?? `\n[ログの欠落：通番 ${r.seq}]\n`;
    expect = r.seq + 1;
  }
  // 断片の境目で分かれた秘密情報も、つないだ後にもう一度伏せる
  return (await maskerFor(env, { ...job, attempt })).mask(out);
}
