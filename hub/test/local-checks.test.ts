/**
 * 検査は手元で行う（docs/DESIGN.md「検査は手元で行う」）。
 * 既存の試験は LOCAL_CHECKS="0"（vitest.config.ts）で今まで通りの動きを確かめ、ここではオンの動きを確かめる
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSchedules } from "../src/scheduled";
import { isUnnamedPush, localChecksEnabled, namedBranchFiles, needsNamedBranchCheck, skipEventForLocalChecks } from "../src/runs";
import { admin, commit, coordinatorStub, mock, pullRequest, push, registerRepo, REPO, runs, sha, webhook } from "./helpers";

/** すべての push で動く検査（枝の指定が無い） */
const CHECK = `on:
  push: {}
jobs:
  test:
    runs-on: linux
    steps: [{ run: npm test }]
`;
/** PR の検査 */
const PR_CHECK = `on:
  pull_request: { branches: [main] }
jobs:
  test:
    runs-on: linux
    steps: [{ run: npm test }]
`;
/** main を名指しした公開（手動・定期・タグ・ブランチの削除でも動く） */
const DEPLOY = `on:
  push: { branches: [main], tags: ["v*"] }
  manual: {}
  schedule: ["0 3 * * *"]
  delete: {}
jobs:
  deploy:
    runs-on: linux
    steps: [{ run: npm run deploy }]
`;
/** paths で絞った main の公開（db-migrate など） */
const MIGRATE = `on:
  push: { branches: [main], paths: ["migrations/**"] }
jobs:
  migrate:
    runs-on: linux
    steps: [{ run: npm run migrate }]
`;
/** 下書きの枝を名指ししたプレビュー（RhetoricISM の preview-home.yml と同じ形） */
const PREVIEW = `on:
  push: { branches: ["site-draft/loverhetoric/**"] }
jobs:
  preview:
    runs-on: linux
    steps: [{ run: npm run preview }]
`;
const DRAFT = "site-draft/loverhetoric/ai-20261208-1200";
const ALL = { ".upbeater/check.yml": CHECK, ".upbeater/pr-check.yml": PR_CHECK, ".upbeater/deploy.yml": DEPLOY, ".upbeater/db-migrate.yml": MIGRATE };

const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
/** 実行に伴って書かれる表の行数（検査を止めた時に増えてはいけない物） */
const runRows = async () => ({ runs: await count("runs"), jobs: await count("jobs"), check_updates: await count("check_updates"), check_runs: await count("check_runs"), operations: await count("operations") });

describe("検査は手元で行う：設定", () => {
  it("既定はオンで、0・false・off だけがオフ", () => {
    expect(localChecksEnabled({})).toBe(true);
    expect(localChecksEnabled({ LOCAL_CHECKS: "" })).toBe(true);
    expect(localChecksEnabled({ LOCAL_CHECKS: "1" })).toBe(true);
    for (const v of ["0", "false", "OFF", " off "]) expect(localChecksEnabled({ LOCAL_CHECKS: v })).toBe(false);
  });

  it("PR と既定の枝以外への push だけを止め、タグ・手動・定期・削除・既定の枝への push は止めない", () => {
    const repo = { default_branch: "main" };
    const on = {};
    expect(skipEventForLocalChecks(on, repo, { kind: "pull_request", branch: "main" })).toBe(true);
    expect(skipEventForLocalChecks(on, repo, { kind: "push", branch: "feature" })).toBe(true);
    expect(skipEventForLocalChecks(on, repo, { kind: "push", branch: "main" })).toBe(false);
    expect(skipEventForLocalChecks(on, repo, { kind: "push", branch: null, tag: "v1.0.0" })).toBe(false);
    for (const kind of ["manual", "schedule", "delete"] as const) expect(skipEventForLocalChecks(on, repo, { kind, branch: "feature" })).toBe(false);
    // 設定オフでは何も止めない
    expect(skipEventForLocalChecks({ LOCAL_CHECKS: "0" }, repo, { kind: "pull_request", branch: "main" })).toBe(false);
    expect(skipEventForLocalChecks({ LOCAL_CHECKS: "0" }, repo, { kind: "push", branch: "feature" })).toBe(false);
  });

  it("枝の指定の無い push の判定は on で行う（名前では分けない）", () => {
    expect(isUnnamedPush({ on: { push: {} } })).toBe(true);
    expect(isUnnamedPush({ on: { push: { branches: [] } } })).toBe(true);
    expect(isUnnamedPush({ on: { push: { paths: ["src/**"] } } })).toBe(true);
    expect(isUnnamedPush({ on: { push: { branches: ["main"] } } })).toBe(false);
    expect(isUnnamedPush({ on: { push: { branches: ["**"] } } })).toBe(false);
    expect(isUnnamedPush({ on: { pull_request: {} } })).toBe(false);
    expect(isUnnamedPush({ on: { manual: {} } })).toBe(false);
  });
});

describe("検査は手元で行う：枝の名指し", () => {
  it("型（**）の一致・! の除外を含めて名指しを判定し、枝の指定の無い定義・tags だけの定義は含めない", () => {
    const defs = [
      { file: "preview.yml", on: { push: { branches: ["site-draft/loverhetoric/**", "!site-draft/loverhetoric/old/**"] } } },
      { file: "deploy.yml", on: { push: { branches: ["main"] } } },
      { file: "check.yml", on: { push: {} } },
      { file: "paths.yml", on: { push: { paths: ["src/**"] } } },
      { file: "tags.yml", on: { push: { tags: ["v*"] } } },
      { file: "pr.yml", on: { pull_request: {} } },
      { file: "all.yml", on: { push: { branches: ["**"] } } },
    ];
    expect(namedBranchFiles(defs, DRAFT)).toEqual(["preview.yml", "all.yml"]);
    expect(namedBranchFiles(defs, "site-draft/loverhetoric/main")).toEqual(["preview.yml", "all.yml"]);
    expect(namedBranchFiles(defs, "site-draft/loverhetoric/old/x")).toEqual(["all.yml"]);
    expect(namedBranchFiles(defs, "feature")).toEqual(["all.yml"]);
    expect(namedBranchFiles(defs.slice(0, 6), "feature")).toEqual([]);
  });

  it("名指しを確かめるのは、オンの時の既定の枝以外への push だけ", () => {
    const repo = { default_branch: "main" };
    expect(needsNamedBranchCheck({}, repo, { kind: "push", branch: DRAFT })).toBe(true);
    expect(needsNamedBranchCheck({}, repo, { kind: "push", branch: "main" })).toBe(false);
    expect(needsNamedBranchCheck({}, repo, { kind: "push", branch: null, tag: "v1" })).toBe(false);
    expect(needsNamedBranchCheck({}, repo, { kind: "pull_request", branch: "main" })).toBe(false);
    expect(needsNamedBranchCheck({ LOCAL_CHECKS: "0" }, repo, { kind: "push", branch: DRAFT })).toBe(false);
  });
});

describe("検査は手元で行う：オンの動き", () => {
  beforeEach(() => {
    env.LOCAL_CHECKS = "1";
  });
  afterEach(() => {
    env.LOCAL_CHECKS = "0";
  });

  it("PR では実行を作らず、実行に伴う表（runs・jobs・check_updates・check_runs・operations）にも書かない", async () => {
    await registerRepo();
    await commit("pr", ALL, { branch: null });
    const before = await runRows();
    const r = await webhook("pull_request", pullRequest(sha("pr")));
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ ignored: "local_checks" });
    expect(await runRows()).toEqual(before);
    // 重複防止の記録は残す（持ち主の書き直しはしない）
    expect(await env.DB.prepare("SELECT owner_id FROM webhook_deliveries WHERE event = 'pull_request'").first()).toEqual({ owner_id: "" });
  });

  it("既定の枝以外への push では実行を作らない", async () => {
    await registerRepo();
    const s = await commit("feat", ALL, { branch: "feature" });
    const before = await runRows();
    const r = await webhook("push", push(s, { branch: "feature" }));
    expect(await r.json()).toMatchObject({ ignored: "local_checks" });
    expect(await runRows()).toEqual(before);
  });

  it("既定の枝の写しでその枝を名指しした定義だけ、既定の枝以外への push で実行を作る（PR は作らない）", async () => {
    await registerRepo();
    const files = { ...ALL, ".upbeater/preview-home.yml": PREVIEW };
    // 既定の枝への push で写しを作る（main を名指しした公開だけが動く）
    await webhook("push", push(await commit("main", files), { files: ["README.md"] }));
    expect((await runs()).map((x) => x.workflow_file)).toEqual([".upbeater/deploy.yml"]);

    const s = await commit("draft", files, { branch: DRAFT });
    const r = await webhook("push", push(s, { branch: DRAFT, files: ["index.html"] }));
    expect(r.status).toBe(202);
    const draft = (await runs()).filter((x) => x.branch === DRAFT);
    expect(draft.map((x) => `${x.event}:${x.workflow_file}`)).toEqual(["push:.upbeater/preview-home.yml"]);

    // PR は今まで通り作らない
    const before = await runRows();
    await commit("pr", files, { branch: null });
    expect(await (await webhook("pull_request", pullRequest(sha("pr")))).json()).toMatchObject({ ignored: "local_checks" });
    expect(await runRows()).toEqual(before);
  });

  it("名指しの無い枝への push は、写しを読むだけで実行も記録も作らない", async () => {
    await registerRepo();
    const files = { ...ALL, ".upbeater/preview-home.yml": PREVIEW };
    await webhook("push", push(await commit("main", files), { files: ["README.md"] }));
    const before = await runRows();
    const deliveries = await count("webhook_deliveries");
    const s = await commit("feat", files, { branch: "feature" });
    expect(await (await webhook("push", push(s, { branch: "feature" }))).json()).toMatchObject({ ignored: "local_checks" });
    expect(await runRows()).toEqual(before);
    expect(await count("webhook_deliveries")).toBe(deliveries + 1);
  });

  it("枝の中で定義を書き換えて名指しを足しても、写しに無い定義は動かず、枝の定義の誤りも知らせない", async () => {
    await registerRepo();
    await webhook("push", push(await commit("main", { ...ALL, ".upbeater/preview-home.yml": PREVIEW }), { files: ["README.md"] }));
    const deployAll = DEPLOY.replace("branches: [main]", 'branches: ["**"]');
    const s = await commit("draft", { ...ALL, ".upbeater/deploy.yml": deployAll, ".upbeater/evil.yml": deployAll, ".upbeater/preview-home.yml": PREVIEW, ".upbeater/broken.yml": "on: [" }, { branch: DRAFT });
    await webhook("push", push(s, { branch: DRAFT }));
    const draft = (await runs()).filter((x) => x.branch === DRAFT);
    expect(draft.map((x) => x.workflow_file)).toEqual([".upbeater/preview-home.yml"]);
  });

  it("写しに名指しがあっても、枝のコミットの定義で名指しが外れていれば動かさない", async () => {
    await registerRepo();
    await webhook("push", push(await commit("main", { ".upbeater/preview-home.yml": PREVIEW }), { files: ["README.md"] }));
    const s = await commit("draft", { ".upbeater/preview-home.yml": PREVIEW.replace("site-draft/loverhetoric/**", "main") }, { branch: DRAFT });
    await webhook("push", push(s, { branch: DRAFT }));
    expect((await runs()).filter((x) => x.branch === DRAFT)).toHaveLength(0);
  });

  it("公開の前から待ち行列に残っていた名指しの無い枝の push も、実行を作らずに終える", async () => {
    const id = await registerRepo();
    await commit("feat", ALL, { branch: "feature" });
    const res = await coordinatorStub(id).fetch("https://coordinator/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo_id: id, event: { kind: "push", ref: "refs/heads/feature", branch: "feature", sha: sha("feat"), actor: "bob", isFork: false }, useDefaultBranch: false }),
    });
    expect(await res.json()).toMatchObject({ status: "skipped" });
    expect(await runRows()).toEqual({ runs: 0, jobs: 0, check_updates: 0, check_runs: 0, operations: 0 });
  });

  it("既定の枝への push では、枝の指定の無い定義だけを動かさず、main を名指しした公開は動く", async () => {
    await registerRepo();
    const s = await commit("main", ALL);
    const r = await webhook("push", push(s, { files: ["migrations/0001.sql"] }));
    expect(r.status).toBe(202);
    expect((await runs()).map((x) => x.workflow_file).sort()).toEqual([".upbeater/db-migrate.yml", ".upbeater/deploy.yml"]);
    // 定義の写しは全部そろえる（定期実行・手動実行のため）
    expect(await count("workflows")).toBe(4);
    expect((await env.DB.prepare("SELECT last_seen_sha FROM repos").first<{ last_seen_sha: string }>())!.last_seen_sha).toBe(s);
  });

  it("paths の絞り込みは今まで通り効く（関係の無い変更では db-migrate は動かない）", async () => {
    await registerRepo();
    const s = await commit("main2", ALL);
    await webhook("push", push(s, { files: ["README.md"] }));
    expect((await runs()).map((x) => x.workflow_file)).toEqual([".upbeater/deploy.yml"]);
  });

  it("タグの push・手動・定期・ブランチの削除は今まで通り動く", async () => {
    await registerRepo();
    const s = await commit("main", ALL);
    await webhook("push", push(s, { files: ["README.md"] }));
    expect(await runs()).toHaveLength(1);

    // タグ
    await mock("commit", { repo: REPO, branch: null, sha: sha("tag"), files: ALL });
    await webhook("push", { ...push(sha("tag")), ref: "refs/tags/v1.0.0" });
    // 手動
    expect((await admin("POST", "/v1/admin/runs", { owner_id: "owner1", repo: REPO, workflow: ".upbeater/deploy.yml" })).status).toBe(201);
    // 定期
    const t = Date.UTC(2099, 0, 1, 3, 0, 30);
    await env.DB.prepare("UPDATE schedules SET last_due = 0").run();
    expect(await runSchedules(env, t)).toBe(1);
    // ブランチの削除
    await webhook("delete", { ref: "feature", ref_type: "branch", repository: { full_name: REPO }, sender: { login: "alice" } });

    const byEvent = (await runs()).map((x) => `${x.event}:${x.workflow_file}`);
    expect(byEvent).toEqual(["push:.upbeater/deploy.yml", "push:.upbeater/deploy.yml", "manual:.upbeater/deploy.yml", "schedule:.upbeater/deploy.yml", "delete:.upbeater/deploy.yml"]);
    expect((await runs())[1]).toMatchObject({ ref: "refs/tags/v1.0.0" });
  });

  it("案件カードの記録と、マージの完了通知は残す", async () => {
    await registerRepo();
    await commit("pr", ALL, { branch: null });
    const pr = (action: string, extra: object = {}) => ({
      action,
      number: 12,
      repository: { full_name: REPO },
      sender: { login: "bob" },
      pull_request: { number: 12, title: "機能を足す", head: { sha: sha("pr"), ref: "feature", repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } }, ...extra },
    });
    await webhook("pull_request", pr("opened"));
    expect(await env.DB.prepare("SELECT pr_number, state FROM cases").first()).toEqual({ pr_number: 12, state: "open" });
    expect(await runs()).toHaveLength(0);

    await webhook("pull_request", pr("closed", { merged: true, merge_commit_sha: sha("m") }));
    expect(await env.DB.prepare("SELECT state FROM cases").first()).toEqual({ state: "merged" });
    expect(await env.DB.prepare("SELECT kind, title FROM notify_events").first()).toEqual({ kind: "merge", title: "PR #12 機能を足す" });
  });

  it("公開の前から待ち行列に残っていた PR のイベントも、実行を作らずに終える", async () => {
    const id = await registerRepo();
    await commit("pr", ALL, { branch: null });
    const res = await coordinatorStub(id).fetch("https://coordinator/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo_id: id, event: { kind: "pull_request", ref: "refs/pull/feature", branch: "main", sha: sha("pr"), actor: "bob", isFork: false }, useDefaultBranch: false }),
    });
    expect(await res.json()).toMatchObject({ status: "skipped" });
    expect(await runRows()).toEqual({ runs: 0, jobs: 0, check_updates: 0, check_runs: 0, operations: 0 });
  });
});

describe("検査は手元で行う：オフの時は今まで通り", () => {
  it("PR・枝の push・枝の指定の無い定義も動く", async () => {
    expect(env.LOCAL_CHECKS).toBe("0");
    await registerRepo();
    await commit("pr", ALL, { branch: null });
    await webhook("pull_request", pullRequest(sha("pr")));
    const s = await commit("main", ALL);
    await webhook("push", push(s, { files: ["README.md"] }));
    expect((await runs()).map((x) => `${x.event}:${x.workflow_file}`).sort()).toEqual(["pull_request:.upbeater/pr-check.yml", "push:.upbeater/check.yml", "push:.upbeater/deploy.yml"]);
  });
});
