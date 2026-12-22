/**
 * TestFlight を main への push ですぐ送る定義（on.push の branches と paths）の試験。
 * 遅れて届いた古い push の取りこぼし・二重の送信・実行中の送信の扱い・失敗の知らせを確かめる
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { claim, finish, jobsOf, mock, push, REPO, registerRepo, registerRunner, runs, webhook } from "./helpers";

const TF = ".upbeater/testflight.yml";
const TESTFLIGHT = `name: testflight
on:
  push:
    branches: [main]
    paths: ["app/**"]
  manual: {}
jobs:
  iphone:
    runs-on: linux
    concurrency: { group: tf, cancel-in-progress: false }
    steps: [{ run: xcodebuild archive -destination 'generic/platform=iOS' }]
`;
// paths の無い公開の定義：文書だけの push でも実行ができる（古い push を捨てる条件になる）
const DEPLOY = `name: 公開
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: linux
    steps: [{ run: npx wrangler deploy }]
`;
const INSTALL = `name: install
on: { manual: {} }
jobs:
  mac:
    runs-on: linux
    steps: [{ run: "xcodebuild -destination 'generic/platform=macOS' && ditto A.app /Applications/A.app" }]
  iphone:
    runs-on: linux
    steps: [{ run: "scripts/testflight.sh # xcodebuild -destination 'generic/platform=iOS'" }]
`;

const FILES = { [TF]: TESTFLIGHT, ".upbeater/deploy.yml": DEPLOY };

/** 模擬の main にコミットを積む */
async function seed(files: Record<string, string>): Promise<string> {
  return ((await mock("seed", { repo: REPO, branch: "main", files })) as { sha: string }).sha;
}
const send = async (sha: string, files: string[]) => ((await (await webhook("push", push(sha, { files }))).json()) as { outcomes: Record<string, string> }).outcomes;
const tfRuns = async () => (await runs()).filter((r: any) => r.workflow_file === TF);

describe("TestFlight を main への push で送る", () => {
  it("新しい文書だけの push が先に届き、アプリを変えた古い push が後で届いても、先頭の版で 1 回だけ送る", async () => {
    await registerRepo();
    await seed(FILES);
    const a = await seed({ "app/main.swift": "a" });
    const b = await seed({ "docs/x.md": "b" });
    await send(b, ["docs/x.md"]);
    expect(await tfRuns()).toHaveLength(0);
    await send(a, ["app/main.swift"]);
    expect(await tfRuns()).toMatchObject([{ sha: b, event: "push" }]);
    // paths の無い定義は、新しい push の 1 回だけ
    expect((await runs()).filter((r: any) => r.workflow_file === ".upbeater/deploy.yml")).toHaveLength(1);
    await send(a, ["app/main.swift"]);
    expect(await tfRuns()).toHaveLength(1);
    expect((await env.DB.prepare("SELECT last_seen_sha FROM repos").first<any>()).last_seen_sha).toBe(b);
  });

  it("先頭に実行が無くても、子孫の版がすでに動いていれば、後で届いた古い push で置き換えない", async () => {
    await registerRepo();
    await seed({ [TF]: TESTFLIGHT });
    const a = await seed({ "app/main.swift": "a" });
    const b = await seed({ "app/main.swift": "b" });
    const c = await seed({ "docs/c.md": "c" });
    await send(b, ["app/main.swift"]);
    await send(c, ["docs/c.md"]);
    expect(Object.values(await send(a, ["app/main.swift"]))).toEqual(["skipped"]);
    const tf = await tfRuns();
    expect(tf).toMatchObject([{ sha: b }]);
    expect(tf[0].conclusion).not.toBe("cancelled");
    expect((await env.DB.prepare("SELECT last_seen_sha FROM repos").first<any>()).last_seen_sha).toBe(c);
  });

  it("遅れて届いた古い push が paths に合わなければ、何も起こさない", async () => {
    await registerRepo();
    await seed(FILES);
    const a = await seed({ "docs/a.md": "a" });
    const b = await seed({ "docs/b.md": "b" });
    await send(b, ["docs/b.md"]);
    expect(Object.values(await send(a, ["docs/a.md"]))).toEqual(["skipped"]);
    expect(await tfRuns()).toHaveLength(0);
  });

  it("先頭と枝分かれした古い push は、今まで通り捨てる", async () => {
    await registerRepo();
    const root = await seed(FILES);
    const a = await seed({ "app/main.swift": "a" });
    await mock("branch", { repo: REPO, branch: "main", sha: root });
    const b = await seed({ "docs/b.md": "b" });
    await send(b, ["docs/b.md"]);
    await send(a, ["app/main.swift"]);
    expect(await tfRuns()).toHaveLength(0);
  });

  it("push を聞く定義はマージ後の処理が重ねて起こさない（manual の install.yml があっても送信は 1 回）", async () => {
    await registerRepo();
    await seed({ [TF]: TESTFLIGHT, ".upbeater/install.yml": INSTALL });
    await send(await seed({ "docs/a.md": "a" }), ["docs/a.md"]);
    expect(await tfRuns()).toHaveLength(0);
    await send(await seed({ "app/main.swift": "b" }), ["app/main.swift"]);
    expect(await tfRuns()).toHaveLength(1);
    const install = (await runs()).filter((r: any) => r.workflow_file === ".upbeater/install.yml");
    for (const r of install) expect((await jobsOf(r.id)).map((j: any) => j.job_key)).toEqual(["mac"]);
  });

  it("実行中の送信は残し、始まっていない古い実行だけ置き換え、最後の版は順番が来て送る", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await seed({ [TF]: TESTFLIGHT });
    await send(await seed({ "app/a": "1" }), ["app/a"]);
    const running = (await claim(t)).body;
    await send(await seed({ "app/a": "2" }), ["app/a"]);
    await send(await seed({ "app/a": "3" }), ["app/a"]);
    const [r1, r2, r3] = await tfRuns();
    expect(r1.status).not.toBe("completed");
    expect(r2).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect((await jobsOf(r1.id))[0]).toMatchObject({ status: "claimed", cancel_requested: 0 });
    expect((await jobsOf(r3.id))[0].status).toBe("blocked");
    await finish(t, running);
    expect((await jobsOf(r3.id))[0].status).toBe("queued");
  });

  it("push で動いた送信の失敗も知らせる", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await seed({ [TF]: TESTFLIGHT });
    await send(await seed({ "app/a": "1" }), ["app/a"]);
    await finish(t, (await claim(t)).body, "failure");
    const rows = (await env.DB.prepare("SELECT kind FROM notify_events").all<any>()).results;
    expect(rows.map((r) => r.kind)).toEqual(["testflight_failed"]);
  });
});
