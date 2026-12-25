// 公開の時の試験の省略（world-rulers/SPEC-878。src/tested.ts）
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createGitHubClient, parseRepo } from "../src/github";
import { handleClaim } from "../src/routes/runner";
import { skipTested, testedEvidence, type Evidence } from "../src/tested";
import { parseWorkflow, type Step } from "../src/workflow";
import { commit, mock, ORIGIN, push, registerRepo, registerRunner, REPO, sha, webhook } from "./helpers";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const FILE = ".upbeater/check.yml";
const PASSED = { state: "passed", run: "run_abc-1", file: FILE, place: "cloud", at: 1 };
const DEPLOY = `on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: linux
    steps:
      - uses: checkout
      - { name: 試験, run: npm test, working-directory: relay, tested-by: ${FILE} }
      - { name: 公開, run: npx wrangler deploy }
`;

/** main に基の中身を置き、枝の PR を squash でマージする。behind＝枝を切った後に main が進んだ（マージの中身が枝の先頭と変わる） */
async function merged(o: { behind?: boolean } = {}) {
  await commit("base", { ".upbeater/deploy.yml": DEPLOY, "a.txt": "1" });
  await mock("commit", { repo: REPO, branch: "feature", sha: sha("head"), parents: [sha("base")], files: { ".upbeater/deploy.yml": DEPLOY, "a.txt": "2" } });
  if (o.behind) await mock("commit", { repo: REPO, branch: "main", sha: sha("other"), parents: [sha("base")], files: { ".upbeater/deploy.yml": DEPLOY, "a.txt": "1", "b.txt": "x" } });
  const gh = createGitHubClient(env as Env);
  const pr = await gh.createPull(parseRepo(REPO), { head: "feature", base: "main", title: "t", body: "" });
  if (pr === "exists") throw new Error("PR を作れない");
  const m = await gh.mergePull(parseRepo(REPO), pr.number, { sha: sha("head"), method: "squash" });
  if (!m.merged) throw new Error(m.message);
  return { sha: m.sha, pr: pr.number };
}
const look = (s: string, ask: (repo: string, sha: string) => Promise<Record<string, unknown> | null>, timeoutMs?: number) => testedEvidence(env as Env, REPO, "main", s, { ask, timeoutMs });

describe("合格の証拠", () => {
  it("マージした中身が PR の先頭と同じで、合格の記録があれば、証拠を返す。聞くのは PR の先頭のコミット", async () => {
    const m = await merged();
    const ask = vi.fn(async () => PASSED);
    expect(await look(m.sha, ask)).toEqual({ file: FILE, run: "run_abc-1", head: sha("head"), pr: m.pr, place: "cloud" });
    expect(ask).toHaveBeenCalledExactlyOnceWith(REPO, sha("head"));
  });

  it("main が先に進んでいて中身が変わった時は、記録を聞かずに試験する", async () => {
    const m = await merged({ behind: true });
    const ask = vi.fn(async () => PASSED);
    expect(await look(m.sha, ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it("PR のマージでないコミットは試験する", async () => {
    await merged();
    const s = await commit("direct", { "a.txt": "3" });
    expect(await look(s, async () => PASSED)).toBeNull();
    // マージの前の PR の先頭のコミットも、マージのコミットではない
    expect(await look(sha("head"), async () => PASSED)).toBeNull();
  });

  it.each<[string, () => Promise<Record<string, unknown> | null>]>([
    ["記録が無い", async () => ({ state: "none" })],
    ["返事が無い", async () => null],
    ["不合格の", async () => ({ ...PASSED, state: "failed" })],
    ["番号の形が違う", async () => ({ ...PASSED, run: "x'; rm -rf /; '" })],
    ["定義が無い", async () => ({ ...PASSED, file: undefined })],
    ["例外の", async () => Promise.reject(new Error("x"))],
    ["時間切れの", () => new Promise(() => {})],
  ])("%s時は試験する", async (_n, ask) => {
    const m = await merged();
    expect(await look(m.sha, ask, 300)).toBeNull();
  });
});

describe("手順の置き換え", () => {
  const ev: Evidence = { file: FILE, run: "r1", head: sha("head"), pr: 7, place: "mac" };
  it("同じ検査の定義を指す手順だけを省く", () => {
    const steps: Step[] = [
      { kind: "uses", uses: "checkout" },
      { kind: "run", name: "試験", run: "npm test", workingDirectory: "relay", testedBy: FILE },
      { kind: "run", run: "npm run other", testedBy: ".upbeater/other.yml" },
      { kind: "run", run: "deploy" },
    ];
    const out = skipTested(steps, ev);
    expect([out[0], out[2], out[3]]).toEqual([steps[0], steps[2], steps[3]]);
    expect(out[1]).toEqual({ kind: "run", name: "試験", testedBy: FILE, run: `echo '同じ中身が合格済みのため、試験を省きました（PR #7 の ${sha("head").slice(0, 12)}・Macで実行・記録 r1）'` });
  });
});

describe("定義の tested-by", () => {
  const parse = (step: string) => parseWorkflow("a.yml", `on: push\njobs:\n  b:\n    runs-on: linux\n    steps:\n      - ${step}\n`);
  it("run の手順に書ける", () => {
    const p = parse(`{ run: npm test, tested-by: ${FILE} }`);
    expect(p.ok && p.workflow.jobs[0]!.steps[0]).toMatchObject({ kind: "run", testedBy: FILE });
  });
  it.each([
    ["uses の手順", `{ uses: checkout, tested-by: ${FILE} }`],
    ["検査の定義でない場所", "{ run: npm test, tested-by: check }"],
    ["値を出す手順（id）", `{ id: t, run: npm test, tested-by: ${FILE} }`],
    ["空", "{ run: npm test, tested-by: '' }"],
  ])("%sには書けない", (_n, step) => {
    expect(parse(step).ok).toBe(false);
  });
});

describe("Runner への受け渡し", () => {
  async function claimed(reply: Record<string, unknown>) {
    await registerRepo();
    const token = await registerRunner(["linux"]);
    const m = await merged();
    expect((await webhook("push", push(m.sha))).status).toBeLessThan(300);
    const asked: any[] = [];
    const relay = { fetch: async (_u: string, i: RequestInit) => (asked.push(JSON.parse(String(i.body))), Response.json({ ok: true, id: "x", b: reply })) };
    const e = { ...env, HUB_KEY_LOVERHETORIC: KEY, HUB_WORLDRULERS_URL: "https://relay.test", WORLDRULERS_RELAY: relay } as unknown as Env;
    const r = await handleClaim(new Request(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }), e);
    expect(r.status).toBe(200);
    return { job: (await r.json()) as any, asked, sha: m.sha };
  }

  it("合格の記録があれば、試験だけを省いて渡し、根拠を操作の記録に残す", async () => {
    const { job, asked } = await claimed(PASSED);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ l: "api", f: "api.worldrulers.test.state", by: "upbeater", b: { repo: REPO, sha: sha("head") } });
    expect(job.steps.map((s: any) => s.run ?? s.uses)).toEqual(["checkout", expect.stringContaining("試験を省きました"), "npx wrangler deploy"]);
    const op = await env.DB.prepare("SELECT detail FROM operations WHERE stage = 'claimed'").first<{ detail: string }>();
    expect(JSON.parse(op!.detail).tested).toMatchObject({ run: "run_abc-1", file: FILE, head: sha("head") });
  });

  it("記録が無ければ、試験をそのまま渡す", async () => {
    const { job } = await claimed({ state: "none" });
    expect(job.steps.map((s: any) => s.run ?? s.uses)).toEqual(["checkout", "npm test", "npx wrangler deploy"]);
  });
});
