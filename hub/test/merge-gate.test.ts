/**
 * マージを WORLD ruler. だけに任せるリポジトリ（docs/DESIGN.md）：3 つの口からのマージを理由付きで断り、マージでない部分は今までどおり動く
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatedEntries, mergeGated } from "../src/mergegate";
import { runCronAt, webhook } from "./helpers";
import { connectWithRepo, mockCall, tool } from "./mcp-helpers";

const REPO = "acme/widget";
const MIN = 60_000;
const files = [{ path: "docs/new.md", content: "新しい文書\n" }];
const ALL = "auto_merge,merge_pr,ship_change";

const state = (n: number) => env.DB.prepare("SELECT * FROM auto_merges WHERE pr_number = ?").bind(n).first<any>();
const ops = async (kind: string) => (await env.DB.prepare("SELECT stage, status, needs_human, reason, detail FROM operations WHERE kind = ? ORDER BY id").bind(kind).all<any>()).results;
const prs = () => mockCall("pulls", { repo: REPO });
const event = async (action: string, n: number, draft = false) =>
  webhook("pull_request", {
    action,
    number: n,
    repository: { full_name: REPO },
    sender: { login: "allowed-user" },
    pull_request: {
      number: n,
      title: "試し",
      state: "open",
      draft,
      user: { login: "allowed-user", id: 1 },
      head: { sha: (await mockCall("tree", { repo: REPO, branch: "feat/x" })).sha, ref: "feat/x", repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } },
    },
  });
const open = async (t: string, extra: Record<string, unknown> = {}) => (await tool(t, "ship_change", { repo: REPO, branch: "feat/x", title: "試し", files, merge: false, ...extra })).result.pr_number as number;

beforeEach(() => {
  env.LOCAL_CHECKS = "1";
  env.MERGE_GATE_REPOS = "acme/*";
  env.MERGE_GATE_ENTRIES = ALL;
});
afterEach(() => {
  env.LOCAL_CHECKS = "0";
  env.MERGE_GATE_REPOS = "";
  env.MERGE_GATE_ENTRIES = "";
});

describe("対象と口の決め方", () => {
  it("持ち主の全部・名前・別名で決まり、設定が無ければ断らない", () => {
    const e = (r: string, k = ALL) => ({ MERGE_GATE_REPOS: r, MERGE_GATE_ENTRIES: k });
    expect(mergeGated(e("acme/*"), "merge_pr", "Acme/Widget.")).toBe(true);
    expect(mergeGated(e("acme/*"), "merge_pr", "acme2/widget")).toBe(false);
    expect(mergeGated(e("acme/widget"), "merge_pr", "acme/widget.")).toBe(true);
    expect(mergeGated(e("acme/widget"), "merge_pr", "acme/widget2")).toBe(false);
    expect(mergeGated(e("acme/*", "auto_merge"), "merge_pr", REPO)).toBe(false);
    expect(mergeGated(e("", ALL), "merge_pr", REPO)).toBe(false);
    expect(mergeGated({}, "auto_merge", REPO)).toBe(false);
    expect(gatedEntries(e("acme/*", " auto_merge , ship_change "), REPO)).toEqual(["auto_merge", "ship_change"]);
  });
});

describe("merge_pr・ship_change", () => {
  it("merge_pr は 4 点つきで断り、記録を残す。main を取り込む push もしない", async () => {
    const { access: t } = await connectWithRepo(REPO);
    const n = await open(t);
    const r = await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "m1" });
    expect(r).toMatchObject({ ok: false, stage: "merge_pr", code: "merge_gate", needs_human: false, retryable: false, details: { entry: "merge_pr", pr_number: n } });
    expect(r.reason).toMatch(new RegExp(`${REPO} の PR #${n}「試し」のマージを止めました。理由：.+WORLD ruler\\..+現状：.+まだ行われていません.+進め方：.+report\\.pr`, "s"));
    expect((await prs())[0].merged).toBe(false);
    expect((await ops("github")).at(-1)).toMatchObject({ stage: "merge_pr", status: "failed", needs_human: 0, reason: r.reason });
    // WORLD ruler. がマージした後に同じ依頼で呼び直すと、マージ済みとして終わる
    env.MERGE_GATE_ENTRIES = "";
    await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "m2" });
    env.MERGE_GATE_ENTRIES = ALL;
    expect(await tool(t, "merge_pr", { repo: REPO, number: n, request_id: "m1" })).toMatchObject({ ok: true, result: { merged: true } });
  });

  it("ship_change は PR まで作り、マージだけを断る（PR の番号を返す）", async () => {
    const { access: t } = await connectWithRepo(REPO);
    const r = await tool(t, "ship_change", { repo: REPO, branch: "feat/x", title: "試し", files });
    expect(r).toMatchObject({ ok: false, code: "merge_gate", details: { entry: "ship_change", pr_number: expect.any(Number), pr_url: expect.any(String) } });
    expect(await prs()).toMatchObject([{ number: r.details.pr_number, merged: false }]);
    // マージしない依頼は今までどおり
    expect(await tool(t, "ship_change", { repo: REPO, branch: "feat/y", title: "y", files, merge: false })).toMatchObject({ ok: true });
  });

  it("口を 1 つずつ止められる。止めていない口は今までどおりマージする", async () => {
    const { access: t } = await connectWithRepo(REPO);
    env.MERGE_GATE_ENTRIES = "auto_merge,merge_pr";
    expect((await tool(t, "list_repos")).repos[0].merge_gate).toEqual(["auto_merge", "merge_pr"]);
    expect(await tool(t, "ship_change", { repo: REPO, branch: "feat/x", title: "試し", files })).toMatchObject({ ok: true, result: { merged: true } });
  });

  it("既定のブランチに入らない PR（積み上げの PR）は断らない", async () => {
    const { access: t } = await connectWithRepo(REPO);
    await tool(t, "create_branch", { repo: REPO, branch: "feat/base" });
    expect(await tool(t, "ship_change", { repo: REPO, branch: "feat/x", base: "feat/base", title: "試し", files })).toMatchObject({ ok: true, result: { merged: true } });
  });
});

describe("自動マージ", () => {
  it("auto_merge: true でも PR は作り、予約だけを断って記録を残す", async () => {
    const { access: t } = await connectWithRepo(REPO);
    const r = await tool(t, "ship_change", { repo: REPO, branch: "feat/x", title: "試し", files, auto_merge: true });
    expect(r).toMatchObject({ ok: true, result: { merged: false, auto_merge: { reserved: false, code: "merge_gate", reason: expect.stringContaining("自動マージを止めました") } } });
    expect((await ops("auto_merge")).at(-1)).toMatchObject({ stage: "refused", needs_human: 0 });
    const p = await tool(t, "open_pr", { repo: REPO, head: "feat/x", title: "試し", auto_merge: true });
    expect(p).toMatchObject({ ok: true, result: { auto_merge: { reserved: false } } });
  });

  it("下書きでない PR を、待ち時間を過ぎてもマージせず、断った記録を残す。残っていれば要対応を 1 度だけ出し、マージされたら外れる", async () => {
    const { access: t } = await connectWithRepo(REPO);
    const n = await open(t);
    await event("opened", n);
    expect(await state(n)).toMatchObject({ status: "waiting", code: "merge_gate" });
    expect(await ops("auto_merge")).toMatchObject([{ stage: "waiting", status: "ok", needs_human: 0, reason: expect.stringContaining(`PR #${n}「試し」の自動マージを止めました`) }]);
    const t0 = Date.now();
    await runCronAt(t0 + 45 * MIN);
    expect(await state(n)).toMatchObject({ status: "waiting", code: "merge_gate" });
    await runCronAt(t0 + 65 * MIN);
    await runCronAt(t0 + 130 * MIN);
    expect(await state(n)).toMatchObject({ status: "waiting", code: "merge_gate_left" });
    expect((await prs())[0].merged).toBe(false);
    expect((await ops("auto_merge")).filter((o) => o.needs_human === 1)).toMatchObject([{ reason: expect.stringContaining("どこからもマージされません") }]);
    env.MERGE_GATE_ENTRIES = "auto_merge";
    await tool(t, "merge_pr", { repo: REPO, number: n });
    await runCronAt(t0 + 200 * MIN);
    expect((await state(n)).status).toBe("merged");
    expect((await ops("auto_merge")).at(-1)).toMatchObject({ stage: "merged", status: "ok" });
  });

  it("下書きに戻った PR は知らせず、WORLD ruler. が下書きを外した時は時間を数え直す", async () => {
    const { access: t } = await connectWithRepo(REPO);
    const n = await open(t);
    await event("opened", n);
    await mockCall("draft", { repo: REPO, number: n, draft: true });
    await runCronAt(Date.now() + 65 * MIN);
    expect(await state(n)).toMatchObject({ status: "waiting", code: "merge_gate_draft" });
    await mockCall("draft", { repo: REPO, number: n, draft: false });
    await event("ready_for_review", n);
    expect(await state(n)).toMatchObject({ status: "waiting", code: "merge_gate" });
    expect((await state(n)).next_check_at).toBeGreaterThan(Date.now() + 55 * MIN);
    expect((await ops("auto_merge")).some((o) => o.needs_human === 1)).toBe(false);
  });
});
