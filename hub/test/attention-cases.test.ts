// 要対応の整理（束ねる・自動で外す・手で外す）と、案件（最初の画面のカード）の試験。docs/DESIGN.md「案件」「要対応の整理」
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { noteNoRunner, reopenOperations, resolveAfterFetchSuccess, resolveAfterGitHubSuccess, resolveClosedPull, resolveOperations, sweepAttention, openAttentionCount } from "../src/attention";
import { ARCHIVE_AFTER_MS, caseRank, listCases, noteCaseFromPull, noteCaseFromPush } from "../src/cases";
import { recordOperation } from "../src/operations";
import { OWNER, REPO, registerRepo, sha, webhook } from "./helpers";

const H = 3_600_000;

async function open(): Promise<{ id: number; kind: string; stage: string; detail: string | null; reason: string | null }[]> {
  return (await env.DB.prepare("SELECT id, kind, stage, detail, reason FROM operations WHERE owner_id = ? AND needs_human = 1 ORDER BY id").bind(OWNER).all<any>()).results;
}

describe("要対応：同じ原因は 1 件に束ねる", () => {
  it("同じリポジトリ・PR・理由の種類の失敗は、回数を増やして 1 件にする", async () => {
    const op = { owner_id: OWNER, kind: "github", stage: "merge_pr", status: "failed" as const, reason: "PR #5 は下書きです", needs_human: true, detail: { tool: "merge_pr", repo: "a/b", code: "pr_draft", pr_number: 5 } };
    await recordOperation(env, op);
    await recordOperation(env, { ...op, detail: { ...op.detail, request_id: "x2" } });
    await recordOperation(env, { ...op, detail: { ...op.detail, pr_number: 6 }, reason: "PR #6 は下書きです" });
    const rows = await open();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0]!.detail!).count).toBe(2);
  });

  it("Runner が受け取らないお知らせは、同じラベルで 1 件に束ね、受け取ったら外す", async () => {
    const repoId = await registerRepo();
    await env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES ('run1', ?, ?, 99, 'w.yml', 'w', 'push', 's', 'queued', 1, 1)").bind(OWNER, repoId).run();
    const job = "INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, created_at, updated_at) VALUES (?, ?, 'run1', ?, 'j', 'j', '[\"macos\"]', '{}', 'queued', 1, 1)";
    for (const id of ["j1", "j2"]) await env.DB.prepare(job).bind(id, OWNER, repoId).run();
    const reason = "ラベル macos の Runner が 30 分以上受け取っていません";
    await noteNoRunner(env, { owner_id: OWNER, repo_id: repoId, run_id: "run1", job_id: "j1", reason });
    await noteNoRunner(env, { owner_id: OWNER, repo_id: repoId, run_id: "run1", job_id: "j2", reason });
    let rows = await open();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail!).jobs).toEqual(["j1", "j2"]);
    // 1 件だけ受け取った：残る
    await env.DB.prepare("UPDATE jobs SET status = 'claimed' WHERE id = 'j1'").run();
    await sweepAttention(env);
    rows = await open();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail!).jobs).toEqual(["j2"]);
    // 全部受け取った：外れる（記録は残る）
    await env.DB.prepare("UPDATE jobs SET status = 'succeeded' WHERE id = 'j2'").run();
    await sweepAttention(env);
    expect(await open()).toHaveLength(0);
    const r = await env.DB.prepare("SELECT resolved_at, resolved_reason FROM operations WHERE kind = 'job'").first<any>();
    expect(r.resolved_at).toBeGreaterThan(0);
    expect(r.resolved_reason).toContain("受け取りました");
  });

  it("古い「受け取らない」の重複は、待っているジョブがあれば新しい行へ束ねる", async () => {
    const repoId = await registerRepo();
    await env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES ('run1', ?, ?, 99, 'w.yml', 'w', 'push', 's', 'queued', 1, 1)").bind(OWNER, repoId).run();
    const reason = "ラベル macos の Runner が 30 分以上受け取っていません";
    for (const id of ["k1", "k2", "k3"]) {
      await env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, created_at, updated_at) VALUES (?, ?, 'run1', ?, 'j', 'j', '[\"macos\"]', '{}', 'queued', 1, 1)").bind(id, OWNER, repoId).run();
      // 束ねる前の書き方（1 ジョブ 1 行・detail なし）
      await env.DB.prepare("INSERT INTO operations (owner_id, repo_id, run_id, job_id, kind, stage, status, reason, needs_human, created_at) VALUES (?, ?, 'run1', ?, 'job', 'no_runner', 'retry', ?, 1, 1)").bind(OWNER, repoId, id, reason).run();
    }
    await sweepAttention(env);
    const rows = await open();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail!).jobs.sort()).toEqual(["k1", "k2", "k3"]);
  });
});

describe("要対応：自動で外す", () => {
  it("PR が閉じたら、そのリポジトリ・PR の失敗を外す（理由の文にしか番号が無い古い記録も）", async () => {
    await registerRepo();
    const old = { owner_id: OWNER, kind: "github", stage: "merge_pr", status: "failed" as const, needs_human: true };
    await recordOperation(env, { ...old, reason: "acme/widget. の PR #12「題」のマージを止めました", detail: { repo: "acme/widget.", code: "merge_conflict" } });
    await recordOperation(env, { ...old, reason: "PR #125 は下書きです", detail: { repo: "acme/widget", code: "pr_draft" } });
    await recordOperation(env, { ...old, reason: "x", detail: { repo: "acme/widget", code: "not_mergeable", pr_number: 12 } });
    const res = await webhook("pull_request", { action: "closed", repository: { full_name: REPO }, sender: { login: "bob" }, pull_request: { number: 12, merged: true, head: { sha: sha("h"), ref: "f" }, base: { ref: "main" } } });
    expect(res.status).toBeLessThan(300);
    const rows = await open();
    expect(rows.map((r) => r.reason)).toEqual(["PR #125 は下書きです"]);
  });

  it("後で GitHub の操作が成功したら、同じ PR の失敗と同じリポジトリの「App が入っていない」を外す", async () => {
    const base = { owner_id: OWNER, kind: "github", stage: "start", status: "failed" as const, needs_human: true };
    await recordOperation(env, { ...base, reason: "GitHub App が a/b にインストールされていません", detail: { repo: "a/b", code: "github_error" } });
    await recordOperation(env, { ...base, reason: "PR #3 は下書きです", detail: { repo: "a/b", code: "pr_draft", pr_number: 3 } });
    await recordOperation(env, { ...base, reason: "PR #4 は下書きです", detail: { repo: "a/b", code: "pr_draft", pr_number: 4 } });
    await recordOperation(env, { ...base, reason: "GitHub App が c/d にインストールされていません", detail: { repo: "c/d", code: "github_error" } });
    expect(await resolveAfterGitHubSuccess(env, OWNER, "A/B.", 3, "merge_pr")).toBe(2);
    expect((await open()).map((r) => r.reason)).toEqual(["PR #4 は下書きです", "GitHub App が c/d にインストールされていません"]);
  });

  it("定義を読めたら、そのリポジトリの読み込みの失敗を外す", async () => {
    const repoId = await registerRepo();
    await recordOperation(env, { owner_id: OWNER, repo_id: repoId, kind: "event", stage: "fetch_definitions", status: "failed", reason: "GitHub App が acme/widget にインストールされていません", needs_human: true });
    await recordOperation(env, { owner_id: OWNER, repo_id: repoId, kind: "event", stage: "fetch_definitions", status: "failed", reason: "GitHub App が acme/widget にインストールされていません", needs_human: true });
    const rows = await open();
    expect(rows).toHaveLength(1); // 束ねている
    expect(await resolveAfterFetchSuccess(env, OWNER, repoId)).toBe(1);
    expect(await open()).toHaveLength(0);
  });

  it("登録していないリポジトリの PR が閉じても、その PR の失敗を外す", async () => {
    await registerRepo();
    await recordOperation(env, { owner_id: OWNER, kind: "github", stage: "merge_pr", status: "failed", reason: "PR #7 は下書きです", needs_human: true, detail: { repo: "other/x", code: "pr_draft", pr_number: 7 } });
    expect(await resolveClosedPull(env, "other/x", 7, false)).toBe(1);
  });
});

describe("要対応：手で外す・戻す", () => {
  it("max_id 以下をまとめて外し（除く物を指定）、戻せる", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      await recordOperation(env, { owner_id: OWNER, kind: "run", stage: "definition", status: "failed", reason: `誤り ${i}`, needs_human: true });
      ids.push((await env.DB.prepare("SELECT MAX(id) AS m FROM operations").first<{ m: number }>())!.m);
    }
    await recordOperation(env, { owner_id: OWNER, kind: "job", stage: "no_runner", status: "retry", reason: "r", needs_human: true });
    const dry = await resolveOperations(env, OWNER, { max_id: ids[4]!, except_ids: [ids[1]!], reason: "整理", dry_run: true });
    expect(dry).toEqual({ matched: 4, resolved: 0 });
    expect(await openAttentionCount(env, OWNER)).toBe(6);
    const r = await resolveOperations(env, OWNER, { max_id: ids[4]! + 10, except_ids: [ids[1]!], except_kinds: ["job"], reason: "整理" });
    expect(r.resolved).toBe(4);
    expect(await openAttentionCount(env, OWNER)).toBe(2);
    expect(await reopenOperations(env, OWNER, [ids[0]!])).toBe(1);
    expect(await openAttentionCount(env, OWNER)).toBe(3);
    // 別の owner の物は外せない
    expect((await resolveOperations(env, "someone", { ids: [ids[0]!], reason: "x" })).resolved).toBe(0);
  });
});

describe("案件（最初の画面のカード）", () => {
  let repoId: string;
  const now = Date.now();
  beforeEach(async () => {
    repoId = await registerRepo();
  });

  async function addWorkflow(file: string, name: string, on: Record<string, unknown>) {
    await env.DB.prepare("INSERT INTO workflows (id, owner_id, repo_id, file, commit_sha, name, definition, updated_at) VALUES (?, ?, ?, ?, 's', ?, ?, 1)")
      .bind(`wf-${file}`, OWNER, repoId, file, name, JSON.stringify({ name, on, jobs: {} }))
      .run();
  }
  async function addRun(id: string, file: string, s: string, status: string, conclusion: string | null, created: number, branch = "main") {
    await env.DB.prepare(
      "INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, branch, sha, status, conclusion, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'push', ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, OWNER, repoId, Math.floor(Math.random() * 1e9), file, file, branch, s, status, conclusion, created, created + 60_000)
      .run();
  }
  const stateOf = (c: { stages: { key: string; state: string }[] }) => Object.fromEntries(c.stages.map((s) => [s.key, s.state]));

  it("push → PR → マージの Webhook で 1 件の案件になり、公開・TestFlight の定義が無ければ対象外", async () => {
    await webhook("push", { ref: "refs/heads/feat/a", after: sha("p1"), repository: { full_name: REPO }, sender: { login: "alice" }, pusher: { name: "alice" }, commits: [] });
    let cases = await listCases(env, OWNER);
    expect(cases).toHaveLength(1);
    expect(stateOf(cases[0]!)).toEqual({ push: "done", pr: "waiting", merge: "waiting", deploy: "na", testflight: "na" });
    await webhook("pull_request", { action: "opened", repository: { full_name: REPO }, sender: { login: "bob" }, pull_request: { number: 9, title: "機能 A", head: { sha: sha("p1"), ref: "feat/a" }, base: { ref: "main" } } });
    cases = await listCases(env, OWNER);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.pr_number).toBe(9);
    expect(cases[0]!.title).toBe("機能 A");
    await webhook("pull_request", { action: "closed", repository: { full_name: REPO }, sender: { login: "bob" }, pull_request: { number: 9, merged: true, merge_commit_sha: sha("m1"), head: { sha: sha("p1"), ref: "feat/a" }, base: { ref: "main" } } });
    cases = await listCases(env, OWNER);
    expect(cases[0]!.state).toBe("merged");
    expect(cases[0]!.finished).toBe(true);
    expect(stateOf(cases[0]!)).toEqual({ push: "done", pr: "done", merge: "done", deploy: "na", testflight: "na" });
  });

  it("既定の枝への push は案件にしない", async () => {
    await noteCaseFromPush(env, { id: repoId, owner_id: OWNER, default_branch: "main" }, "main", sha("x"));
    expect(await listCases(env, OWNER)).toHaveLength(0);
  });

  it("PR の検査・マージ後の公開・手動の TestFlight の状態を組み立て、実行中・失敗の順に並べる", async () => {
    await addWorkflow("check.yml", "check", { pull_request: {} });
    await addWorkflow("deploy.yml", "deploy", { push: { branches: ["main"] } });
    await addWorkflow("testflight.yml", "testflight", { manual: {} });
    const repo = { id: repoId, owner_id: OWNER };
    // 案件 A：検査が実行中
    await noteCaseFromPull(env, repo, "opened", { number: 1, title: "A", head: { sha: sha("a"), ref: "a" } }, now - H);
    await addRun("ra", "check.yml", sha("a"), "running", null, now - 10 * 60_000);
    // 案件 B：マージ済み。公開は成功、TestFlight はマージ後の手動の実行が失敗
    await noteCaseFromPull(env, repo, "closed", { number: 2, title: "B", merged: true, merge_commit_sha: sha("mb"), head: { sha: sha("b"), ref: "b" } }, now - 2 * H);
    await addRun("rb1", "deploy.yml", sha("mb"), "completed", "success", now - 2 * H + 60_000);
    await addRun("rb2", "testflight.yml", sha("other"), "completed", "failure", now - H);
    // 案件 C：マージ済みで 4 日前（マージ後の実行を見る 3 日より前）。公開は push で動く定義だが動かなかった、TestFlight も 24 時間動かさなかった → 対象外で終わり・履歴へ
    await noteCaseFromPull(env, repo, "closed", { number: 3, title: "C", merged: true, merge_commit_sha: sha("mc"), head: { sha: sha("c"), ref: "c" } }, now - 4 * 86_400_000);
    const cases = await listCases(env, OWNER, { now });
    expect(cases.map((c) => c.pr_number)).toEqual([1, 2]);
    cases.reverse();
    expect(stateOf(cases[0]!)).toEqual({ push: "done", pr: "done", merge: "done", deploy: "done", testflight: "failed" });
    expect(cases[0]!.stages.find((s) => s.key === "testflight")!.reason).toContain("原因を自動で特定できませんでした");
    expect(stateOf(cases[1]!)).toEqual({ push: "done", pr: "running", merge: "waiting", deploy: "waiting", testflight: "waiting" });
    expect(cases[1]!.stages.find((s) => s.key === "pr")!.started_at).toBe(now - 10 * 60_000);
    const all = await listCases(env, OWNER, { now, includeArchived: true });
    const c = all.find((x) => x.pr_number === 3)!;
    expect(c.archived).toBe(true);
    expect(stateOf(c)).toEqual({ push: "done", pr: "done", merge: "done", deploy: "na", testflight: "na" });
    expect(now - c.updated_at).toBeGreaterThan(ARCHIVE_AFTER_MS);
  });

  describe("公開が失敗した後", () => {
    const m = now - 2 * H;
    beforeEach(async () => {
      await addWorkflow("deploy.yml", "deploy", { push: { branches: ["main"] } });
      await noteCaseFromPull(env, { id: repoId, owner_id: OWNER }, "closed", { number: 7, title: "F", merged: true, merge_commit_sha: sha("mf"), head: { sha: sha("f"), ref: "f" } }, m);
      await addRun("f1", "deploy.yml", sha("mf"), "completed", "failure", m + 60_000);
    });
    const later = async (id: string, status: string, conclusion: string | null, min: number, event = "manual") => {
      await addRun(id, "deploy.yml", sha("newer"), status, conclusion, m + min * 60_000);
      await env.DB.prepare("UPDATE runs SET event = ? WHERE id = ?").bind(event, id).run();
    };
    const deploy = async () => {
      const c = (await listCases(env, OWNER, { now }))[0]!;
      return { c, s: c.stages.find((x) => x.key === "deploy")! };
    };

    it("やり直しが待ち・実行中なら、カードを失敗のまま残さない", async () => {
      await later("f2", "queued", null, 10);
      let r = await deploy();
      expect(r.s).toMatchObject({ state: "running", queued: true, run_id: "f2", related_run_ids: ["f1"] });
      expect(caseRank(r.c)).toBe(2);
      expect(r.c.updated_at).toBeGreaterThanOrEqual(m + 10 * 60_000);
      await env.DB.prepare("UPDATE runs SET status = 'running' WHERE id = 'f2'").run();
      r = await deploy();
      expect(r.s.queued).toBeUndefined();
      expect(caseRank(r.c)).toBe(0);
    });

    it("やり直しも失敗したら、その新しい失敗を出す。別の変更の失敗には替えない", async () => {
      await later("other", "completed", "failure", 5, "push");
      expect((await deploy()).s).toMatchObject({ state: "failed", run_id: "f1" });
      await later("f2", "completed", "failure", 10);
      const r = await deploy();
      expect(r.s).toMatchObject({ state: "failed", run_id: "f2" });
      expect(caseRank(r.c)).toBe(1);
    });

    it("後の公開が成功していれば済にし、解消した時刻を書く。同じコミットのやり直しは、ただの済", async () => {
      await later("f2", "completed", "success", 10, "push");
      await later("f3", "completed", "failure", 20, "push");
      const r = await deploy();
      expect(r.s).toMatchObject({ state: "done", run_id: "f2" });
      expect(r.s.reason).toMatch(/ に失敗し、.+ の公開で解消しました$/);
      expect(r.c.finished).toBe(true);
      await env.DB.prepare("UPDATE runs SET sha = ? WHERE id = 'f2'").bind(sha("mf")).run();
      expect((await deploy()).s).toMatchObject({ state: "done", run_id: "f2", related_run_ids: ["f1"] });
    });

    it("新しい実行に置き換わって取り消された後、代わりの実行が失敗したら、その失敗を出す", async () => {
      await env.DB.prepare("UPDATE runs SET conclusion = 'cancelled' WHERE id = 'f1'").run();
      await later("f2", "completed", "failure", 10, "push");
      const r = await deploy();
      expect(r.s).toMatchObject({ state: "failed", run_id: "f2" });
      expect(r.s.reason).not.toContain("取り消されました");
    });

    it("実行中の段の経過時間は、順番待ちの後に始まった時刻から数える", async () => {
      await later("f2", "running", null, 10);
      await env.DB.prepare("INSERT INTO jobs (id, run_id, repo_id, owner_id, job_key, name, needs, runs_on, spec, status, attempt, created_at, updated_at, claimed_at) VALUES ('j', 'f2', ?, ?, 'd', 'd', '[]', '[]', '{}', 'claimed', 1, 1, 1, ?)").bind(repoId, OWNER, m + 30 * 60_000).run();
      expect((await deploy()).s).toMatchObject({ state: "running", run_id: "f2", started_at: m + 30 * 60_000 });
    });

    it("見送り（送るジョブが動かなかった実行）では、解消にしない", async () => {
      await later("f2", "completed", "success", 10);
      await env.DB.prepare("INSERT INTO jobs (id, run_id, repo_id, owner_id, job_key, name, needs, runs_on, spec, status, attempt, created_at, updated_at) VALUES ('j', 'f2', ?, ?, 'd', 'd', '[]', '[]', '{}', 'skipped', 1, 1, 1)").bind(repoId, OWNER).run();
      expect((await deploy()).s).toMatchObject({ state: "failed", run_id: "f1" });
    });
  });

  it("マージが止まった（要対応がある）PR は、マージの段を失敗にし理由を出す", async () => {
    await noteCaseFromPull(env, { id: repoId, owner_id: OWNER }, "opened", { number: 4, title: "D", head: { sha: sha("d"), ref: "d" } });
    await recordOperation(env, { owner_id: OWNER, kind: "github", stage: "merge_pr", status: "failed", reason: "PR #4 は main と衝突しています", needs_human: true, detail: { repo: REPO, code: "merge_conflict", pr_number: 4 } });
    const [c] = await listCases(env, OWNER);
    const m = c!.stages.find((s) => s.key === "merge")!;
    expect(m.state).toBe("failed");
    expect(m.reason).toContain("衝突");
  });

  it("マージせずに閉じた案件は終わり扱い（マージ以降は対象外）", async () => {
    await noteCaseFromPull(env, { id: repoId, owner_id: OWNER }, "closed", { number: 5, merged: false, head: { sha: sha("e"), ref: "e" } });
    const [c] = await listCases(env, OWNER);
    expect(c!.state).toBe("closed");
    expect(c!.finished).toBe(true);
    expect(stateOf(c!).merge).toBe("na");
  });
});
