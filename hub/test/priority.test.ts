/** 手動の送信・最優先・中断（docs/DESIGN.md「A. 手動の公開・TestFlight」「B. 最優先」） */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sendKind } from "../src/notify";
import { isPreemptible, PREEMPT_REASON } from "../src/preempt";
import { sendTargets } from "../src/send";
import { parseWorkflow } from "../src/workflow";
import { connect, mockCall, tool } from "./mcp-helpers";
import { claim, commit, finish, jobCall, push, runCronAt, webhook } from "./helpers";

const DEPLOY = `name: deploy
on: { push: { branches: [main], paths: [server/**] } }
jobs:
  deploy:
    runs-on: macos
    concurrency: { group: deploy, cancel-in-progress: false }
    steps: [{ name: 試験, run: npm test }, { name: 公開, run: npx wrangler deploy }]
`;
const TF = `name: testflight
on: { schedule: ["*/10 * * * *"], manual: {} }
jobs:
  gate: { runs-on: macos, steps: [{ run: echo 判定 }] }
  iphone:
    needs: gate
    if: needs.gate.result == 'success'
    runs-on: macos
    steps: [{ name: TestFlight へ送る, run: ./send.sh }]
`;
const CHECK = `name: check
on: { manual: {} }
jobs:
  test: { runs-on: macos, steps: [{ run: npm test }] }
`;
const MIGRATE = `name: db-migrate
on: { manual: {} }
jobs:
  migrate: { runs-on: macos, steps: [{ run: ./migrate.sh }] }
`;
const ANY = DEPLOY.replace(", paths: [server/**]", "");
const REPO = "acme/app";
const wf = (text: string, file = ".upbeater/x.yml") => {
  const r = parseWorkflow(file, text);
  if (!r.ok) throw new Error(JSON.stringify(r.problems));
  return r.workflow;
};

async function setup(files: Record<string, string>, repo = REPO) {
  const c = await connect();
  await mockCall("seed", { repo, branch: "main", files, default: true });
  await tool(c.access, "register_repo", { repo });
  const owner = (await env.DB.prepare("SELECT owner_id FROM repos WHERE full_name = ?").bind(repo).first<{ owner_id: string }>())!.owner_id;
  const t = await runnerFor(owner);
  return { c, owner, t };
}
async function runnerFor(owner: string) {
  const { admin, ORIGIN } = await import("./helpers");
  const { SELF } = await import("cloudflare:test");
  const { code } = (await (await admin("POST", "/v1/admin/runner-codes", { owner_id: owner })).json()) as { code: string };
  const r = await SELF.fetch(`${ORIGIN}/v1/runners/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "mac", labels: ["macos"] }) });
  return ((await r.json()) as { token: string }).token;
}
const runRow = (id: string) => env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<any>();
const jobs = async (runId: string) => (await env.DB.prepare("SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at").bind(runId).all<any>()).results;
/** 最優先を押してから時間がたった事にする */
const age = () => env.DB.prepare("UPDATE jobs SET updated_at = updated_at - 60000, spec = json_set(spec, '$.top', json_extract(spec, '$.top') - 60000) WHERE json_extract(spec, '$.top') IS NOT NULL AND status = 'queued'").run();

describe("公開に含める定義", () => {
  it("名前と publish で決め、構造の変更・バックアップ・検査・設定は含めない", () => {
    expect(sendKind(".upbeater/deploy-relay.yml", "deploy-relay")).toBe("deploy");
    expect(sendKind(".upbeater/publish-web.yml", "publish-web")).toBe("deploy");
    expect(sendKind(".upbeater/testflight.yml", "testflight")).toBe("testflight");
    for (const n of ["db-migrate", "db-backup", "check", "testflight-settings", "release-check", "deploy-migrate"]) expect(sendKind(`.upbeater/${n}.yml`, n)).toBeNull();
    expect(sendKind(".upbeater/deploy-hub.yml", "deploy-hub", false)).toBeNull();
    expect(sendKind(".upbeater/hub-local.yml", "hub-local", true)).toBe("deploy");
  });
  it("publish は true・false だけを受け付ける", () => {
    expect(wf(`publish: false\n${DEPLOY}`).publish).toBe(false);
    expect(parseWorkflow("x.yml", `publish: maybe\n${DEPLOY}`).ok).toBe(false);
  });
  it("手動だけの定義は、push で動く公開があれば既定で選ばない。必須の入力がある物は送れない", () => {
    const manual = DEPLOY.replace(/on: .*/, "on: { manual: {} }");
    const needs = DEPLOY.replace(/on: .*/, "on: { manual: { inputs: { target: { required: true } } } }");
    const t = sendTargets([wf(DEPLOY, ".upbeater/deploy-a.yml"), wf(manual, ".upbeater/deploy-b.yml"), wf(needs, ".upbeater/deploy-c.yml")], "main");
    expect(t.map((x) => [x.file, x.default, !!x.blocked])).toEqual([[".upbeater/deploy-a.yml", true, false], [".upbeater/deploy-b.yml", false, false], [".upbeater/deploy-c.yml", false, true]]);
    expect(sendTargets([wf(manual, ".upbeater/deploy-b.yml")], "main")[0]!.default).toBe(true);
  });
});

describe("手動の送信", () => {
  it("on に manual が無くても、paths に合わなくても公開でき、2 回押しても 1 本。run_workflow は今までどおり manual が必要", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    expect(await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/deploy.yml" })).toMatchObject({ ok: false, code: "no_run" });
    const [a, b] = await Promise.all([tool(c.access, "publish_now", { repo: REPO }), tool(c.access, "publish_now", { repo: REPO })]);
    expect([a, b].every((x) => x.ok)).toBe(true);
    expect([a, b].map((x) => x.results[0].status).sort()).toEqual(["already", "created"]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM runs").first<{ n: number }>())!.n).toBe(1);
  });

  it("待ち中の送信を最優先で押すと繰り上げ、古いコミットの待ちは最新に置き換える（最優先は引き継ぐ）", async () => {
    const { c, owner } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    const a = await tool(c.access, "publish_now", { repo: REPO });
    const p = await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    expect(p.results[0]).toMatchObject({ status: "promoted", run: a.results[0].run });
    await commit("newer", { ".upbeater/deploy.yml": DEPLOY }, { repo: REPO });
    const n = await tool(c.access, "publish_now", { repo: REPO });
    expect(n.results[0].status).toBe("replaced");
    expect((await runRow(a.results[0].run_id)).conclusion).toBe("cancelled");
    expect(JSON.parse((await jobs(n.results[0].run_id))[0].spec).top).toBeGreaterThan(0);
    expect(owner).toBeTruthy();
  });

  it("動いている送信は中断せず 2 本目も作らない。最新より古ければ知らせる", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    await tool(c.access, "publish_now", { repo: REPO });
    const running = (await claim(t)).body;
    await commit("newer", { ".upbeater/deploy.yml": DEPLOY }, { repo: REPO });
    const b = await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    expect(b.results[0]).toMatchObject({ status: "already", started: true, behind: true });
    expect((await jobCall(t, running.job.id, running.job_token, "heartbeat")).body.continue).toBe(true);
  });

  it("前回と同じ内容でも送り、そう知らせる。送り判定だけの実行は待ちに数えない", async () => {
    const { c, t } = await setup({ ".upbeater/testflight.yml": TF });
    const a = await tool(c.access, "send_testflight_now", { repo: REPO });
    for (let i = 0; i < 2; i++) await finish(t, (await claim(t)).body);
    expect((await runRow(a.run_id)).conclusion).toBe("success");
    const b = await tool(c.access, "send_testflight_now", { repo: REPO });
    expect(b).toMatchObject({ ok: true, already: false, same_as_last: true });
    expect(b.message).toContain("前回と同じ内容です");
  });

  it("TestFlight の送信が待ち・実行中なら 2 本目を起こさず、同じ実行を返す", async () => {
    const { c } = await setup({ ".upbeater/testflight.yml": TF });
    const a = await tool(c.access, "send_testflight_now", { repo: REPO });
    expect(a).toMatchObject({ ok: true, already: false });
    const b = await tool(c.access, "send_testflight_now", { repo: REPO });
    expect(b).toMatchObject({ ok: true, already: true, run: a.run });
  });

  it("定期の判定が見送った実行は、最後に送った物に数えず、待ち中の判定は 2 本目とみなさない", async () => {
    const { c, t } = await setup({ ".upbeater/testflight.yml": TF });
    await runCronAt(Date.now() + 11 * 60_000);
    const gate = await env.DB.prepare("SELECT id FROM runs WHERE event = 'schedule'").first<{ id: string }>();
    expect(gate).toBeTruthy();
    const a = await tool(c.access, "send_testflight_now", { repo: REPO });
    expect(a.already).toBe(false);
    await finish(t, (await claim(t)).body, "skipped");
    expect((await runRow(gate!.id)).conclusion).toBe("success");
    const tl = await tool(c.access, "list_timeline", {});
    expect(tl.done).toEqual([]);
    expect(tl.apps[0].testflight.last_at).toBeNull();
  });

  it("GitHub に届かない時は受け付けて残し、2 回押しても 1 件", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    await env.DB.prepare("UPDATE workflows SET updated_at = updated_at").run();
    await mockCall("fail", { count: 20, status: 503 });
    const a = await tool(c.access, "publish_now", { repo: REPO });
    const b = await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    expect([a.queued, b.queued]).toEqual([true, true]);
    const id = (await env.DB.prepare("SELECT id FROM repos").first<{ id: string }>())!.id;
    const { coordinatorStorage } = await import("./helpers");
    const { pending } = await coordinatorStorage(id);
    expect(pending).toHaveLength(1);
    expect(pending[0].send.top).toBeGreaterThan(0);
  });

  it("Mac がオフラインの時も受け付け、つながり次第先頭で送ると返す", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    await env.DB.prepare("UPDATE runners SET last_seen_at = 0").run();
    expect((await tool(c.access, "publish_now", { repo: REPO, priority: "top" })).message).toBe("Mac がオフラインです。つながり次第、先頭で送ります");
  });
});

describe("最優先", () => {
  it("待ちが 2 件以上あっても先頭で始まり、後続のジョブも引き継ぐ", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/db-migrate.yml": MIGRATE, ".upbeater/testflight.yml": TF });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/db-migrate.yml" });
    await tool(c.access, "send_testflight_now", { repo: REPO, priority: "top" });
    const first = (await claim(t)).body;
    expect(first.job.job_key).toBe("gate");
    await finish(t, first);
    expect((await claim(t)).body.job.job_key).toBe("iphone");
    expect((await claim(t)).body.job.job_key).toBe("test");
  });

  it("ほかのリポジトリに受け取り済みのジョブが無くても、最優先が先。押した順を守る", async () => {
    const { c, t, owner } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/deploy.yml": DEPLOY, ".upbeater/testflight.yml": TF });
    await mockCall("seed", { repo: "acme/other", branch: "main", files: { ".upbeater/check.yml": CHECK }, default: true });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    await claim(t);
    await tool(c.access, "run_workflow", { repo: "acme/other", workflow: ".upbeater/check.yml" });
    await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.top', json_extract(spec, '$.top') - 5) WHERE json_extract(spec, '$.top') IS NOT NULL").run();
    await tool(c.access, "send_testflight_now", { repo: REPO, priority: "top" });
    expect([(await claim(t)).body.job.job_key, (await claim(t)).body.job.job_key, (await claim(t)).body.job.job_key]).toEqual(["deploy", "gate", "test"]);
    expect(owner).toBeTruthy();
  });

  it("同じ concurrency の、まだ受け取られていない普通のジョブとは順番を入れ替える", async () => {
    const other = DEPLOY.replace("name: deploy", "name: deploy-b").replace("deploy:\n", "second:\n");
    const { c, t } = await setup({ ".upbeater/deploy.yml": DEPLOY, ".upbeater/deploy-b.yml": other });
    await tool(c.access, "publish_now", { repo: REPO, workflows: [".upbeater/deploy.yml"] });
    await tool(c.access, "publish_now", { repo: REPO, workflows: [".upbeater/deploy-b.yml"], priority: "top" });
    const a = (await claim(t)).body;
    expect(a.job.job_key).toBe("second");
    expect((await claim(t)).status).toBe(204);
    await finish(t, a);
    expect((await claim(t)).body.job.job_key).toBe("deploy");
  });
});

describe("中断", () => {
  it("中断してよいのは、検査・ビルドと確かめられた物だけ", () => {
    const p = (text: string, file: string) => isPreemptible(wf(text, file), wf(text, file).jobs[0]!);
    expect(p(CHECK, ".upbeater/check.yml")).toBe(true);
    expect(p(MIGRATE, ".upbeater/db-migrate.yml")).toBe(false);
    expect(p(DEPLOY, ".upbeater/deploy.yml")).toBe(false);
    expect(p(TF, ".upbeater/testflight.yml")).toBe(false);
    expect(p(CHECK.replace("name: check", "name: db-backup"), ".upbeater/db-backup.yml")).toBe(false);
    expect(p(CHECK.replace("runs-on: macos,", "runs-on: macos, rerun: false,"), ".upbeater/check.yml")).toBe(false);
    expect(p(CHECK.replace("runs-on: macos,", "runs-on: macos, secrets: [API_TOKEN],"), ".upbeater/check.yml")).toBe(false);
    expect(p(CHECK.replace("npm test", "xcodebuild && ditto a.app /Applications/a.app"), ".upbeater/build.yml")).toBe(false);
    expect(p(CHECK.replace("runs-on: macos,", "runs-on: macos, concurrency: { group: x, cancel-in-progress: false },"), ".upbeater/check.yml")).toBe(false);
    // 名前で分からない物は中断しない
    expect(p(CHECK.replace("name: check", "name: nightly").replace("test:", "work:"), ".upbeater/nightly.yml")).toBe(false);
  });

  it("枠が埋まっていれば検査を 1 件中断し、失敗にも試行にも数えず、最優先の後に自動でやり直す", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/deploy.yml": DEPLOY });
    const chk = (await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" })).runs[0];
    const test = (await claim(t)).body;
    await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    // 押した直後は、Runner が受け取りに来るのを待つ
    expect((await jobCall(t, test.job.id, test.job_token, "heartbeat")).body.continue).toBe(true);
    await age();
    expect((await jobCall(t, test.job.id, test.job_token, "heartbeat")).body).toMatchObject({ continue: false, cancel: true, reason: PREEMPT_REASON });
    expect((await finish(t, test, "cancelled")).body.status).toBe("requeued");
    const j = (await jobs(chk.run_id))[0];
    expect(j).toMatchObject({ status: "queued", reason: PREEMPT_REASON, cancel_requested: 0 });
    expect(JSON.parse(j.spec)).toMatchObject({ preempted: 1 });
    expect((await runRow(chk.run_id)).status).toBe("queued");
    const tl = await tool(c.access, "list_timeline", {});
    expect(tl.upcoming.map((u: any) => u.note)).toContain(PREEMPT_REASON);
    const dep = (await claim(t)).body;
    expect(dep.job.job_key).toBe("deploy");
    await finish(t, dep);
    const again = (await claim(t)).body;
    expect(again.job).toMatchObject({ job_key: "test", attempt: 2 });
    await finish(t, again);
    expect((await runRow(chk.run_id)).conclusion).toBe("success");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM operations WHERE status = 'failed'").first<{ n: number }>())!.n).toBe(0);
  });

  it("実行中の公開・TestFlight・構造の変更は中断しない", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": DEPLOY, ".upbeater/testflight.yml": TF, ".upbeater/db-migrate.yml": MIGRATE });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/db-migrate.yml" });
    const mig = (await claim(t)).body;
    await tool(c.access, "publish_now", { repo: REPO });
    const dep = (await claim(t)).body;
    await tool(c.access, "send_testflight_now", { repo: REPO, priority: "top" });
    await age();
    for (const x of [mig, dep]) expect((await jobCall(t, x.job.id, x.job_token, "heartbeat")).body.continue).toBe(true);
  });

  it("同時に中断するのは 1 件。中断が届く前の成功はそのまま。利用者の取り消しは中断より優先する", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/lint.yml": CHECK.replace("name: check", "name: lint"), ".upbeater/deploy.yml": DEPLOY });
    const r1 = (await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" })).runs[0];
    const r2 = (await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/lint.yml" })).runs[0];
    const a = (await claim(t)).body;
    const b = (await claim(t)).body;
    await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    await age();
    expect((await jobCall(t, a.job.id, a.job_token, "heartbeat")).body.continue).toBe(false);
    expect((await jobCall(t, b.job.id, b.job_token, "heartbeat")).body.continue).toBe(true);
    await finish(t, a, "success");
    expect((await runRow(r1.run_id)).conclusion).toBe("success");
    expect((await jobCall(t, b.job.id, b.job_token, "heartbeat")).body.continue).toBe(false);
    await tool(c.access, "cancel", { run_id: r2.run_id });
    await finish(t, b, "cancelled");
    expect((await runRow(r2.run_id)).conclusion).toBe("cancelled");
  });

  it("中断の途中で Runner が落ちても、失敗にせず待ち行列へ戻す", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/deploy.yml": DEPLOY });
    const chk = (await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" })).runs[0];
    const test = (await claim(t)).body;
    await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    await age();
    await jobCall(t, test.job.id, test.job_token, "heartbeat");
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = 1, attempt = 3 WHERE id = ?").bind(test.job.id).run();
    await runCronAt();
    expect((await jobs(chk.run_id))[0]).toMatchObject({ status: "queued", reason: PREEMPT_REASON });
  });
});

describe("中断しても始められない時は中断しない", () => {
  const BUILD = CHECK.replace("name: check", "name: build").replace("npm test", "xcodebuild build -scheme App");
  const HEAVY_TF = TF.replace("./send.sh", "xcodebuild archive");
  const beat = async (t: string, x: any) => (await jobCall(t, x.job.id, x.job_token, "heartbeat")).body.continue;

  it("重い枠が公開・TestFlight で埋まっていれば、軽い検査を止めない", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/testflight.yml": HEAVY_TF, ".upbeater/deploy.yml": DEPLOY.replace("npx wrangler deploy", "xcodebuild archive && npx wrangler deploy") });
    await tool(c.access, "publish_now", { repo: REPO });
    const dep = (await claim(t)).body;
    expect(dep.job.heavy).toBe(true);
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    const test = (await claim(t)).body;
    await tool(c.access, "send_testflight_now", { repo: REPO, priority: "top" });
    const gate = (await claim(t)).body;
    if (gate) await finish(t, gate);
    await age();
    expect(await beat(t, test)).toBe(true);
    expect(await beat(t, dep)).toBe(true);
    await finish(t, dep);
    expect(await beat(t, test)).toBe(false);
  });

  it("重い枠が中断してよいビルドで埋まっていれば、そのビルドを止める", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/build.yml": BUILD, ".upbeater/testflight.yml": HEAVY_TF });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/build.yml" });
    const build = (await claim(t)).body;
    expect(build.job.heavy).toBe(true);
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    const test = (await claim(t)).body;
    await tool(c.access, "send_testflight_now", { repo: REPO, priority: "top" });
    const gate = (await claim(t)).body;
    if (gate) await finish(t, gate);
    await age();
    expect(await beat(t, test)).toBe(true);
    expect(await beat(t, build)).toBe(false);
  });

  it("最優先が同じ定義の実行中の公開を待っていれば、無関係の検査を止めない", async () => {
    const { c, t } = await setup({ ".upbeater/check.yml": CHECK, ".upbeater/deploy.yml": DEPLOY.replace(/ {4}concurrency:.*\n/, "") });
    await commit("first", { ".upbeater/deploy.yml": DEPLOY.replace(/ {4}concurrency:.*\n/, "").replace(", paths: [server/**]", ""), ".upbeater/check.yml": CHECK }, { repo: REPO });
    const a = (await tool(c.access, "publish_now", { repo: REPO })).results[0];
    await claim(t);
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    const test = (await claim(t)).body;
    // 実行中の公開の後に、新しいコミットの公開が最優先で待っている
    const second = await commit("second", { ".upbeater/deploy.yml": DEPLOY.replace(/ {4}concurrency:.*\n/, "").replace(", paths: [server/**]", ""), ".upbeater/check.yml": CHECK }, { repo: REPO });
    await webhook("push", push(second, { repo: REPO }));
    const next = await env.DB.prepare("SELECT id FROM runs WHERE event = 'push' AND workflow_file = '.upbeater/deploy.yml' AND status != 'completed'").first<{ id: string }>();
    expect(next).toBeTruthy();
    expect(await tool(c.access, "promote_run", { run_id: next!.id })).toMatchObject({ ok: true });
    expect(a.run_id).not.toBe(next!.id);
    await age();
    expect(await beat(t, test)).toBe(true);
  });
});

describe("手動の送信と push が重なる時", () => {
  const all = () => env.DB.prepare("SELECT id, event, status, conclusion, sha FROM runs ORDER BY number").all<any>().then((r) => r.results);

  it("最優先で待つ間に新しい push が来たら、新しい方に置き換わり、最優先を引き継ぐ", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": ANY });
    await tool(c.access, "publish_now", { repo: REPO, priority: "top" });
    const sha = await commit("newer", { ".upbeater/deploy.yml": ANY }, { repo: REPO });
    await webhook("push", push(sha, { repo: REPO }));
    const rows = await all();
    expect(rows.map((r) => [r.event, r.conclusion])).toEqual([["manual", "cancelled"], ["push", null]]);
    expect(rows[1].sha).toBe(sha);
    expect(JSON.parse((await jobs(rows[1].id))[0].spec).top).toBeGreaterThan(0);
  });

  it("始まっている手動の送信は、新しい push が来ても中断しない", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": ANY });
    await tool(c.access, "publish_now", { repo: REPO });
    const x = (await claim(t)).body;
    const newer = await commit("newer", { ".upbeater/deploy.yml": ANY }, { repo: REPO });
    await webhook("push", push(newer, { repo: REPO }));
    expect((await jobCall(t, x.job.id, x.job_token, "heartbeat")).body.continue).toBe(true);
    expect((await all()).map((r) => r.status)).toEqual(["running", "queued"]);
  });

  it("送った後に同じコミットの push が遅れて届いても、2 本目を作らない。失敗していれば作る", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": ANY });
    const same = await commit("same", { ".upbeater/deploy.yml": ANY }, { repo: REPO });
    await tool(c.access, "publish_now", { repo: REPO });
    await webhook("push", push(same, { repo: REPO }));
    expect((await all()).map((r) => r.event)).toEqual(["manual"]);
    await finish(t, (await claim(t)).body, "failure");
    await webhook("push", push(same, { repo: REPO }));
    expect((await all()).map((r) => r.event)).toEqual(["manual", "push"]);
  });
});

describe("やり直し", () => {
  it("公開のやり直しは、古い実行を再実行せず main の最新で新しく送る", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    const a = (await tool(c.access, "publish_now", { repo: REPO })).results[0];
    await finish(t, (await claim(t)).body, "failure");
    const head = await commit("newer", { ".upbeater/deploy.yml": DEPLOY }, { repo: REPO });
    const r = await tool(c.access, "retry_run", { run_id: a.run_id });
    expect(r.results[0].run).toBeGreaterThan(a.run);
    expect((await runRow(r.results[0].run_id)).sha).toBe(head);
    expect(JSON.parse((await jobs(r.results[0].run_id))[0].spec).top).toBeGreaterThan(0);
    expect((await runRow(a.run_id)).conclusion).toBe("failure");
  });
});

describe("違う物を送らない・止めない・黙って消えない", () => {
  const CANCEL = ANY.replace("cancel-in-progress: false", "cancel-in-progress: true");
  const INPUT = DEPLOY.replace("on: { push:", "on: { manual: { inputs: { target: { default: prod } } }, push:");

  it("実行中の手動の公開は、cancel-in-progress の定義でも、後の push に中断されず順番を待たせる", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": CANCEL });
    await tool(c.access, "publish_now", { repo: REPO });
    const x = (await claim(t)).body;
    await webhook("push", push(await commit("newer", { ".upbeater/deploy.yml": CANCEL }, { repo: REPO }), { repo: REPO }));
    expect((await jobCall(t, x.job.id, x.job_token, "heartbeat")).body.continue).toBe(true);
    const newer = (await env.DB.prepare("SELECT id FROM runs WHERE event = 'push'").first<{ id: string }>())!;
    expect((await jobs(newer.id))[0].status).toBe("blocked");
  });

  it("入力を指定した実行は、送信で置き換えず、やり直しでも main の既定の送信にすり替えない", async () => {
    const { c, t } = await setup({ ".upbeater/deploy.yml": INPUT });
    const s = await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/deploy.yml", inputs: { target: "staging" } });
    const old = (await env.DB.prepare("SELECT id FROM runs").first<{ id: string }>())!.id;
    expect(s.ok).toBe(true);
    await commit("newer", { ".upbeater/deploy.yml": INPUT }, { repo: REPO });
    await tool(c.access, "publish_now", { repo: REPO });
    expect((await jobs(old))[0].status).toBe("queued");
    await finish(t, (await claim(t)).body, "failure");
    expect((await runRow(old)).conclusion).toBe("failure");
    const r = await tool(c.access, "retry_run", { run_id: old });
    expect([r.run_id, r.jobs]).toEqual([old, 1]);
  });

  it("送るジョブが動かずに終わった手動の実行は、同じコミットの push を止めない", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": ANY });
    const only = ANY.replace("    runs-on: macos\n", "    runs-on: macos\n    if: event == 'push'\n");
    const sha = await commit("only", { ".upbeater/deploy.yml": only }, { repo: REPO });
    await tool(c.access, "publish_now", { repo: REPO });
    await webhook("push", push(sha, { repo: REPO }));
    expect((await env.DB.prepare("SELECT event, status FROM runs ORDER BY number").all()).results).toEqual([{ event: "manual", status: "completed" }, { event: "push", status: "queued" }]);
  });

  it("誤りのある定義は黙って除かず、場所を返す", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    await commit("broken", { ".upbeater/deploy.yml": "name: deploy\non: { push: {} }\njobs: 3\n" }, { repo: REPO });
    const r = await tool(c.access, "publish_now", { repo: REPO }).catch((e) => ({ reason: String(e) }));
    expect(JSON.stringify(r)).toMatch(/定義ファイルに誤りがあります（\d+ 行目/);
  });

  it("受け付けた送信が後で送れなかった時は、要対応に残す", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": DEPLOY });
    await commit("changed", { ".upbeater/deploy.yml": DEPLOY.replace("on: { push:", "on: { manual: { inputs: { target: { required: true } } }, push:") }, { repo: REPO });
    await mockCall("fail", { count: 1, status: 503, path: "/contents/" });
    expect((await tool(c.access, "publish_now", { repo: REPO })).queued).toBe(true);
    const { runDurableObjectAlarm } = await import("cloudflare:test");
    const id = (await env.DB.prepare("SELECT id FROM repos").first<{ id: string }>())!.id;
    await runDurableObjectAlarm(env.REPO_COORDINATOR.get(env.REPO_COORDINATOR.idFromName(id)) as any);
    const op = await env.DB.prepare("SELECT reason, needs_human FROM operations WHERE stage = 'send'").first<any>();
    expect(op.needs_human).toBe(1);
    expect(op.reason).toMatch(/^受け付けた公開を始められませんでした：/);
  });

  it("list_runs は種類と見送りを返す（アプリが二重に・「成功」と知らせないため）", async () => {
    const { c } = await setup({ ".upbeater/deploy.yml": ANY.replace("    runs-on: macos\n", "    runs-on: macos\n    if: event == 'push'\n"), ".upbeater/check.yml": CHECK });
    await tool(c.access, "publish_now", { repo: REPO });
    await tool(c.access, "run_workflow", { repo: REPO, workflow: ".upbeater/check.yml" });
    const { runs } = await tool(c.access, "list_runs", {});
    expect(Object.fromEntries(runs.map((r: any) => [r.workflow, [r.kind, r.skipped]]))).toEqual({ ".upbeater/deploy.yml": ["deploy", true], ".upbeater/check.yml": [null, false] });
    expect(runs[0]).not.toHaveProperty("spec");
  });
});
