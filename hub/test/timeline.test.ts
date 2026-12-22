/** 時系列（docs/DESIGN.md「E. 画面」「D. 送っていない実行」）。公開が続けて止まった実例と同じ並び */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { listCases } from "../src/cases";
import { failureSentence } from "../src/failure-store";
import { listTimeline, timelineItem } from "../src/timeline";
import { logPrefix } from "../src/routes/runner";
import { OWNER, registerRepo } from "./helpers";
import a1 from "./fixtures/vitest-a1.txt?raw";
import a2 from "./fixtures/vitest-a2.txt?raw";
import b1 from "./fixtures/vitest-b.txt?raw";

const at = (h: number, m: number) => Date.UTC(2026, 11, 22, h - 9, m);
const NOW = at(18, 30);
const FILE = ".upbeater/deploy-relay.yml";
const DEF = (file: string, name: string, on: object = { push: { branches: ["main"] } }) => JSON.stringify({ file, name, on, env: {}, jobs: [] });
const STEPS = [{ kind: "uses", uses: "checkout" }, { kind: "run", name: "npm ci", run: "npm ci" }, { kind: "run", name: "試験", run: "npx vitest run" }, { kind: "run", name: "公開", run: "npx wrangler deploy" }, { kind: "run", name: "動いているか確かめる", run: "x" }];

async function run(repo: string, number: number, end: number, o: { ok?: boolean; log?: string; file?: string; name?: string; sha?: string; event?: string; start?: number } = {}) {
  const id = `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const start = o.start ?? end - 60_000;
  const file = o.file ?? FILE;
  await env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, ref, branch, sha, is_fork, status, conclusion, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'refs/heads/main', 'main', ?, 0, 'completed', ?, ?, ?)")
    .bind(id, OWNER, repo, number, file, o.name ?? "deploy-relay", o.event ?? "push", o.sha ?? `sha${number}`, o.ok ? "success" : "failure", start, end)
    .run();
  const st = (i: number) => (o.ok || i < 2 ? "success" : i === 2 ? "failure" : "skipped");
  const steps = Object.fromEntries(STEPS.map((s, i) => [i, { idx: i, name: s.name ?? s.uses, status: st(i), exit_code: 0, started_at: start + i * 1000, finished_at: i === 2 ? end : start + i * 1000 + 900 }]));
  await env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, needs, runs_on, spec, status, reason, attempt, claimed_at, finished_at, steps_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'deploy', 'リレーを公開', '[]', '[\"macos\"]', ?, ?, ?, 1, ?, ?, ?, ?, ?)")
    .bind(`j${number}`, OWNER, id, repo, JSON.stringify({ steps: STEPS, env: {}, secrets: [], timeout: 15, artifacts: [] }), o.ok ? "succeeded" : "failed", o.ok ? null : "手順 3「試験」が失敗しました（終了コード 1）", start, end, JSON.stringify(steps), start, end)
    .run();
  if (o.log) await env.BLOBS.put(`${logPrefix(OWNER, `j${number}`, 1)}00000001`, `${o.log}\n■ 結果：失敗\n`);
  return id;
}
const pr = (repo: string, n: number, title: string, merged: number | null, sha: string | null, branch = `b${n}`, created = at(12, 0)) =>
  env.DB.prepare("INSERT INTO cases (owner_id, repo_id, branch, pr_number, title, state, draft, merge_sha, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(OWNER, repo, branch, n, title, merged ? "merged" : "open", merged ? 0 : 1, sha, merged, created, merged ?? created)
    .run();
const define = (repo: string, file: string, name: string, on?: object) => env.DB.prepare("INSERT INTO workflows (id, owner_id, repo_id, file, commit_sha, name, definition, updated_at) VALUES (?, ?, ?, ?, 'x', ?, ?, 1)").bind(`w-${name}`, OWNER, repo, file, name, DEF(file, name, on)).run();

async function scene() {
  const repo = await registerRepo();
  await define(repo, FILE, "deploy-relay");
  await run(repo, 4375, at(17, 7), { ok: true });
  await run(repo, 4380, at(17, 17), { log: b1 });
  await run(repo, 4385, at(17, 28), { ok: true });
  await run(repo, 4400, at(18, 0), { ok: true });
  await run(repo, 4406, at(18, 11), { log: a2 });
  const last = await run(repo, 4411, at(18, 25), { log: a1 });
  await pr(repo, 625, "fix(relay): 答えを直す", at(17, 58), "sha4400");
  await pr(repo, 626, "fix(mac): 通知を足す", at(18, 10), "sha4406");
  await pr(repo, 627, "fix(relay,mac): 見出しをそろえる", at(18, 24), "sha4411");
  await pr(repo, 629, "test(relay): 試験の待ち方を直す", null, null, "fix/orders-settle", at(18, 20));
  return { repo, last };
}

describe("LOVE connect HUB へ送る理由", () => {
  it("ログの行を引用しない（画面・通知には出す）", async () => {
    const repo = await registerRepo();
    const row = async (id: string) => ({
      r: (await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<any>())!,
      j: (await env.DB.prepare("SELECT * FROM jobs WHERE run_id = ?").bind(id).all<any>()).results,
    });
    for (const [n, line] of [[1, "反映できません：顧客の一覧"], [2, "::error::顧客の一覧が壊れています"], [3, 'ERROR: syntax error at or near "顧客" (SQLSTATE 42601)']] as const) {
      const { r, j } = await row(await run(repo, n, at(12, n), { log: `▶ 手順 3：試験\n${line}\n✖ 失敗（終了コード 1）` }));
      expect(await failureSentence(env, r, j)).toContain("顧客");
      const sent = await failureSentence(env, r, j, { quote: false });
      expect(sent).not.toContain("顧客");
      expect(sent.length).toBeGreaterThan(8);
    }
  });
});

describe("時系列", () => {
  it("いつから・何が・なぜ止まっているかと、17:17 の失敗が解消済みと読める", async () => {
    const { last } = await scene();
    const t = await listTimeline(env, OWNER, { now: NOW });
    expect(t.stopped).toEqual([expect.objectContaining({ run_id: last, since: at(18, 0), text: "widget の公開が 18:00 から止まっています", sub: "同じ試験が 2 回続けて不合格。変更 2 件がまだ出ていません" })]);
    expect(t.done.map((d) => [d.run, d.text, d.change])).toEqual([
      [4411, "widget を公開できなかった", "見出しをそろえる"],
      [4406, "widget を公開できなかった", "通知を足す"],
      [4400, "widget を公開した", "答えを直す"],
      [4385, "widget を公開した", "コミット sha4385"],
      [4380, "widget を公開できなかった", "コミット sha4380"],
      [4375, "widget を公開した", "コミット sha4375"],
    ]);
    const [a, b, , , c] = t.done;
    expect(a!.failure).toMatchObject({
      what: "公開前の試験が 1 件不合格でした（4000 件中）",
      impact: "公開されていません。18:00 に公開した物が動いたままです",
      relation: "18:11 にも同じ失敗（2 回続けて）",
      next: "直す PR が開いています：#629「試験の待ち方を直す」（下書き）",
    });
    expect(a!.resolved).toBeUndefined();
    expect(b!.failure!.relation).toBe("18:25 にも同じ失敗（2 回続けて）");
    expect(b!.failure!.impact).toContain("18:00 に公開した物");
    expect(c!.resolved).toEqual({ at: at(17, 28), text: "17:28 の公開で解消" });
    expect(c!.failure!.relation).toBeNull();
    expect(t.apps[0]!.deploy).toMatchObject({ last_at: at(18, 0), unsent: 2, changes: ["見出しをそろえる", "通知を足す"] });
  });

  it("分析の結果はログと同じ場所に置き、SQLite には書かない。続きは before で読む", async () => {
    await scene();
    const sql: string[] = [];
    const DB = { prepare: (q: string) => (sql.push(q), env.DB.prepare(q)) } as unknown as D1Database;
    const p1 = await listTimeline({ ...env, DB }, OWNER, { now: NOW, limit: 3 });
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.filter((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q))).toEqual([]);
    expect(await env.BLOBS.get(`${logPrefix(OWNER, "j4411", 1)}failure.v1`)).not.toBeNull();
    const p2 = await listTimeline(env, OWNER, { now: NOW, limit: 3, before: p1.next_before! });
    expect([...p1.done, ...p2.done].map((d) => d.run)).toEqual([4411, 4406, 4400, 4385, 4380, 4375]);
  });

  it("1 つの実行の行は、時系列の行と同じ", async () => {
    await scene();
    const row = (await env.DB.prepare("SELECT * FROM runs WHERE number = 4411").first<any>())!;
    const t = await listTimeline(env, OWNER, { now: NOW });
    expect(await timelineItem(env, OWNER, row, { now: NOW })).toEqual(t.done[0]);
  });

  it("見送り（#4403 の形）は、済にも最後に送った時刻にも時系列にも入れない。list_cases でも済にしない", async () => {
    const { repo } = await scene();
    const file = ".upbeater/testflight.yml";
    await define(repo, file, "testflight", { schedule: ["*/10 * * * *"] });
    const id = "00000000-0000-4000-8000-000000004403";
    await env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, branch, sha, is_fork, status, conclusion, created_at, updated_at) VALUES (?, ?, ?, 4403, ?, 'testflight', 'schedule', 'main', 'sha4400', 0, 'completed', 'success', ?, ?)").bind(id, OWNER, repo, file, at(18, 2), at(18, 3)).run();
    for (const [key, needs, reason] of [["gate", "[]", "見送り（今回は動かす必要がありません）"], ["iphone", '["gate"]', "条件（if）に合いません"]]) {
      await env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, needs, runs_on, spec, status, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '{\"steps\":[]}', 'skipped', ?, 1, 1)").bind(`s-${key}`, OWNER, id, repo, key, key, needs, reason).run();
    }
    const t = await listTimeline(env, OWNER, { now: NOW });
    expect(t.done.some((d) => d.run === 4403)).toBe(false);
    expect(t.apps[0]!.testflight).toMatchObject({ last_at: null, note: "送った記録がありません" });
    const c = (await listCases(env, OWNER, { now: NOW })).find((x) => x.pr_number === 625)!;
    expect(c.stages.find((s) => s.key === "testflight")!.state).not.toBe("done");
    // 失敗の段の理由も、画面・通知と同じ文
    const f = (await listCases(env, OWNER, { now: NOW })).find((x) => x.pr_number === 627)!;
    expect(f.stages.find((s) => s.key === "deploy")).toMatchObject({ state: "failed", reason: "公開前の試験が 1 件不合格でした（4000 件中）" });
  });

  it("定期の実行の失敗（バックアップなど）は出し、成功は出さない。絞り込みはそのアプリだけ", async () => {
    const { repo } = await scene();
    const other = await registerRepo({ repo: "acme/web" });
    const file = ".upbeater/db-backup.yml";
    await define(other, file, "db-backup", { schedule: ["0 0 * * *"] });
    await run(other, 981, at(3, 0), { ok: true, file, name: "db-backup", event: "schedule" });
    await run(other, 982, at(4, 0), { file, name: "db-backup", event: "schedule" });
    const t = await listTimeline(env, OWNER, { now: NOW });
    expect(t.done.filter((d) => d.repo === "acme/web").map((d) => d.text)).toEqual(["web の「db-backup」が失敗した"]);
    expect(t.stopped.map((s) => s.text)).toContain("web の「db-backup」が 3:00 から止まっています");
    const only = await listTimeline(env, OWNER, { now: NOW, repoId: repo });
    expect(new Set([...only.done.map((d) => d.repo), ...only.stopped.map((s) => s.repo)])).toEqual(new Set(["acme/widget"]));
  });
});
