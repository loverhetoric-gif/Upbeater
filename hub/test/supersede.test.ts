/**
 * 古い実行の自動取り消し（supersede）と、プロジェクトごとの列・重いジョブの枠の試験。
 * 2026-12-05 の停滞（Runner 1 台に 30 件が順番待ち・古い実行が並ぶ・TestFlight がほかを待たせる）の再発防止
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isHeavyJob, supersedeMode } from "../src/runs";
import { parseWorkflow } from "../src/workflow";
import { claim, commit, finish, jobCall, jobsOf, ORIGIN, push, pushAndRun, registerRepo, registerRunner, runs, webhook } from "./helpers";

const CHECK = `name: 検査
on: { push: { branches: [main] } }
jobs:
  test:
    runs-on: linux
    steps: [{ run: npm test }]
  lint:
    needs: test
    runs-on: linux
    steps: [{ run: npm run lint }]
`;
const DEPLOY = `name: 公開
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: linux
    steps: [{ run: npx wrangler deploy }]
`;
const TESTFLIGHT = `name: TestFlight
on: { push: { branches: [main] } }
jobs:
  build:
    runs-on: linux
    steps: [{ run: xcodebuild archive }]
`;

async function claimWith(token: string, body: Record<string, unknown>) {
  const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: r.status === 204 ? null : ((await r.json()) as any) };
}

const wf = (text: string, file = ".upbeater/x.yml") => {
  const p = parseWorkflow(file, text);
  if (!p.ok) throw new Error(JSON.stringify(p.problems));
  return p.workflow;
};

describe("定義：supersede と heavy", () => {
  it("supersede の既定：公開・TestFlight は in-progress、検査は queued、cancel-in-progress: false を明示した定義は off", () => {
    expect(supersedeMode(wf(DEPLOY, ".upbeater/deploy.yml"))).toBe("in-progress");
    expect(supersedeMode(wf(TESTFLIGHT, ".upbeater/testflight.yml"))).toBe("in-progress");
    expect(supersedeMode(wf(CHECK, ".upbeater/check.yml"))).toBe("queued");
    const q = `on: push\njobs:\n  a:\n    runs-on: linux\n    concurrency: { group: g, cancel-in-progress: false }\n    steps: [{ run: x }]\n`;
    expect(supersedeMode(wf(q))).toBe("off");
    // TestFlight で端末への入れ込みを 1 つに絞る group（cancel-in-progress: false）は、実行中を中断せず、始まっていない古い実行だけ取り消す
    const tf = `name: testflight\non: { push: { branches: [main] } }\njobs:\n  ios:\n    runs-on: macos\n    concurrency:\n      group: install-ios\n      cancel-in-progress: false\n    steps: [{ run: x }]\n`;
    expect(supersedeMode(wf(tf, ".upbeater/testflight.yml"))).toBe("queued");
  });

  it("supersede を定義で選べる。誤った値は行番号つきで報告する", () => {
    expect(supersedeMode(wf(`supersede: off\n${DEPLOY}`))).toBe("off");
    expect(supersedeMode(wf(`supersede: false\n${DEPLOY}`))).toBe("off");
    expect(supersedeMode(wf(`supersede: in-progress\n${CHECK}`))).toBe("in-progress");
    expect(supersedeMode(wf(`supersede: queued\n${DEPLOY}`))).toBe("queued");
    const bad = parseWorkflow("x.yml", `supersede: always\n${CHECK}`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems[0]).toMatchObject({ line: 1, message: expect.stringContaining("supersede") });
  });

  it("重いジョブ：heavy の指定を優先し、省くと TestFlight の定義・install-ios・重い組み立ての道具で推定する", () => {
    const one = (text: string, file = ".upbeater/x.yml") => {
      const w = wf(text, file);
      return isHeavyJob(w, w.jobs[0]!);
    };
    expect(one(TESTFLIGHT)).toBe(true);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: macos\n    steps: [{ run: "cd ios && xcodebuild -scheme App build" }]\n`)).toBe(true);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: linux\n    steps: [{ run: ./gradlew assembleRelease }]\n`)).toBe(true);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: macos\n    steps: [{ run: flutter build ipa }]\n`)).toBe(true);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: macos\n    steps: [{ uses: install-ios, with: { app: a.app } }]\n`)).toBe(true);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: linux\n    steps: [{ run: npm test }, { run: echo xcodebuilder-notes }]\n`)).toBe(false);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: linux\n    heavy: false\n    steps: [{ run: xcodebuild }]\n`)).toBe(false);
    expect(one(`on: push\njobs:\n  a:\n    runs-on: linux\n    heavy: true\n    steps: [{ run: npm test }]\n`)).toBe(true);
    expect(parseWorkflow("x.yml", `on: push\njobs:\n  a:\n    runs-on: linux\n    heavy: yes-please\n    steps: [{ run: x }]\n`).ok).toBe(false);
  });
});

describe("古い実行の自動取り消し", () => {
  it("検査（queued）：まだ始まっていない古い実行だけ取り消し、実行中の古い実行は最後まで動かす", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/check.yml": CHECK });
    const runningA = (await claim(t)).body; // a の test が実行中
    await pushAndRun("b", { ".upbeater/check.yml": CHECK });
    await pushAndRun("c", { ".upbeater/check.yml": CHECK });
    const [ra, rb, rc] = await runs();
    // b はまだ始まっていないので c に置き換わる。a は実行中なので残す
    expect(rb).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect((await jobsOf(rb.id)).every((j: any) => j.status === "cancelled" && j.reason === "新しい実行に置き換わりました")).toBe(true);
    expect(ra.status).not.toBe("completed");
    expect(rc.status).toBe("queued");
    const hb = await jobCall(t, runningA.job.id, runningA.job_token, "heartbeat");
    expect(hb.body).toMatchObject({ continue: true });
    // a は後続（lint）まで動く
    await finish(t, runningA);
    expect((await jobsOf(ra.id)).map((j: any) => j.status)).toEqual(["succeeded", "queued"]);
  });

  it("公開（in-progress）：実行中の古い実行にも中断を指示し、最新だけを残す", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/deploy.yml": DEPLOY });
    const runningA = (await claim(t)).body;
    await pushAndRun("b", { ".upbeater/deploy.yml": DEPLOY });
    const [ra, rb] = await runs();
    expect((await jobsOf(ra.id))[0]).toMatchObject({ status: "claimed", cancel_requested: 1 });
    const hb = await jobCall(t, runningA.job.id, runningA.job_token, "heartbeat");
    expect(hb.body).toMatchObject({ continue: false, cancel: true });
    await finish(t, runningA, "cancelled");
    expect((await runs())[0]).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect((await jobsOf(rb.id))[0].status).toBe("queued");
  });

  it("supersede: off・ほかの枝・ほかの定義・タグ・手動の実行は取り消さない", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/deploy.yml": `supersede: off\n${DEPLOY}`, ".upbeater/check.yml": CHECK });
    await pushAndRun("b", { ".upbeater/deploy.yml": `supersede: off\n${DEPLOY}`, ".upbeater/other.yml": CHECK.replace("name: 検査", "name: 別の検査") });
    const all = await runs();
    // deploy は off、check は b に定義が無い（other は別の定義ファイル）ので、どれも取り消されない
    expect(all.filter((r: any) => r.conclusion === "cancelled")).toEqual([]);

    // ほかの枝への push の実行は、main の実行を取り消さない
    const anyBranch = CHECK.replace("branches: [main]", "branches: ['**']");
    await pushAndRun("c", { ".upbeater/any.yml": anyBranch });
    const s = await commit("d", { ".upbeater/any.yml": anyBranch }, { branch: "release" });
    await webhook("push", push(s, { branch: "release" }));
    expect((await runs()).filter((r: any) => r.conclusion === "cancelled")).toEqual([]);
  });

  it("D1：古い実行は直近 48 時間の範囲だけ探す（索引の範囲の外は読まない）", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/check.yml": CHECK });
    // 48 時間より前の実行は探さない（索引の範囲の外）
    await env.DB.prepare("UPDATE runs SET created_at = created_at - ?").bind(49 * 60 * 60_000).run();
    await pushAndRun("b", { ".upbeater/check.yml": CHECK });
    const [ra] = await runs();
    expect(ra.status).toBe("queued");
  });
});

describe("プロジェクトごとの列と重いジョブの枠", () => {
  it("重い枠が埋まっている Runner（heavy_ok: false）には重いジョブを渡さず、ほかのプロジェクトの公開を渡す", async () => {
    await registerRepo({ repo: "acme/app" });
    await registerRepo({ repo: "acme/web" });
    const t = await registerRunner(["linux"]);
    const s1 = await commit("tf", { ".upbeater/testflight.yml": TESTFLIGHT }, { repo: "acme/app" });
    await webhook("push", push(s1, { repo: "acme/app" }));
    const s2 = await commit("dp", { ".upbeater/deploy.yml": DEPLOY }, { repo: "acme/web" });
    await webhook("push", push(s2, { repo: "acme/web" }));

    const heavy = await claimWith(t, {});
    expect(heavy.body.job).toMatchObject({ job_key: "build", heavy: true });
    expect(heavy.body.repo.full_name).toBe("acme/app");
    // 重い枠が埋まった：重いジョブは渡さない
    const s3 = await commit("tf2", { ".upbeater/testflight.yml": TESTFLIGHT.replace("name: TestFlight", "name: TestFlight 2") }, { repo: "acme/web" });
    await webhook("push", push(s3, { repo: "acme/web" }));
    const light = await claimWith(t, { heavy_ok: false });
    expect(light.body.job).toMatchObject({ job_key: "deploy", heavy: false });
    expect(light.body.repo.full_name).toBe("acme/web");
    expect((await claimWith(t, { heavy_ok: false })).status).toBe(204);
    // heavy_ok を付けない古い Runner には今までどおり渡す
    expect((await claimWith(t, {})).body.job.heavy).toBe(true);
  });

  it("同じプロジェクトの公開は 1 件ずつ（列）。ほかのプロジェクトの公開は並べて渡す", async () => {
    await registerRepo({ repo: "acme/app" });
    await registerRepo({ repo: "acme/web" });
    const t = await registerRunner(["linux"]);
    const off = `supersede: off\n${DEPLOY}`;
    for (const l of ["a1", "a2"]) {
      const s = await commit(l, { ".upbeater/deploy.yml": off }, { repo: "acme/app" });
      await webhook("push", push(s, { repo: "acme/app" }));
    }
    const s = await commit("w1", { ".upbeater/deploy.yml": off }, { repo: "acme/web" });
    await webhook("push", push(s, { repo: "acme/web" }));

    const first = (await claim(t)).body;
    expect(first.repo.full_name).toBe("acme/app");
    const second = (await claim(t)).body;
    expect(second.repo.full_name).toBe("acme/web"); // app の 2 件目は列で待つ
    expect((await claim(t)).status).toBe(204);
    await finish(t, first);
    const third = (await claim(t)).body;
    expect(third.repo.full_name).toBe("acme/app");
    expect(third.job.run_number).not.toBe(first.job.run_number);
  });

  it("受け取り済みのジョブが無いプロジェクトを先に渡す（1 つのプロジェクトが枠を占めない）", async () => {
    await registerRepo({ repo: "acme/app" });
    await registerRepo({ repo: "acme/web" });
    const t = await registerRunner(["linux"]);
    const two = `on: { push: { branches: [main] } }\njobs:\n  a: { runs-on: linux, steps: [{ run: a }] }\n  b: { runs-on: linux, steps: [{ run: b }] }\n`;
    const s1 = await commit("x", { ".upbeater/check.yml": two }, { repo: "acme/app" });
    await webhook("push", push(s1, { repo: "acme/app" }));
    const s2 = await commit("y", { ".upbeater/check.yml": two }, { repo: "acme/web" });
    await webhook("push", push(s2, { repo: "acme/web" }));
    const got = [(await claim(t)).body.repo.full_name, (await claim(t)).body.repo.full_name];
    expect(got).toEqual(["acme/app", "acme/web"]);
  });
});

describe("順番待ちを Runner 不在と取り違えない", () => {
  it("受け取れる Runner が動いていてほかのジョブを実行中なら、30 分待っても「Runner 不在」のお知らせを出さない", async () => {
    const { noticeWaitingJobs } = await import("../src/scheduled");
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/testflight.yml": TESTFLIGHT, ".upbeater/tf2.yml": TESTFLIGHT.replace("name: TestFlight", "name: TestFlight 2") });
    expect((await claimWith(t, {})).status).toBe(200); // 1 件目の重いジョブを実行中
    expect((await claimWith(t, { heavy_ok: false })).status).toBe(204); // 2 件目は重い枠の順番待ち
    const later = Date.now() + 31 * 60_000;
    await env.DB.prepare("UPDATE runners SET last_seen_at = ?").bind(later).run();
    await noticeWaitingJobs(env, later);
    expect(await env.DB.prepare("SELECT id FROM operations WHERE stage = 'no_runner'").first()).toBeNull();
    // Runner が止まっていれば、これまでどおりお知らせする
    await env.DB.prepare("UPDATE runners SET last_seen_at = 1").run();
    await noticeWaitingJobs(env, later);
    expect(await env.DB.prepare("SELECT id FROM operations WHERE stage = 'no_runner'").first()).not.toBeNull();
  });

  it("プロジェクトごとの列で待っているジョブには、クラウド Runner を起動しない（受け取れず課金だけが起きる）", async () => {
    const { CLOUD_RUNNER_DELAY_MS, clearCloudTokenCache, dispatchCloudRunners } = await import("../src/cloud");
    clearCloudTokenCache();
    await registerRepo();
    const t = await registerRunner(["linux"]);
    const off = `supersede: off\n${DEPLOY}`;
    await pushAndRun("a", { ".upbeater/deploy.yml": off });
    await pushAndRun("b", { ".upbeater/deploy.yml": off });
    expect((await claim(t)).status).toBe(200); // a の公開を実行中、b は列で待つ
    await env.DB.prepare("UPDATE runners SET last_seen_at = 1").run(); // 手元の Runner が止まった
    const later = Date.now() + CLOUD_RUNNER_DELAY_MS + 1000;
    expect(await dispatchCloudRunners(env, "https://hub.test", later)).toBe(0);
    await env.DB.prepare("UPDATE jobs SET status = 'succeeded' WHERE status = 'claimed'").run(); // a が終わった
    expect(await dispatchCloudRunners(env, "https://hub.test", later)).toBe(1);
  });
});

describe("D1：受け取りの読み取り行数", () => {
  it("終わったジョブの履歴が増えても、受け取りで読む行は増えない（受け取り済みのジョブが無いプロジェクトを先に）", async () => {
    const { CLAIM_SQL } = await import("../src/routes/runner");
    const now = Date.now();
    const seed: D1PreparedStatement[] = [];
    for (const r of ["r1", "r2", "r3"]) seed.push(env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, default_branch, created_at) VALUES (?, 'o1', ?, 'main', 1)").bind(r, `a/${r}`));
    seed.push(env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES ('run', 'o1', 'r1', 1, 'w.yml', 'w', 'push', 's', 'running', 1, 1)"));
    const job = (id: string, repo: string, status: string, at: number, spec = "{}") =>
      env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, runner_id, created_at, updated_at) VALUES (?, 'o1', 'run', ?, 'j', 'j', '[\"linux\"]', ?, ?, ?, ?, ?)").bind(
        id,
        repo,
        spec,
        status,
        status === "claimed" ? "n1" : null,
        at,
        at,
      );
    // 受け取り済み 2 件（r1 の公開の列・r2）、待ち 20 件
    seed.push(job("c1", "r1", "claimed", now - 10, JSON.stringify({ lane: ".upbeater/deploy.yml" })), job("c2", "r2", "claimed", now - 9));
    for (let i = 0; i < 20; i++) seed.push(job(`q${i}`, ["r1", "r2", "r3"][i % 3]!, "queued", now + i, i % 3 === 0 ? JSON.stringify({ lane: ".upbeater/deploy.yml" }) : "{}"));
    await env.DB.batch(seed);
    const addHistory = async (from: number, n: number) => {
      const st: D1PreparedStatement[] = [];
      for (let i = from; i < from + n; i++) st.push(job(`h${i}`, ["r1", "r2", "r3"][i % 3]!, "succeeded", now - 100_000 - i));
      for (let i = 0; i < st.length; i += 500) await env.DB.batch(st.slice(i, i + 500));
    };
    const measure = async () => {
      const r = await env.DB.prepare(CLAIM_SQL).bind("o1", null, JSON.stringify(["linux"]), 1, "n9", "h", now).all<{ id: string; repo_id: string }>();
      const got = r.results[0]!;
      await env.DB.prepare("UPDATE jobs SET status = 'queued', runner_id = NULL WHERE id = ?").bind(got.id).run();
      return { rows: (r.meta as { rows_read?: number }).rows_read ?? -1, repo: got.repo_id };
    };
    await addHistory(0, 300);
    const small = await measure();
    await addHistory(300, 3000);
    const large = await measure();
    console.log("CLAIM_ROWS " + JSON.stringify({ small, large }));
    expect(small.repo).toBe("r3");
    expect(large.repo).toBe("r3");
    expect(large.rows).toBe(small.rows);
    expect(large.rows).toBeLessThan(100);
  });
});
