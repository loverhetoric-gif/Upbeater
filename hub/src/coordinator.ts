/**
 * RepoCoordinator（Durable Object、リポジトリごとに 1 つ）
 * - イベントの処理（定義ファイルの取得 → run の作成）と、ジョブの状態の遷移を直列に行う
 * - GitHub の障害・回数制限で定義ファイルを取れない時は、イベントを待ち行列（DO の永続領域）に残して間隔を広げて再試行する
 */
import { resolveAfterFetchSuccess } from "./attention";
import { DurableObject } from "cloudflare:workers";
import { autoMergeAfterRun } from "./automerge";
import { flushChecks } from "./checks";
import type { Env, RepoRow } from "./env";
import { createGitHubClient, GitHubError, parseRepo, type GitHubClient, type WorkflowFile } from "./github";
import { enqueueFailure } from "./notify";
import { recordOperation } from "./operations";
import { advanceRun, afterJobFinished, cancelRun, createRuns, expireQueuedJob, releaseGroup, promoteRun, dispatchAfterMerge, loadNamedBranchFiles, needsNamedBranchCheck, rerunFailed, skipEventForLocalChecks, SUPERSEDE_WINDOW_MS, type CreatedRun, type EventInfo } from "./runs";
import { sendMessage, sendNow, storedWorkflows, sendTargets, type BrokenDefinition, type SendRequest, type SendResult } from "./send";
import { latestDue, parseCron, parseWorkflow } from "./workflow";

export const RETRY_BASE_MS = 30_000;
export const RETRY_MAX_MS = 60 * 60_000;

export function backoffDelay(attempt: number, retryAfterMs?: number, rand: () => number = Math.random): number {
  const exp = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.max(Math.round(exp * (1 + rand() * 0.2)), retryAfterMs ?? 0);
}

interface PendingEvent {
  repo_id: string;
  event: Omit<EventInfo, "sha"> & { sha: string | null };
  /** 既定ブランチの定義を使う（ブランチ削除・定期・手動） */
  useDefaultBranch: boolean;
  attempt: number;
  /** 手動の送信（GitHub に届かず後で送る分）。event の代わりに send を処理する */
  send?: SendRequest;
}

export type SendOutcome =
  | { status: "done"; sha: string; results: SendResult[] }
  | { status: "queued_retry"; retry_at: number; reason: string; results: SendResult[] }
  | { status: "failed"; reason: string; results: SendResult[] };

export type AfterMergeOutcome =
  | { status: "done"; sha: string; runs: CreatedRun[]; kinds: ("mac" | "iphone")[]; missing: ("mac" | "iphone")[] }
  | { status: "skipped" | "failed"; reason: string };

export type EventOutcome = { status: "created"; runs: CreatedRun[] } | { status: "queued_retry"; retry_at: number; reason: string } | { status: "skipped"; reason: string } | { status: "failed"; reason: string };

export async function getRepo(env: Env, id: string): Promise<RepoRow | null> {
  return env.DB.prepare("SELECT * FROM repos WHERE id = ?").bind(id).first<RepoRow>();
}

/** 既定ブランチの定義の写しを更新する（定期実行の履歴も合わせる） */
export async function syncWorkflows(env: Env, repo: RepoRow, sha: string, files: WorkflowFile[], now = Date.now()): Promise<void> {
  const seen = new Set<string>();
  for (const f of files) {
    seen.add(f.path);
    const r = parseWorkflow(f.path, f.text);
    const id = (await env.DB.prepare("SELECT id FROM workflows WHERE repo_id = ? AND file = ?").bind(repo.id, f.path).first<{ id: string }>())?.id ?? crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO workflows (id, owner_id, repo_id, file, commit_sha, name, definition, problems, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, file) DO UPDATE SET commit_sha = excluded.commit_sha, name = excluded.name, definition = excluded.definition, problems = excluded.problems, updated_at = excluded.updated_at`,
    )
      .bind(id, repo.owner_id, repo.id, f.path, sha, r.ok ? r.workflow.name : null, r.ok ? JSON.stringify(r.workflow) : null, r.ok ? null : JSON.stringify(r.problems), now)
      .run();
    const crons = r.ok ? (r.workflow.on.schedule ?? []) : [];
    await env.DB.prepare("DELETE FROM schedules WHERE workflow_id = ? AND cron NOT IN (SELECT value FROM json_each(?))").bind(id, JSON.stringify(crons)).run();
    for (const c of crons) {
      // 新しく書かれた予定は、書かれた時点より前の回を補わない
      const due = latestDue(parseCron(c), now) ?? now;
      await env.DB.prepare("INSERT OR IGNORE INTO schedules (owner_id, workflow_id, cron, last_due) VALUES (?, ?, ?, ?)").bind(repo.owner_id, id, c, due).run();
    }
  }
  const stale = await env.DB.prepare("SELECT id, file FROM workflows WHERE repo_id = ?").bind(repo.id).all<{ id: string; file: string }>();
  for (const w of stale.results) {
    if (seen.has(w.file)) continue;
    await env.DB.batch([env.DB.prepare("DELETE FROM schedules WHERE workflow_id = ?").bind(w.id), env.DB.prepare("DELETE FROM workflows WHERE id = ?").bind(w.id)]);
  }
}

/**
 * 既定ブランチの最新の定義を読み込み、定義と定期実行の写しだけを更新する（run は作らない）。
 * 登録時・再登録時に使う。GitHub への問い合わせは 1 回（ブランチの先頭 + 定義ファイルの取得）だけ
 */
export async function syncDefaultBranchDefinitions(env: Env, repo: RepoRow, gh: Pick<GitHubClient, "getBranchHead" | "listWorkflowFiles">): Promise<{ sha: string; workflows: number } | null> {
  const ref = parseRepo(repo.full_name);
  const sha = await gh.getBranchHead(ref, repo.default_branch);
  if (!sha) return null;
  const files = await gh.listWorkflowFiles(ref, sha);
  await syncWorkflows(env, repo, sha, files);
  await env.DB.prepare("UPDATE repos SET last_seen_sha = ? WHERE id = ?").bind(sha, repo.id).run();
  return { sha, workflows: files.length };
}

export class RepoCoordinator extends DurableObject<Env> {
  /** 同じリポジトリの処理を一つずつ順に行う */
  private chain: Promise<unknown> = Promise.resolve();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body = (await req.json()) as Record<string, unknown>;
    const repo = await getRepo(this.env, String(body.repo_id));
    if (!repo) return Response.json({ status: "failed", reason: "リポジトリが登録されていません" }, { status: 404 });
    switch (url.pathname) {
      case "/event":
        return Response.json(await this.serial(() => this.handleEvent({ ...(body as unknown as PendingEvent), attempt: 0 }, repo)));
      case "/advance":
        await this.serial(() => afterJobFinished(this.env, repo, String(body.job_id)));
        await flushChecks(this.env).catch(() => undefined);
        // 検査が済んだコミットの自動マージを評価する（結果表示の後。直列の処理の外で行い、他のイベントを止めない）
        await autoMergeAfterRun(this.env, createGitHubClient(this.env), repo.id, { job_id: String(body.job_id) }).catch(() => undefined);
        return Response.json({ ok: true });
      case "/advance-run":
        await this.serial(() => advanceRun(this.env, repo, String(body.run_id)));
        await flushChecks(this.env).catch(() => undefined);
        await autoMergeAfterRun(this.env, createGitHubClient(this.env), repo.id, { run_id: String(body.run_id) }).catch(() => undefined);
        return Response.json({ ok: true });
      case "/expire-queued": {
        const expired = await this.serial(() => expireQueuedJob(this.env, repo, String(body.job_id), String(body.reason), Number(body.now) || Date.now()));
        await flushChecks(this.env).catch(() => undefined);
        return Response.json({ ok: true, expired });
      }
      case "/release-group":
        await this.serial(() => releaseGroup(this.env, repo, String(body.group)));
        await flushChecks(this.env).catch(() => undefined);
        return Response.json({ ok: true });
      case "/cancel":
        await this.serial(() => cancelRun(this.env, repo, String(body.run_id)));
        await flushChecks(this.env).catch(() => undefined);
        return Response.json({ ok: true });
      case "/send": {
        const r = await this.serial(() => this.send(repo, body.send as SendRequest));
        await flushChecks(this.env).catch(() => undefined);
        return Response.json(r);
      }
      case "/promote":
        return Response.json({ ok: true, jobs: await this.serial(() => promoteRun(this.env, repo, String(body.run_id), Number(body.top) || Date.now())) });
      case "/after-merge":
        return Response.json(await this.serial(() => this.afterMerge(repo)));
      case "/rerun":
        return Response.json({ ok: true, jobs: await this.serial(() => rerunFailed(this.env, repo, String(body.run_id))) });
      default:
        return new Response("not found", { status: 404 });
    }
  }

  async alarm(): Promise<void> {
    const pending = (await this.ctx.storage.get<PendingEvent[]>("pending")) ?? [];
    if (pending.length === 0) return;
    await this.ctx.storage.put("pending", []);
    for (const p of pending) {
      const repo = await getRepo(this.env, p.repo_id);
      if (!repo) continue;
      if (p.send) await this.resend(repo, p.send, p.attempt);
      else await this.serial(() => this.handleEvent(p, repo, true));
    }
  }

  /**
   * マージ後の組み立てと入れ替えを、既定の枝の最新のコミットでやり直す（取りこぼし・ハブの公開と同じ push で新しい処理が動かなかった時のため）。
   * push を聞く定義・同じコミットで実行済みの定義は起こさない（dispatchAfterMerge の決まり）。GitHub は先頭と定義ファイルだけを読む
   */
  private async afterMerge(repo: RepoRow): Promise<AfterMergeOutcome> {
    if (repo.paused) return { status: "skipped", reason: "一時停止中です" };
    const gh = createGitHubClient(this.env);
    const ref = parseRepo(repo.full_name);
    try {
      const sha = await gh.getBranchHead(ref, repo.default_branch);
      if (!sha) return { status: "skipped", reason: "既定ブランチが見つかりません" };
      const files = await gh.listWorkflowFiles(ref, sha);
      const workflows = files.flatMap((f) => {
        const r = parseWorkflow(f.path, f.text);
        return r.ok ? [r.workflow] : [];
      });
      const e: EventInfo = { kind: "push", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha, actor: "mcp", isFork: false };
      const r = await dispatchAfterMerge(this.env, repo, e, workflows, []);
      await flushChecks(this.env, { gh }).catch(() => undefined);
      return { status: "done", sha, ...r };
    } catch (e) {
      return { status: "failed", reason: e instanceof Error ? e.message : "定義を読めませんでした" };
    }
  }

  /** 受け付けた後で送る分。「つながり次第送ります」と返した後なので、送れなければ必ず知らせる */
  private async resend(repo: RepoRow, req: SendRequest, attempt: number): Promise<void> {
    let reason: string | null = null;
    try {
      const r = await this.serial(() => this.send(repo, req, attempt));
      if (r.status === "failed") reason = r.reason;
      else if (r.status === "done" && r.results.every((x) => x.status === "refused")) reason = sendMessage(req.kind, r.results, false, true);
      await flushChecks(this.env).catch(() => undefined);
    } catch (e) {
      reason = e instanceof Error ? e.message : "送信の処理に失敗しました";
    }
    if (reason === null) return;
    const text = `受け付けた${req.kind === "deploy" ? "公開" : "TestFlight への送信"}を始められませんでした：${reason}`;
    await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "send", status: "failed", reason: text, needs_human: true });
    await enqueueFailure(this.env, { repo: repo.full_name, kind: `${req.kind}_failed`, key: `send-${Date.now()}`, title: text });
  }

  /** 手動の送信。GitHub に届かない時は待ち行列に残し、届いた時に同じ処理を行う（同じ送信は 1 件にまとめる） */
  private async send(repo: RepoRow, req: SendRequest, attempt = 0): Promise<SendOutcome> {
    const gh = createGitHubClient(this.env);
    const ref = parseRepo(repo.full_name);
    let sha: string | null;
    let files: WorkflowFile[];
    try {
      sha = await gh.getBranchHead(ref, repo.default_branch);
      if (!sha) return { status: "failed", reason: "既定ブランチが見つかりません", results: [] };
      files = await gh.listWorkflowFiles(ref, sha);
    } catch (e) {
      const reason = e instanceof Error ? e.message : "GitHub に届きません";
      if (e instanceof GitHubError && !e.retryable) return { status: "failed", reason, results: [] };
      if (!sendTargets(await storedWorkflows(this.env, repo.id), repo.default_branch).some((t) => t.kind === req.kind)) return { status: "failed", reason, results: [] };
      const pending = (await this.ctx.storage.get<PendingEvent[]>("pending")) ?? [];
      const same = pending.find((p) => p.send?.kind === req.kind && JSON.stringify(p.send.files ?? null) === JSON.stringify(req.files ?? null));
      if (same?.send) same.send.top = same.send.top ?? req.top;
      else pending.push({ repo_id: repo.id, event: { kind: "manual", ref: null, branch: repo.default_branch, sha: null, actor: "send", isFork: false }, useDefaultBranch: true, attempt: attempt + 1, send: req });
      await this.ctx.storage.put("pending", pending);
      const retryAt = Date.now() + backoffDelay(attempt + 1, e instanceof GitHubError ? e.retryAfterMs : undefined);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > retryAt) await this.ctx.storage.setAlarm(retryAt);
      await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "fetch_definitions", status: "retry", reason, retryable: true, detail: { attempt: attempt + 1, retry_at: retryAt, send: req.kind } });
      return { status: "queued_retry", retry_at: retryAt, reason, results: [] };
    }
    const broken: BrokenDefinition[] = [];
    const workflows = files.flatMap((f) => {
      const r = parseWorkflow(f.path, f.text);
      if (r.ok) return [r.workflow];
      const p = r.problems[0];
      broken.push({ file: f.path, reason: p ? `${p.line} 行目：${p.message}` : "読めません" });
      return [];
    });
    return { status: "done", sha, results: await sendNow(this.env, repo, sha, workflows, req, Date.now(), broken) };
  }

  private async handleEvent(p: PendingEvent, repo: RepoRow, fromAlarm = false): Promise<EventOutcome> {
    // 検査は手元で行う：PR と、名指しの無い枝への push は、GitHub を読まず、記録も書かずに終える（公開の前から待ち行列に残っていた分も含む）。
    // 既定の枝以外への push は、既定の枝の写しにその枝を名指しした定義がある時だけ続ける
    if (skipEventForLocalChecks(this.env, repo, p.event)) {
      const named = needsNamedBranchCheck(this.env, repo, p.event) ? await loadNamedBranchFiles(this.env, repo, p.event.branch!) : [];
      if (named.length === 0) return { status: "skipped", reason: "検査は手元で行うため、実行を作りません" };
    }
    // 一時停止中はイベントを受け付けない（手動実行は除く）。再開後の定期照合で、既定ブランチの最新に追いつく
    if (repo.paused && p.event.kind !== "manual") {
      await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "paused", status: "ok", reason: "一時停止中のため実行しません", detail: { kind: p.event.kind, sha: p.event.sha } });
      return { status: "skipped", reason: "一時停止中です" };
    }
    const gh = createGitHubClient(this.env);
    const ref = parseRepo(repo.full_name);
    try {
      let sha = p.event.sha;
      let files: WorkflowFile[];
      if (p.useDefaultBranch) {
        sha = sha ?? (await gh.getBranchHead(ref, repo.default_branch));
        if (!sha) return { status: "skipped", reason: "既定ブランチが見つかりません" };
        files = await gh.listWorkflowFiles(ref, sha);
      } else {
        if (!sha) return { status: "skipped", reason: "コミットがありません" };
        if (p.event.kind === "push" && p.event.branch) {
          // 到着順を信用しない：既に新しいコミットを処理していれば、遅れて届いた古いイベントは実行しない
          const head = await gh.getBranchHead(ref, p.event.branch);
          if (head === null) return { status: "skipped", reason: "ブランチが削除されています" };
          if (head !== sha) {
            const newer = await this.env.DB.prepare("SELECT 1 FROM runs WHERE repo_id = ? AND sha = ? AND event = 'push' LIMIT 1").bind(repo.id, head).first();
            // マージ直後は GitHub が古い先頭を返すことがある（先頭が、このイベントのコミットより古い）。
            // その古い先頭の実行があるだけで「新しいコミットを処理済み」とみなすと、新しいイベントを捨ててしまう（2026-11-24 に実際に起きた）。
            // 先頭が本当に新しい（または枝分かれ）と確かめられた時だけ捨てる。確かめられない時は、捨てずに実行する
            let target = head;
            let stale = newer ? await gh.compareStatus(ref, sha, head).catch(() => "behind" as const) : null;
            if (!newer) {
              // 先頭に実行が無い（文書だけの push など）時は、この枝で最後に実行を作った版と比べる。子孫と確かめられた時だけ、その版を基準にする
              const last = await this.env.DB.prepare(
                "SELECT sha FROM runs WHERE owner_id = ? AND created_at >= ? AND repo_id = ? AND branch = ? AND event = 'push' AND sha != ? ORDER BY created_at DESC, number DESC LIMIT 1",
              )
                .bind(repo.owner_id, Date.now() - SUPERSEDE_WINDOW_MS, repo.id, p.event.branch, sha)
                .first<{ sha: string }>();
              if (last && (await gh.compareStatus(ref, sha, last.sha).catch(() => "behind" as const)) === "ahead") {
                target = last.sha;
                stale = "ahead";
              }
            }
            if (stale !== null && stale !== "behind" && stale !== "identical") {
              // 基準の版がこのコミットの子孫なら、このイベントの変更はそこに含まれる。新しい push が paths に合わず動かなかった定義を、
              // 基準の版で起こす（古い版は組み立てず、last_seen_sha と定義の写しも戻さない）。起こす物が無ければ今まで通り捨てる
              if (stale === "ahead") {
                const caughtUp = await createRuns(this.env, repo, { ...p.event, sha: target }, await gh.listWorkflowFiles(ref, target), Date.now(), { catchUpFrom: sha });
                if (caughtUp.length > 0) {
                  await flushChecks(this.env, { gh }).catch(() => undefined);
                  return { status: "created", runs: caughtUp };
                }
              }
              await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "superseded", status: "ok", detail: { sha, head: target } });
              return { status: "skipped", reason: "より新しいコミットを処理済みです" };
            }
          }
        }
        files = await gh.listWorkflowFiles(ref, sha);
        if (p.event.kind === "push" && p.event.branch === repo.default_branch) {
          await syncWorkflows(this.env, repo, sha, files);
          await this.env.DB.prepare("UPDATE repos SET last_seen_sha = ? WHERE id = ?").bind(sha, repo.id).run();
        }
      }
      // 定義を読めた：そのリポジトリの読み込みの失敗を要対応から外す
      await resolveAfterFetchSuccess(this.env, repo.owner_id, repo.id).catch(() => undefined);
      const runs = await createRuns(this.env, repo, { ...p.event, sha }, files);
      await flushChecks(this.env, { gh }).catch(() => undefined);
      return { status: "created", runs };
    } catch (e) {
      if (e instanceof GitHubError && !e.retryable) {
        await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "fetch_definitions", status: "failed", reason: e.message, needs_human: e.needsHuman });
        return { status: "failed", reason: e.message };
      }
      // GitHub の障害・回数制限・一時的な失敗：待ち行列に残して再試行する
      const attempt = p.attempt + 1;
      const delay = backoffDelay(attempt, e instanceof GitHubError ? e.retryAfterMs : undefined);
      const retryAt = Date.now() + delay;
      const pending = (await this.ctx.storage.get<PendingEvent[]>("pending")) ?? [];
      pending.push({ ...p, attempt });
      await this.ctx.storage.put("pending", pending);
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > retryAt) await this.ctx.storage.setAlarm(retryAt);
      const reason = e instanceof Error ? e.message : "一時的な失敗";
      await recordOperation(this.env, { owner_id: repo.owner_id, repo_id: repo.id, kind: "event", stage: "fetch_definitions", status: "retry", reason, retryable: true, detail: { attempt, retry_at: retryAt, from_alarm: fromAlarm } });
      return { status: "queued_retry", retry_at: retryAt, reason };
    }
  }
}

export async function coordinatorCall<T = unknown>(env: Env, repoId: string, path: string, body: Record<string, unknown>): Promise<T> {
  const stub = env.REPO_COORDINATOR.get(env.REPO_COORDINATOR.idFromName(repoId));
  const res = await stub.fetch(`https://coordinator${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, repo_id: repoId }) });
  if (!res.ok && res.status !== 404) throw new Error(`処理の依頼に失敗しました（${res.status}）`);
  return (await res.json()) as T;
}
