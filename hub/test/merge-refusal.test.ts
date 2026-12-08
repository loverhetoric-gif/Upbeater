/**
 * マージを断る時の文面：どの理由でも、次の 4 点を日本語で返す
 *   1. 何を止めたか（リポジトリ名・PR 番号・題名） 2. なぜ止めたか（決まりと、その理由）
 *   3. 今の状態（マージも公開もまだ行われていない） 4. どうすれば進められるか（誰が何をするか）
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { claim, finish, ORIGIN, runCronAt, webhook } from "./helpers";
import { connectWithRepo, mockCall, tool } from "./mcp-helpers";
import { REFUSALS, refusalText } from "../src/refusal";

const REPO = "acme/widget";
const OWNER = "gh:1001";
const TITLE = "中継から人を作る処理を外す";
const files = [{ path: "docs/new.md", content: "新しい文書\n" }];

/** 4 点がそろっているか（「理由：」の中身が状態を言うだけで終わっていないことも見る） */
function expectFourPoints(text: string, n: number, opts: { reasonHas: string[]; nextHas: string[]; stateHas?: string }) {
  expect(text, "1. 何を止めたか").toContain(REPO);
  expect(text).toContain(`PR #${n}`);
  expect(text).toContain(`「${TITLE}」`);
  expect(text).toMatch(/止めました。/);
  const m = /理由：(.+?)現状：(.+?)進め方：(.+)$/s.exec(text);
  expect(m, `理由・現状・進め方の 3 つの見出しがそろっていない：${text}`).not.toBeNull();
  const reason = m![1]!;
  const state = m![2]!;
  const next = m![3]!;
  for (const w of opts.reasonHas) expect(reason, `2. なぜ止めたか に「${w}」`).toContain(w);
  expect(reason.length, "理由が状態を言うだけで終わっていない").toBeGreaterThan(40);
  expect(state, "3. 今の状態").toContain(opts.stateHas ?? "マージも公開もまだ行われていません");
  for (const w of opts.nextHas) expect(next, `4. どうすれば進められるか に「${w}」`).toContain(w);
  expect(next.length).toBeGreaterThan(20);
}

async function setup() {
  const c = await connectWithRepo(REPO);
  await mockCall("seed", { repo: REPO, branch: "main", files: { "src/a.ts": "a", "README.md": "元\n" } });
  return c;
}
async function openPr(t: string, branch: string, extra: Record<string, unknown> = {}) {
  const r = await tool(t, "ship_change", { repo: REPO, branch, title: TITLE, files, merge: false, ...extra });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.result.pr_number as number;
}

describe("merge_pr がマージを断る時の文面（4 点）", () => {
  it("下書き：状態だけでなく、なぜ止める決まりなのかと進め方を返す", async () => {
    const { access: t } = await setup();
    const n = await openPr(t, "feat/draft");
    await mockCall("draft", { repo: REPO, number: n, draft: true });
    const r = await tool(t, "merge_pr", { repo: REPO, number: n });
    expect(r).toMatchObject({ ok: false, code: "pr_draft", needs_human: true });
    expectFourPoints(r.reason, n, { reasonHas: ["下書き", "main に取り込めません", "未完成"], nextHas: ["準備完了", "もう一度マージの承認"] });
    expect(r.details.refusal).toMatchObject({ what: expect.stringContaining(`PR #${n}`), state: expect.stringContaining("まだ行われていません") });
    expect((await mockCall("pulls", { repo: REPO }))[0].merged).toBe(false);
  });

  it("閉じられたPR", async () => {
    const { access: t } = await setup();
    const n = await openPr(t, "feat/closed");
    await mockCall("close", { repo: REPO, number: n });
    const r = await tool(t, "merge_pr", { repo: REPO, number: n });
    expect(r).toMatchObject({ ok: false, code: "pr_closed" });
    expectFourPoints(r.reason, n, { reasonHas: ["閉じられています"], nextHas: ["開き直す", "新しいPR"] });
  });

  it("コンフリクト：衝突しうるファイルを理由に入れ、誰が何をするかを返す", async () => {
    const { access: t } = await setup();
    const n = await openPr(t, "feat/conflict", { files: [{ path: "README.md", content: "こちらの変更\n" }] });
    await mockCall("seed", { repo: REPO, branch: "main", files: { "README.md": "main 側の変更\n" } });
    const r = await tool(t, "merge_pr", { repo: REPO, number: n });
    expect(r).toMatchObject({ ok: false, code: "merge_conflict" });
    expectFourPoints(r.reason, n, { reasonHas: ["コンフリクト", "README.md"], nextHas: ["Claude Code", "push"] });
  });

  it("必須の検査の失敗・保留・レビュー不足", async () => {
    const { access: t } = await setup();
    const n = await openPr(t, "feat/protected");
    await mockCall("protect", { repo: REPO, failing: ["test"], pending: ["lint"] });
    let r = await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "a" });
    expect(r.code).toBe("requirements_not_met");
    expectFourPoints(r.reason, n, { reasonHas: ["検査が失敗", "test", "公開されるのを防ぐ"], nextHas: ["Claude Code", "原因を直して"] });

    await mockCall("protect", { repo: REPO, pending: ["lint"] });
    r = await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "b" });
    expect(r).toMatchObject({ code: "requirements_not_met", retryable: true });
    expectFourPoints(r.reason, n, { reasonHas: ["まだ終わっていません", "lint"], nextHas: ["待ち"] });

    await mockCall("protect", { repo: REPO, reviews: true });
    r = await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "c" });
    expectFourPoints(r.reason, n, { reasonHas: ["ブランチ保護", "レビュー承認"], nextHas: ["持ち主", "レビュー承認"] });
  });

  it("PR が見つからない・リポジトリを読めない・入力が正しくない時も 4 点を返す", async () => {
    const { access: t } = await setup();
    const r = await tool(t, "merge_pr", { repo: REPO, number: 999 });
    expect(r).toMatchObject({ ok: false, code: "pr_not_found" });
    expect(r.reason).toContain("PR #999");
    expect(r.reason).toMatch(/理由：.+現状：.+まだ行われていません.+進め方：.+/s);

    await mockCall("uninstall", { repo: "nobody/unreachable" });
    const u = await tool(t, "merge_pr", { repo: "nobody/unreachable", number: 3 });
    expect(u).toMatchObject({ ok: false, code: "app_not_installed" });
    expect(u.reason).toMatch(/nobody\/unreachable の PR #3 のマージを止めました。理由：.+GitHub App.+現状：.+まだ行われていません.+進め方：.+/s);

    const bad = await tool(t, "merge_pr", { repo: "bad", number: 3 });
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });
    expect(bad.reason).toMatch(/理由：.+現状：.+進め方：.+/s);
  });

  it("ship_change のマージも同じ形で断る（PR は残る）", async () => {
    const { access: t } = await setup();
    await mockCall("protect", { repo: REPO, failing: ["test"] });
    const r = await tool(t, "ship_change", { repo: REPO, branch: "feat/ship", title: TITLE, files });
    expect(r).toMatchObject({ ok: false, code: "requirements_not_met", stage: "merge_pr" });
    expectFourPoints(r.reason, 1, { reasonHas: ["検査が失敗"], nextHas: ["Claude Code"] });
    expect((await mockCall("pulls", { repo: REPO }))[0]).toMatchObject({ state: "open", merged: false });
  });

  it("自動マージの予約を断る（持ち主が有効にしていない）／auto_merge と merge の同時指定", async () => {
    const { access: t } = await setup();
    // 既定は有効（2026-12-08）。持ち主が無効にしたリポジトリで確かめる
    expect((await admin("PUT", "/v1/admin/auto-merge", { owner_id: OWNER, repo: REPO, enabled: false })).status).toBe(200);
    const r = await tool(t, "open_pr", { repo: REPO, head: "feat/x", title: TITLE, auto_merge: true });
    expect(r).toMatchObject({ ok: false, code: "auto_merge_disabled" });
    expect(r.reason).toMatch(/自動マージを止めました。理由：.+持ち主だけが有効に.+現状：.+まだ行われていません.+進め方：持ち主が自動マージを有効に/s);
    const both = await tool(t, "ship_change", { repo: REPO, branch: "feat/y", title: TITLE, files, auto_merge: true, merge: true });
    expect(both).toMatchObject({ ok: false, code: "invalid_input" });
    expect(both.reason).toMatch(/理由：.+現状：.+進め方：.+/s);
  });
});

describe("WORLD ruler. が受け取る理由（/v1/release-merge）", () => {
  it("断りの理由は 4 点の文面のまま、reason に入って返る", async () => {
    const c = await setup();
    const n = await openPr(c.access, "feat/rel");
    await mockCall("draft", { repo: REPO, number: n, draft: true });
    const res = await SELF.fetch(`${ORIGIN}/v1/release-merge`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${c.access}` },
      body: JSON.stringify({ repo: REPO, number: n, request_id: "rel-draft" }),
    });
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ ok: false, code: "pr_draft", needs_human: true });
    expectFourPoints(body.reason, n, { reasonHas: ["下書き"], nextHas: ["準備完了"] });
  });

  it("認証・依頼の形の失敗も、理由と進め方を返す", async () => {
    const post = (headers: Record<string, string>, body: unknown) => SELF.fetch(`${ORIGIN}/v1/release-merge`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const noAuth = (await (await post({}, { repo: REPO, number: 1, request_id: "x" })).json()) as any;
    expect(noAuth.reason).toMatch(/理由：.+現状：.+まだ行われていません.+進め方：.+/s);
    const c = await setup();
    const bad = (await (await post({ authorization: `Bearer ${c.access}` }, { repo: "bad", number: 1, request_id: "x" })).json()) as any;
    expect(bad.reason).toMatch(/理由：.+現状：.+まだ行われていません.+進め方：.+/s);
  });
});

// ───────── 自動マージ（Upbeater 自身がマージを待たせる・止める時） ─────────

async function admin(method: string, path: string, body: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, { method, headers: { authorization: "Bearer test-admin-token", "content-type": "application/json" }, body: JSON.stringify(body) });
}
const CI = "on: pull_request\njobs:\n  t:\n    runs-on: linux\n    steps: [{ run: x }]\n";
async function autoSetup() {
  const c = await connectWithRepo(REPO);
  await admin("PUT", "/v1/admin/auto-merge", { owner_id: OWNER, repo: REPO, enabled: true });
  const { code } = (await (await admin("POST", "/v1/admin/runner-codes", { owner_id: OWNER })).json()) as { code: string };
  const r = await SELF.fetch(`${ORIGIN}/v1/runners/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "r1", labels: ["linux"] }) });
  return { t: c.access, runner: ((await r.json()) as { token: string }).token };
}
const prEvent = (n: number, sha: string) =>
  webhook("pull_request", {
    action: "opened",
    number: n,
    repository: { full_name: REPO },
    sender: { login: "alice" },
    pull_request: { number: n, head: { sha, ref: "feat/x", repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } } },
  });
async function reserve(t: string) {
  const r = await tool(t, "ship_change", { repo: REPO, branch: "feat/x", title: TITLE, files: [{ path: ".upbeater/ci.yml", content: CI }, { path: "docs/new.md", content: "新しい\n" }], auto_merge: true, request_id: "rq-1" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const n = r.result.pr_number as number;
  await prEvent(n, (await mockCall("tree", { repo: REPO, branch: "feat/x" })).sha as string);
  return n;
}
const row = (n: number) => env.DB.prepare("SELECT * FROM auto_merges WHERE pr_number = ?").bind(n).first<any>();

describe("自動マージが止まる・待たされる時の文面（4 点）", () => {
  it("下書き", async () => {
    const { t, runner } = await autoSetup();
    const n = await reserve(t);
    await mockCall("draft", { repo: REPO, number: n, draft: true });
    await finish(runner, (await claim(runner)).body, "success");
    const s = await row(n);
    expect(s).toMatchObject({ status: "waiting", code: "draft", title: TITLE });
    expectFourPoints(s.reason, n, { reasonHas: ["下書き"], nextHas: ["準備完了"], stateHas: "まだ行われていません" });
    expect(s.reason).toContain("自動マージを止めました");
  });

  it("検査の失敗", async () => {
    const { t, runner } = await autoSetup();
    const n = await reserve(t);
    await finish(runner, (await claim(runner)).body, "failure");
    const s = await row(n);
    expect(s.code).toBe("checks_failed");
    expectFourPoints(s.reason, n, { reasonHas: ["検査が失敗しました", "公開されるのを防ぐ"], nextHas: ["Claude Code", "再実行"] });
  });

  it("コンフリクト（予約を止める）", async () => {
    const { t, runner } = await autoSetup();
    await mockCall("seed", { repo: REPO, branch: "main", files: { "docs/new.md": "main 側\n" } });
    const n = await reserve(t);
    await mockCall("seed", { repo: REPO, branch: "main", files: { "docs/new.md": "さらに main 側\n" } });
    await finish(runner, (await claim(runner)).body, "success");
    const s = await row(n);
    expect(s).toMatchObject({ status: "stopped", code: "merge_conflict" });
    expectFourPoints(s.reason, n, { reasonHas: ["コンフリクト", "docs/new.md"], nextHas: ["Claude Code"], stateHas: "予約は止まっています" });
  });

  it("必須の検査の失敗・レビュー不足・持ち主が無効にした", async () => {
    const { t, runner } = await autoSetup();
    await mockCall("protect", { repo: REPO, failing: ["required-x"] });
    const n = await reserve(t);
    await finish(runner, (await claim(runner)).body, "success");
    expectFourPoints((await row(n)).reason, n, { reasonHas: ["必須の", "required-x"], nextHas: ["Claude Code"] });

    await mockCall("protect", { repo: REPO, reviews: true });
    await runCronAt(Date.now() + 2 * 60 * 60_000);
    const s = await row(n);
    expect(s.code).toBe("protection");
    expectFourPoints(s.reason, n, { reasonHas: ["ブランチ保護"], nextHas: ["持ち主"] });

    await admin("PUT", "/v1/admin/auto-merge", { owner_id: OWNER, repo: REPO, enabled: false });
    await runCronAt(Date.now() + 4 * 60 * 60_000);
    const d = await row(n);
    expect(d.code).toBe("disabled");
    expectFourPoints(d.reason, n, { reasonHas: ["無効にされました"], nextHas: ["持ち主"] });
  });
});

describe("文面の部品", () => {
  it("すべての理由に、理由・現状・進め方がある", () => {
    const bodies = [
      REFUSALS.closed(false), REFUSALS.closed(true), REFUSALS.draft(false), REFUSALS.draft(true), REFUSALS.behind("main"), REFUSALS.conflict("main", ["a.ts"]),
      REFUSALS.checksFailed(["t"], true), REFUSALS.checksFailed(["t"], false), REFUSALS.checksPending(["t"]), REFUSALS.protection(), REFUSALS.notMergeable("x"), REFUSALS.unknownMergeability(),
      REFUSALS.notFound(1), REFUSALS.appNotInstalled("a/b"), REFUSALS.invalidInput("x"), REFUSALS.autoMergeDisabled(), REFUSALS.autoMergeOff(), REFUSALS.noRuns(),
      REFUSALS.autoChecksFailed("t"), REFUSALS.github(403, "x"), REFUSALS.githubBusy(),
    ];
    for (const b of bodies) {
      const text = refusalText({ repo: "a/b", number: 1, title: "題" }, b);
      expect(text).toMatch(/^a\/b の PR #1「題」のマージを止めました。理由：.{20,}現状：.*まだ行われていません.*進め方：.{20,}$/s);
    }
  });
  it("長い題名は切り詰める", () => {
    expect(refusalText({ repo: "a/b", number: 1, title: "あ".repeat(100) }, REFUSALS.draft(false))).toContain(`${"あ".repeat(59)}…`);
  });
});
