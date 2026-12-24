/**
 * マージ後の Mac・iPhone の組み立てと入れ替え（docs/DESIGN.md「マージ後の Mac・iPhone の組み立てと入れ替え」）。
 * 2026-12-08：WORLD-rulers. の PR 211・212 で、iPhone の TestFlight は動いたが、Mac の install.yml が manual だけのため動かなかった
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planAfterMerge, isLocalMacInstallJob, isScriptMacInstallJob, isMacInstallJob } from "../src/apptargets";
import type { Env } from "../src/env";
import { queueMissingNotice, runHubOut } from "../src/hubout";
import { parseWorkflow, type Workflow } from "../src/workflow";
import { claim, commit, finish, jobsOf, ORIGIN, push, pushAndRun, registerRepo, registerRunner, runs, webhook } from "./helpers";
import { connectWithRepo, mockCall, tool } from "./mcp-helpers";

// 実際の定義（WORLD-rulers.・WARPHOLE・Rhetoric-Studio の install.yml、testflight.yml、check.yml）の形を短くした物
const INSTALL = `name: install
on:
  manual: {}
jobs:
  mac:
    name: Mac に入れる
    runs-on: linux
    concurrency: { group: install-mac, cancel-in-progress: false }
    steps:
      - run: xcodebuild -project App.xcodeproj -scheme AppMac -configuration Release -destination 'generic/platform=macOS' build
      - name: 入れ替える
        run: |
          NEW="$PWD/build/App.app"
          APP="/Applications/App.app"
          rm -rf "$APP"
          ditto "$NEW" "$APP"
  iphone:
    name: iPhone に入れる
    runs-on: linux
    concurrency: { group: install-ios, cancel-in-progress: false }
    steps:
      - run: xcodebuild -scheme AppiOS -destination 'generic/platform=iOS' build
      - uses: install-ios
        with: { app: build/App.app }
`;
const TESTFLIGHT = (on = "{ push: { branches: [main] }, manual: {} }") => `name: testflight
on: ${on}
jobs:
  iphone:
    name: TestFlight へ送る
    runs-on: linux
    concurrency: { group: install-ios, cancel-in-progress: false }
    steps:
      - run: xcodebuild -scheme AppiOS -destination 'generic/platform=iOS' archive
`;
const CHECK = `name: check
on: { push: { branches: [main] } }
jobs:
  apps:
    runs-on: linux
    steps:
      - run: xcodebuild -scheme AppMac -destination 'generic/platform=macOS' build
`;
const PROBE = `name: probe
on: { manual: {} }
jobs:
  mac:
    runs-on: linux
    steps:
      - run: '[ -d /Applications/App.app ] && echo 入っている'
      - run: env -u UPBEATER_JOB_MARK /usr/bin/open /Applications/App.app
`;
const NPM = `name: ci
on: { push: { branches: [main] } }
jobs:
  test:
    runs-on: linux
    steps: [{ run: npm test }]
`;

const wf = (file: string, text: string): Workflow => {
  const p = parseWorkflow(file, text);
  if (!p.ok) throw new Error(JSON.stringify(p.problems));
  return p.workflow;
};

async function merge(label: string, files: Record<string, string>, opts: { branch?: string; changed?: string[]; delivery?: string } = {}) {
  const s = await commit(label, files, { branch: opts.branch ?? "main" });
  const r = await webhook("push", push(s, { branch: opts.branch ?? "main", files: opts.changed }), opts.delivery ? { delivery: opts.delivery } : {});
  expect(r.status).toBe(202);
  return s;
}

const byFile = async () => {
  const out: Record<string, { n: number; jobs: string[][] }> = {};
  for (const r of await runs()) {
    const e = (out[r.workflow_file] ??= { n: 0, jobs: [] });
    e.n++;
    e.jobs.push((await jobsOf(r.id)).map((j) => j.job_key));
  }
  return out;
};

describe("アプリの種類と入れるジョブの見分け方", () => {
  it("Mac：/Applications のアプリを組み立てて置き換えるジョブだけ。読むだけ・開くだけ・組み立てだけの検査は入れるジョブではない", () => {
    expect(isMacInstallJob(wf(".upbeater/install.yml", INSTALL).jobs[0]!)).toBe(true);
    expect(isMacInstallJob(wf(".upbeater/probe.yml", PROBE).jobs[0]!)).toBe(false);
    expect(isMacInstallJob(wf(".upbeater/check.yml", CHECK).jobs[0]!)).toBe(false);
    const dist = `on: { manual: {} }\njobs:\n  b:\n    runs-on: macos\n    steps:\n      - distribute: { platform: macos, file: a.zip }\n`;
    expect(isMacInstallJob(wf(".upbeater/d.yml", dist).jobs[0]!)).toBe(true);
  });

  it("WORLD-rulers. の形：Mac は install.yml の mac だけ、iPhone は TestFlight（install.yml の iphone と重ねない）", () => {
    const p = planAfterMerge([wf(".upbeater/check.yml", CHECK), wf(".upbeater/install.yml", INSTALL), wf(".upbeater/probe.yml", PROBE), wf(".upbeater/testflight.yml", TESTFLIGHT())]);
    expect(p.kinds).toEqual(["mac", "iphone"]);
    expect(p.missing).toEqual([]);
    expect(p.installers).toEqual([
      { kind: "mac", file: ".upbeater/install.yml", jobs: ["mac"] },
      { kind: "iphone", file: ".upbeater/testflight.yml", jobs: ["iphone"] },
    ]);
  });

  it("TestFlight の定義が無ければ install-ios のジョブで iPhone に入れる。needs も一緒に動かす", () => {
    const withNeeds = INSTALL.replace("  iphone:\n", "  prep:\n    runs-on: linux\n    steps: [{ run: echo 用意 }]\n  iphone:\n    needs: prep\n");
    const p = planAfterMerge([wf(".upbeater/install.yml", withNeeds)]);
    expect(p.installers).toEqual([
      { kind: "mac", file: ".upbeater/install.yml", jobs: ["mac"] },
      { kind: "iphone", file: ".upbeater/install.yml", jobs: ["prep", "iphone"] },
    ]);
  });

  it("種類はあるのに入れる定義が無い（LIFElive の形：Mac を組み立てるだけ）→ missing。アプリの無いリポジトリは何も無い", () => {
    const p = planAfterMerge([wf(".upbeater/check.yml", CHECK), wf(".upbeater/testflight.yml", TESTFLIGHT())]);
    expect(p.kinds).toEqual(["mac", "iphone"]);
    expect(p.missing).toEqual(["mac"]);
    expect(planAfterMerge([wf(".upbeater/ci.yml", NPM)])).toEqual({ kinds: [], installers: [], missing: [] });
  });
});

describe("マージ後に Upbeater が Mac と iPhone の両方を起こす", () => {
  it("install.yml が manual だけでも、マージで Mac のジョブだけの実行を作る。TestFlight は push のまま 1 件", async () => {
    await registerRepo();
    const files = { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT(), ".upbeater/probe.yml": PROBE };
    const s = await merge("m1", files);
    const f = await byFile();
    expect(f[".upbeater/testflight.yml"]).toEqual({ n: 1, jobs: [["iphone"]] });
    expect(f[".upbeater/install.yml"]).toEqual({ n: 1, jobs: [["mac"]] });
    expect(f[".upbeater/probe.yml"]).toBeUndefined();
    const inst = (await runs()).find((r) => r.workflow_file === ".upbeater/install.yml");
    expect(inst).toMatchObject({ event: "push", branch: "main", sha: s });
    const op = await env.DB.prepare("SELECT detail FROM operations WHERE run_id = ? AND stage = 'created'").bind(inst.id).first<{ detail: string }>();
    expect(JSON.parse(op!.detail)).toMatchObject({ after_merge: "mac" });
  });

  it("両方とも manual だけなら、両方を起こす（iPhone は TestFlight だけ。install.yml の iphone は作らない）", async () => {
    await registerRepo();
    await merge("m2", { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT("{ manual: {} }") });
    const f = await byFile();
    expect(f[".upbeater/install.yml"]).toEqual({ n: 1, jobs: [["mac"]] });
    expect(f[".upbeater/testflight.yml"]).toEqual({ n: 1, jobs: [["iphone"]] });
  });

  it("push で既に動いた定義は重ねて起こさない（install.yml が push を聞いていれば全体が 1 件だけ）", async () => {
    await registerRepo();
    await merge("m3", { ".upbeater/install.yml": INSTALL.replace("  manual: {}", "  manual: {}\n  push: { branches: [main] }"), ".upbeater/testflight.yml": TESTFLIGHT() });
    const f = await byFile();
    expect(f[".upbeater/install.yml"]).toEqual({ n: 1, jobs: [["mac", "iphone"]] });
    expect(f[".upbeater/testflight.yml"]!.n).toBe(1);
  });

  it("同じコミットの Webhook がもう一度届いても（別の配信 ID）、二度目は起こさない", async () => {
    await registerRepo();
    const files = { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT("{ manual: {} }") };
    const s = await merge("m4", files);
    const again = await webhook("push", push(s));
    expect(again.status).toBe(202);
    const f = await byFile();
    expect(f[".upbeater/install.yml"]!.n).toBe(1);
    expect(f[".upbeater/testflight.yml"]!.n).toBe(1);
  });

  it("main の push を聞く定義は paths に従う（文書だけの変更では TestFlight を起こさない）。manual だけの Mac は必ず起こす", async () => {
    await registerRepo();
    const tf = TESTFLIGHT("{ push: { branches: [main], paths: ['app/**'] }, manual: {} }");
    await merge("m5", { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": tf }, { changed: ["docs/README.md"] });
    const f = await byFile();
    expect(f[".upbeater/testflight.yml"]).toBeUndefined();
    expect(f[".upbeater/install.yml"]).toEqual({ n: 1, jobs: [["mac"]] });
  });

  it("ほかの枝への push・タグでは起こさない", async () => {
    await registerRepo();
    await merge("b1", { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT("{ manual: {} }") }, { branch: "feature/x" });
    const s = await commit("t1", { ".upbeater/install.yml": INSTALL });
    await webhook("push", { ...push(s), ref: "refs/tags/v1.0.0" });
    expect(await runs()).toEqual([]);
  });

  it("アプリの無いリポジトリでは何も起こさず、知らせも残さない", async () => {
    await registerRepo();
    await merge("n1", { ".upbeater/ci.yml": NPM });
    expect((await runs()).map((r) => r.workflow_file)).toEqual([".upbeater/ci.yml"]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'after_merge'").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("続けてマージした時、まだ始まっていない古い Mac の入れ替えは取り消し、最新だけを入れる", async () => {
    await registerRepo();
    await merge("q1", { ".upbeater/install.yml": INSTALL });
    await merge("q2", { ".upbeater/install.yml": INSTALL });
    const inst = (await runs()).filter((r) => r.workflow_file === ".upbeater/install.yml");
    expect(inst).toHaveLength(2);
    expect(inst[0]).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect(inst[1].status).not.toBe("completed");
  });
});

describe("「検査は手元で行う」がオン（本番の既定）でも同じに効く", () => {
  beforeEach(() => {
    env.LOCAL_CHECKS = "1";
  });
  afterEach(() => {
    env.LOCAL_CHECKS = "0";
  });

  it("WORLD-rulers. の形：check（枝の指定の無い push）は動かさず、TestFlight と Mac の入れ替えは動く", async () => {
    await registerRepo();
    const check = CHECK.replace("on: { push: { branches: [main] } }", "on: { push: {}, manual: {} }");
    await merge("l1", { ".upbeater/check.yml": check, ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT(), ".upbeater/probe.yml": PROBE });
    const f = await byFile();
    expect(Object.keys(f).sort()).toEqual([".upbeater/install.yml", ".upbeater/testflight.yml"]);
    expect(f[".upbeater/install.yml"]).toEqual({ n: 1, jobs: [["mac"]] });
  });

  it("入れる定義が枝の指定の無い push だけを聞いていても（main では動かない）、マージで起こす。同じ定義の Mac と iPhone は 1 つの実行", async () => {
    await registerRepo();
    await merge("l2", { ".upbeater/install.yml": INSTALL.replace("  manual: {}", "  push: {}") });
    expect(await byFile()).toEqual({ ".upbeater/install.yml": { n: 1, jobs: [["mac", "iphone"]] } });
  });
});

describe("片方が無い・失敗した時の知らせ", () => {
  it("Mac の組み立てはあるのに入れる定義が無い：要対応として残す（マージ 1 回につき 1 件）", async () => {
    const id = await registerRepo();
    const s = await merge("x1", { ".upbeater/check.yml": CHECK, ".upbeater/testflight.yml": TESTFLIGHT() });
    await webhook("push", push(s)); // 再送でも増やさない
    const ops = (await env.DB.prepare("SELECT stage, status, needs_human, reason, detail FROM operations WHERE repo_id = ? AND kind = 'after_merge'").bind(id).all<any>()).results;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ stage: "missing", status: "failed", needs_human: 1 });
    expect(ops[0].reason).toContain("Mac");
    expect(JSON.parse(ops[0].detail)).toMatchObject({ kind: "mac", sha: s });
  });

  it("知らせの封筒：event.upbeater.notice（level error・日本語）。同じマージでは二度入れない", async () => {
    const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const e = { ...env, HUB_KEY_LOVERHETORIC: KEY, HUB_WORLDRULERS_URL: "https://relay.test/" } as Env;
    const a = { repo: "acme/widget", repoId: "r1", kind: "mac" as const, sha: "0123456789abcdef0123456789abcdef01234567" };
    expect(await queueMissingNotice(e, a)).toBe(true);
    expect(await queueMissingNotice(e, a)).toBe(false);
    const row = await env.DB.prepare("SELECT envelope FROM hub_outbox").first<{ envelope: string }>();
    const env1 = JSON.parse(row!.envelope);
    expect(env1).toMatchObject({ l: "event", f: "event.upbeater.notice", by: "upbeater", co: "loverhetoric", b: { level: "error" } });
    expect(env1.b.summary.length).toBeLessThanOrEqual(140);
    expect(env1.b.summary).toContain("acme/widget");
    expect(env1.b.summary).toContain("Mac");
    expect(env1.b.detail.length).toBeLessThanOrEqual(400);
    expect(typeof env1.sig).toBe("string");
    // 署名鍵が無い間は何もしない
    expect(await queueMissingNotice({ ...env, HUB_KEY_LOVERHETORIC: undefined } as Env, { ...a, sha: "f".repeat(40) })).toBe(false);
  });

  it("起こした Mac の入れ替えが失敗したら、今までの失敗の知らせ（event.upbeater.run.failed）で届く", async () => {
    const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const e = { ...env, HUB_KEY_LOVERHETORIC: KEY, HUB_WORLDRULERS_URL: "https://relay.test/" } as Env;
    await runHubOut(e, Date.now() - 10_000, async () => new Response("{}", { status: 200 }));
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await merge("f1", { ".upbeater/install.yml": INSTALL });
    const c = await claim(t);
    expect(c.body.job.name).toBe("Mac に入れる");
    await finish(t, c.body, "failure");
    // 同じ定義の iPhone（install-ios）は成功しても、実行は失敗として知らせる
    const c2 = await claim(t);
    expect(c2.body.job.name).toBe("iPhone に入れる");
    await finish(t, c2.body, "success");
    const sent: any[] = [];
    await runHubOut(e, Date.now() + 1000, async (_u, init) => (sent.push(JSON.parse(String(init.body))), new Response("{}", { status: 200 })));
    expect(sent.map((x) => [x.f, x.b.workflow])).toEqual([["event.upbeater.run.failed", ".upbeater/install.yml"]]);
  });
});

describe("やり直し（MCP after_merge）：取りこぼし・ハブの公開と同じ push の分", () => {
  it("既定の枝の最新のコミットで Mac・iPhone を起こす。2 回目は起こさない。push を聞く定義は起こさない", async () => {
    const me = await connectWithRepo("acme/widget");
    const deploy = NPM.replace("name: ci", "name: deploy");
    await mockCall("seed", { repo: "acme/widget", branch: "main", files: { ".upbeater/install.yml": INSTALL, ".upbeater/testflight.yml": TESTFLIGHT("{ manual: {} }"), ".upbeater/deploy.yml": deploy } });
    const r = await tool(me.access, "after_merge", { repo: "acme/widget" });
    expect(r).toMatchObject({ ok: true, kinds: ["mac", "iphone"], missing: [] });
    expect(r.runs.map((x: any) => x.workflow).sort()).toEqual([".upbeater/install.yml", ".upbeater/testflight.yml"]);
    const again = await tool(me.access, "after_merge", { repo: "acme/widget" });
    expect(again).toMatchObject({ ok: true, runs: [] });
    expect((await runs()).map((x) => x.workflow_file).sort()).toEqual([".upbeater/install.yml", ".upbeater/testflight.yml"]);
  });
});

describe("Mac の入れ替え専用の枠（install_only の受け取り）", () => {
  const claimInstall = async (token: string) => {
    const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ install_only: true }) });
    return { status: r.status, body: r.status === 204 ? null : ((await r.json()) as any) };
  };

  it("Mac の入れ替えのジョブだけを渡し、ほかのジョブは古くても渡さない", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": "on: { push: { branches: [main] } }\njobs:\n  build:\n    runs-on: linux\n    steps: [{ run: make }]\n" });
    expect((await claimInstall(t)).status).toBe(204);
    await pushAndRun("b", { ".upbeater/install.yml": INSTALL });
    const c = await claimInstall(t);
    expect(c.status).toBe(200);
    expect(c.body.job.job_key).toBe("mac");
    expect((await claimInstall(t)).status).toBe(204);
  });

  it("Xcode を指すだけの組み立てや iPhone に入れるジョブは、専用の枠に渡さない", () => {
    const job = (run: string) => ({ steps: [{ kind: "run" as const, run }] });
    const w = { file: ".upbeater/ci.yml", name: "ci" };
    const xcode = job("DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer\ncp a.plist b.plist\nxcodebuild test") as any;
    expect(isLocalMacInstallJob(w, xcode)).toBe(false);
    const ok = job("flutter build macos\nditto build/App.app /Applications/App.app") as any;
    expect(isLocalMacInstallJob(w, ok)).toBe(true);
    expect(isLocalMacInstallJob({ file: ".upbeater/testflight.yml", name: "testflight" }, ok)).toBe(false);
  });
});

describe("専用の枠：組の先頭と、スクリプトで入れ替えるジョブ", () => {
  const claimInstall = async (token: string) => {
    const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ install_only: true }) });
    return r.status === 204 ? null : ((await r.json()) as any);
  };
  const grouped = (name: string, job: string, run: string) => `name: ${name}
on: { push: { branches: [main] } }
jobs:
  ${job}:
    runs-on: linux
    concurrency: { group: component, cancel-in-progress: false }
    steps: [{ run: "${run}" }]
`;
  const INSTALL_RUN = "xcodebuild -scheme A build && ditto build/A.app /Applications/A.app";

  it("後ろに入れ替えを待たせている見張りを渡し、続けて入れ替えを渡す。見張りだけなら渡さない", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/watch.yml": grouped("watch", "watch", "bash watch.sh") });
    expect(await claimInstall(t)).toBeNull();
    await pushAndRun("b", { ".upbeater/put.yml": grouped("put", "put", INSTALL_RUN) });
    const watch = await claimInstall(t);
    expect(watch.job.job_key).toBe("watch");
    await finish(t, watch);
    expect((await claimInstall(t)).job.job_key).toBe("put");
  });

  it("組の後ろが入れ替えでなければ渡さない", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/watch.yml": grouped("watch", "watch", "bash watch.sh") });
    await pushAndRun("b", { ".upbeater/other.yml": grouped("other", "other", "make") });
    expect(await claimInstall(t)).toBeNull();
  });

  it("入れ替えのジョブがあれば、古い組の先頭より先に渡す", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/watch.yml": grouped("watch", "watch", "bash watch.sh") });
    await pushAndRun("b", { ".upbeater/put.yml": grouped("put", "put", INSTALL_RUN) });
    await pushAndRun("c", { ".upbeater/direct.yml": grouped("direct", "direct", INSTALL_RUN).replace("group: component", "group: direct") });
    expect((await claimInstall(t)).job.job_key).toBe("direct");
  });

  it("固定の一覧のジョブは、同じ定義の別のジョブが受け取り済みでも渡す", async () => {
    const repo = "loverhetoric-gif/lovers-factory.";
    await registerRepo({ repo });
    const t = await registerRunner(["linux"]);
    const files = { ".upbeater/update.yml": "name: update\non: { push: { branches: [main] } }\njobs:\n  check:\n    runs-on: linux\n    steps: [{ run: make }]\n  update:\n    runs-on: linux\n    steps: [{ run: bash scripts/install-mac.sh }]\n" };
    const merged = async (label: string) => {
      const s = await commit(label, files, { repo });
      await webhook("push", push(s, { repo }));
    };
    await merged("a");
    const first = [(await claim(t)).body, (await claim(t)).body];
    await finish(t, first.find((c) => c.job.job_key === "update"));
    // 前の実行の check は受け取り済みのまま、次の実行の update を渡す
    await merged("b");
    expect((await claimInstall(t)).job.job_key).toBe("update");
  });

  it.each([
    ["materialMINT. の常駐とメニューバー", "loverhetoric-gif/materialmint.", ".upbeater/install-mac.yml", "mac"],
    ["ChottoMatte. の収集ツールの常駐", "loverhetoric-gif/chottomatte.", ".upbeater/collector-install-mac.yml", "mac"],
    ["LIFElive. の Mac の道具", "loverhetoric-gif/lifelive.", ".upbeater/install-mac-tools.yml", "mac"],
    ["Upbeater の Runner", "loverhetoric-gif/upbeater", ".upbeater/runner-local.yml", "install"],
  ])("手順の文から分からない入れ替えは固定の一覧で専用の枠：%s", (_name, repo, file, job) => {
    expect(isScriptMacInstallJob(repo, file, job)).toBe(true);
  });

  it("固定の一覧はリポジトリ・定義・ジョブがそろった時だけ", () => {
    expect(isScriptMacInstallJob("loverhetoric-gif/upbeater", ".upbeater/hub-local.yml", "install")).toBe(true);
    expect(isScriptMacInstallJob("loverhetoric-gif/lovers-factory.", ".upbeater/update.yml", "update")).toBe(true);
    expect(isScriptMacInstallJob("loverhetoric-gif/lovers-factory.", ".upbeater/update.yml", "check")).toBe(false);
    expect(isScriptMacInstallJob("acme/widget", ".upbeater/update.yml", "update")).toBe(false);
  });
});

describe("専用の枠：種類（重くない・重い）と、入れ替えの前段の検査", () => {
  const claimInstall = async (token: string, lanes?: string[]) => {
    const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ install_only: true, install_lanes: lanes }) });
    return r.status === 204 ? null : ((await r.json()) as any);
  };
  const install = (name: string, heavy: string) => `name: ${name}
on: { push: { branches: [main] } }
jobs:
  ${name}:
    runs-on: linux
${heavy}    steps: [{ run: "xcodebuild -scheme A build && ditto build/A.app /Applications/A.app" }]
`;
  const LF = "loverhetoric-gif/lovers-factory.";
  const UPDATE = `name: update
on: { push: { branches: [main] }, pull_request: {} }
jobs:
  check:
    runs-on: linux
    steps: [{ run: make }]
  update:
    needs: check
    if: event != 'pull_request'
    runs-on: linux
    steps: [{ run: bash scripts/install-mac.sh }]
`;

  it("heavy: false でも xcodebuild の入れ替えは重い枠。空いていない種類は飛ばして、後ろの軽い入れ替えを渡す", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/big.yml": install("big", "    heavy: false\n") });
    await pushAndRun("b", { ".upbeater/small.yml": "name: small\non: { push: { branches: [main] } }\njobs:\n  small:\n    runs-on: linux\n    steps: [{ run: \"ditto A.app /Applications/A.app\" }]\n" });
    await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.top', 1) WHERE job_key = 'big'").run();
    await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.steps', json(?)) WHERE job_key = 'small'").bind(JSON.stringify([{ kind: "distribute", platform: "macos" }])).run();
    const small = await claimInstall(t, ["light"]);
    expect(small.job).toMatchObject({ job_key: "small", install_lane: "light" });
    expect(await claimInstall(t, ["light"])).toBeNull();
    const big = await claimInstall(t, ["light", "heavy"]);
    expect(big.job).toMatchObject({ job_key: "big", install_lane: "heavy", heavy: false });
  });

  it("種類を送らない古い Runner には、今までどおり渡して install_lane を付けない", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/big.yml": install("big", "") });
    const c = await claimInstall(t);
    expect(c.job.job_key).toBe("big");
    expect(c.job.install_lane).toBeUndefined();
  });

  it("Lovers-Factory. の check は、push の実行だけを、種類を送る Runner の重くない枠に渡す", async () => {
    await registerRepo({ repo: LF });
    const t = await registerRunner(["linux"]);
    const s = await commit("a", { ".upbeater/update.yml": UPDATE }, { repo: LF });
    await webhook("push", push(s, { repo: LF }));
    expect(await claimInstall(t)).toBeNull();
    expect(await claimInstall(t, ["heavy"])).toBeNull();
    await env.DB.prepare("UPDATE runs SET event = 'pull_request'").run();
    expect(await claimInstall(t, ["light", "heavy"])).toBeNull();
    await env.DB.prepare("UPDATE runs SET event = 'push'").run();
    const check = await claimInstall(t, ["light", "heavy"]);
    expect(check.job).toMatchObject({ job_key: "check", install_lane: "light" });
  });
});

describe("専用の枠と最優先の送信", () => {
  const claimInstall = async (token: string) => {
    const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ install_only: true }) });
    return (await r.json()) as any;
  };

  it("最優先の入れ替えを先に渡し、専用の枠で受け取った印を残す", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/install.yml": INSTALL });
    await pushAndRun("b", { ".upbeater/install-2.yml": INSTALL.replace("name: install", "name: install-2").replaceAll("install-mac", "install-mac-2") });
    const newest = (await env.DB.prepare("SELECT id FROM jobs WHERE job_key = 'mac' AND status = 'queued' ORDER BY created_at DESC, id DESC LIMIT 1").first<{ id: string }>())!.id;
    await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.top', 1) WHERE id = ?").bind(newest).run();
    expect((await claimInstall(t)).job.id).toBe(newest);
    const row = (await env.DB.prepare("SELECT claimed_at, json_extract(spec, '$.install_slot') AS slot FROM jobs WHERE id = ?").bind(newest).first<{ claimed_at: number; slot: number }>())!;
    expect(row.slot).toBe(row.claimed_at);
  });
});

describe("ほかのリポジトリで起こす入れ替え（HeavyWorker.・Sweeper.）", () => {
  const YML = ".upbeater/commons-component-update.yml";
  const DEF = `name: commons-component-update
on:
  manual:
    inputs:
      mode: { description: update }
jobs:
  update:
    runs-on: linux
    steps: [{ run: bash scripts/commons-component.sh update }]
`;
  const followed = async () => (await env.DB.prepare("SELECT r.actor, r.inputs FROM runs r JOIN repos p ON p.id = r.repo_id WHERE p.full_name = 'loverhetoric-gif/world-rulers.' AND r.workflow_file = ?").bind(YML).all<{ actor: string; inputs: string | null }>()).results;
  async function setup() {
    for (const repo of ["loverhetoric-gif/world-rulers.", "loverhetoric-gif/heavyworker.", "loverhetoric-gif/sweeper.", "loverhetoric-gif/heavyworker"]) {
      await mockCall("seed", { repo, branch: "main", files: repo.endsWith("world-rulers.") ? { [YML]: DEF } : {}, default: true });
      await registerRepo({ repo });
    }
  }
  const merged = (repo: string, label: string, opts: { branch?: string; sender?: string } = {}) => push(commit_sha(label), { repo, ...opts });
  const commit_sha = (label: string) => label.repeat(40).slice(0, 40);

  it("2 つのリポジトリの既定の枝への push で、mode を渡さずに起こす（Upbeater 自身のコミットでも）", async () => {
    await setup();
    await webhook("push", merged("loverhetoric-gif/heavyworker.", "a"));
    await webhook("push", merged("loverhetoric-gif/sweeper.", "b", { sender: "upbeater[bot]" }));
    const got = await followed();
    expect(got.length).toBe(2);
    for (const r of got) {
      expect(r.actor).toBe("hub:push");
      expect(JSON.parse(r.inputs ?? "{}")).toEqual({});
    }
  });

  it("ほかの枝・一覧に無いリポジトリ・同じ配信の再送では起こさない", async () => {
    await setup();
    await webhook("push", merged("loverhetoric-gif/heavyworker.", "c", { branch: "feature" }));
    await webhook("push", merged("loverhetoric-gif/heavyworker", "d"));
    expect((await followed()).length).toBe(0);
    await webhook("push", merged("loverhetoric-gif/heavyworker.", "e"), { delivery: "same-delivery" });
    await webhook("push", merged("loverhetoric-gif/heavyworker.", "e"), { delivery: "same-delivery" });
    expect((await followed()).length).toBe(1);
  });
});

