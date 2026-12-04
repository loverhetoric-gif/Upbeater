// D1 の書き込み行数（meta.rows_written）を減らした変更の確かめ（docs/DESIGN.md「D1 の書き込み行を減らす」）
// ・jobs の索引を部分索引にしても、どの問い合わせも jobs の全件を走査しない（EXPLAIN QUERY PLAN）
// ・ジョブ 1 件の一生で書く行数が、変更前の索引より少ない
// ・ログの台帳・手順の状態を D1 の別の表に書かない。古いジョブ（台帳・steps 表にある分）も読める
// ・GitHub への結果表示の待ち行列：同じ中身を書き直さない。番号の再使用で新しい表示を消さない
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { flushChecks } from "../src/checks";
import type { CheckRunInput, GitHubClient } from "../src/github";
import { assembleLogs } from "../src/routes/runner";
import type { JobRow } from "../src/env";
import { claim, jobCall, ORIGIN, pushAndRun, registerRepo, registerRunner } from "./helpers";
import { connectWithRepo, mockCall, tool } from "./mcp-helpers";

const one = `on: { push: { branches: [main] }, manual: {} }\njobs:\n  build:\n    runs-on: linux\n    steps: [{ run: make }, { run: test }]\n`;

/** jobs を読み書きする問い合わせ（hub/src のすべて。増やしたらここにも足す） */
const JOB_QUERIES: string[] = [
  "SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at, id",
  "SELECT * FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND id != ? AND created_at < ? AND status IN ('waiting', 'blocked', 'queued', 'claimed')",
  "SELECT COUNT(*) AS n FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND id != ? AND (status IN ('queued', 'claimed') OR (status = 'blocked' AND created_at < ?))",
  "SELECT COUNT(*) AS n FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND status IN ('queued', 'claimed')",
  "SELECT * FROM jobs WHERE repo_id = ? AND concurrency_group = ? AND status = 'blocked' ORDER BY created_at, id LIMIT 1",
  "SELECT * FROM jobs WHERE id = ?",
  "SELECT * FROM jobs WHERE id = ? AND owner_id = ?",
  "SELECT * FROM jobs WHERE status = 'claimed'",
  "SELECT * FROM jobs WHERE status = 'queued' AND waiting_notified = 0 AND created_at < ?",
  "SELECT name, reason FROM jobs WHERE run_id = ? AND status = 'failed' ORDER BY COALESCE(finished_at, updated_at) LIMIT 1",
  "SELECT j.id AS job_id, j.steps_json FROM jobs j LEFT JOIN runners n ON n.id = j.runner_id WHERE j.run_id = ? ORDER BY j.created_at",
  "SELECT s.job_id FROM steps s JOIN jobs j ON j.id = s.job_id AND j.attempt = s.attempt WHERE j.run_id = ? AND j.steps_json IS NULL ORDER BY s.idx",
  "SELECT id, job_key, name, status FROM jobs WHERE run_id = ? ORDER BY created_at",
  "SELECT n.id, (SELECT json_group_array(json_object('job_id', j.id, 'name', j.name)) FROM jobs j WHERE j.runner_id = n.id AND j.status = 'claimed') AS running FROM runners n WHERE n.owner_id = ? ORDER BY n.name",
  `SELECT j.* FROM jobs j WHERE j.status = 'queued' AND j.updated_at < ? AND (j.cloud_dispatched_at IS NULL OR j.cloud_dispatched_at < ?)
     AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?))) ORDER BY j.created_at LIMIT 10`,
  "SELECT r.sha, r.status FROM runs r JOIN jobs j ON j.run_id = r.id WHERE j.id = ?",
  `UPDATE jobs SET status = 'claimed', steps_json = NULL WHERE id = (
     SELECT j.id FROM jobs j WHERE j.owner_id = ? AND j.status = 'queued' AND (? IS NULL OR j.id = ?)
       AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?)))
     ORDER BY j.created_at, j.id LIMIT 1) AND status = 'queued'`,
  "UPDATE jobs SET heartbeat_at = ?, updated_at = ?, steps_json = COALESCE(?, steps_json) WHERE id = ? AND status = 'claimed'",
  "UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status = 'claimed'",
];

/** 変更前（migration 0017 まで）の jobs の索引 */
const OLD_INDEXES = [
  "CREATE INDEX jobs_queue ON jobs (owner_id, status, created_at)",
  "CREATE INDEX jobs_status ON jobs (status, created_at)",
  "CREATE INDEX jobs_runner ON jobs (runner_id, status)",
  "CREATE INDEX jobs_run_status ON jobs (run_id, status)",
  "CREATE INDEX jobs_group_all ON jobs (repo_id, concurrency_group, status)",
];

async function seedRun() {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, default_branch, created_at) VALUES ('p', 'o', 'a/b', 'main', 1)"),
    env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES ('r', 'o', 'p', 1, 'w', 'w', 'push', 's', 'queued', 1, 1)"),
  ]);
}

/** ジョブ 1 件の一生（作成 → 待ち行列 → 受け取り → 心拍 2 回 → 終了）で書く行数 */
async function lifecycleRows(id: string, group: string | null): Promise<Record<string, number>> {
  const w = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).run()).meta.rows_written ?? -1;
  const steps = '{"0":{"idx":0,"name":"make","status":"success","exit_code":0,"started_at":1,"finished_at":2}}';
  const out: Record<string, number> = {};
  out.insert = await w(
    "INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, concurrency_group, status, created_at, updated_at) VALUES (?, 'o', 'r', 'p', 'k', 'n', '[]', '{}', ?, 'waiting', 1, 1)",
    id,
    group,
  );
  out.queued = await w("UPDATE jobs SET status = 'queued', reason = NULL, updated_at = 2 WHERE id = ?", id);
  out.claimed = await w("UPDATE jobs SET status = 'claimed', runner_id = 'n1', attempt = attempt + 1, steps_json = NULL, updated_at = 3 WHERE id = ? AND status = 'queued'", id);
  out.heartbeat = (await w("UPDATE jobs SET heartbeat_at = 4, updated_at = 4, steps_json = COALESCE(?, steps_json) WHERE id = ? AND status = 'claimed'", steps, id)) * 2;
  out.completed = await w("UPDATE jobs SET status = 'succeeded', finished_at = 5, updated_at = 5, steps_json = COALESCE(?, steps_json) WHERE id = ? AND status = 'claimed'", steps, id);
  out.total = Object.values(out).reduce((a, b) => a + b, 0);
  return out;
}

describe("jobs の索引（部分索引）", () => {
  it("どの問い合わせも jobs の全件を走査しない（部分索引の走査は、待ち・実行中の分だけなので可）", async () => {
    for (const q of JOB_QUERIES) {
      const plan = (
        await env.DB.prepare("EXPLAIN QUERY PLAN " + q)
          .bind(...Array((q.match(/\?/g) ?? []).length).fill("x"))
          .all<{ detail: string }>()
      ).results.map((r) => r.detail);
      const full = plan.filter((d) => /^SCAN (jobs|j)\b/.test(d) && !/USING (COVERING )?INDEX jobs_(queued|claimed)\b/.test(d));
      expect(full, `${q}\n${plan.join(" / ")}`).toEqual([]);
    }
  });

  it("ジョブ 1 件の一生で書く行数が、変更前の索引より少ない", async () => {
    await seedRun();
    const after = { plain: await lifecycleRows("a1", null), grouped: await lifecycleRows("a2", "g") };
    // 変更前の索引に戻して測る
    for (const s of ["DROP INDEX jobs_queued", "DROP INDEX jobs_claimed", "DROP INDEX jobs_group", ...OLD_INDEXES]) await env.DB.prepare(s).run();
    const before = { plain: await lifecycleRows("b1", null), grouped: await lifecycleRows("b2", "g") };
    console.log("WRITEROWS " + JSON.stringify({ before, after }));
    expect(after.plain.total!).toBeLessThanOrEqual(before.plain.total! / 2);
    expect(after.grouped.total!).toBeLessThan(before.grouped.total!);
    // 心拍は 1 行（手順の状態を載せても増えない）
    expect(after.plain.heartbeat).toBe(2);
  });
});

describe("ログの台帳を D1 に書かない", () => {
  it("断片は R2 だけに置き、確かめ済みの通番（acked）の続きなら一覧を取らずに答える", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one });
    const c = (await claim(t)).body;
    const send = (body: unknown) => jobCall(t, c.job.id, c.job_token, "logs", body);
    expect((await send({ chunks: [{ seq: 1, text: "一\n" }, { seq: 2, text: "二\n" }], last_seq: 2, acked: 0 })).body).toMatchObject({ contiguous_through: 2, missing: [] });
    expect((await send({ chunks: [{ seq: 3, text: "三\n" }], last_seq: 3, acked: 2 })).body).toMatchObject({ contiguous_through: 3, missing: [] });
    // 続きでない（acked より前の通番を含む）時は、R2 の一覧で確かめる
    expect((await send({ chunks: [{ seq: 5, text: "五\n" }], last_seq: 5, acked: 3 })).body).toMatchObject({ contiguous_through: 3, missing: [4] });
    expect((await send({ chunks: [{ seq: 4, text: "四\n" }], last_seq: 5, acked: 3 })).body).toMatchObject({ contiguous_through: 5, missing: [] });
    const done = await jobCall(t, c.job.id, c.job_token, "complete", { conclusion: "success", last_seq: 5 });
    expect(done.body.missing).toEqual([]);
    const job = (await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(c.job.id).first<JobRow>())!;
    expect(await assembleLogs(env, job)).toBe("一\n二\n三\n四\n五\n");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM log_chunks").first<{ n: number }>())!.n).toBe(0);
  });

  it("回 1 の一覧に回 10 の断片を混ぜない（前置きを / で終える）", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one });
    const c = (await claim(t)).body;
    await jobCall(t, c.job.id, c.job_token, "logs", { chunks: [{ seq: 1, text: "回1\n" }], last_seq: 1 });
    await env.BLOBS.put(`logs/owner1/${c.job.id}/10/00000001`, "回10\n");
    const job = (await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(c.job.id).first<JobRow>())!;
    expect(await assembleLogs(env, job, 1)).toBe("回1\n");
  });

  it("台帳を D1 に書いていた頃のジョブ（R2 の一覧に無い）は、従来の log_chunks から読む", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one });
    const c = (await claim(t)).body;
    await env.BLOBS.put("legacy/a", "古い一\n");
    await env.BLOBS.put("legacy/b", "古い二\n");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO log_chunks (owner_id, job_id, attempt, seq, r2_key, size, created_at) VALUES ('owner1', ?, 1, 1, 'legacy/a', 1, 1)").bind(c.job.id),
      env.DB.prepare("INSERT INTO log_chunks (owner_id, job_id, attempt, seq, r2_key, size, created_at) VALUES ('owner1', ?, 1, 2, 'legacy/b', 1, 1)").bind(c.job.id),
    ]);
    const job = (await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(c.job.id).first<JobRow>())!;
    expect(await assembleLogs(env, job)).toBe("古い一\n古い二\n");
  });
});

describe("手順の状態をジョブの行にまとめる", () => {
  async function setup() {
    const me = await connectWithRepo("acme/widget");
    await mockCall("seed", { repo: "acme/widget", branch: "main", files: { ".upbeater/ci.yml": one } });
    const { code } = (await (
      await SELF.fetch(`${ORIGIN}/v1/admin/runner-codes`, {
        method: "POST",
        headers: { authorization: "Bearer test-admin-token", "content-type": "application/json" },
        body: JSON.stringify({ owner_id: me.owner }),
      })
    ).json()) as any;
    const reg = (await (await SELF.fetch(`${ORIGIN}/v1/runners/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "mac", labels: ["linux"] }) })).json()) as any;
    const r = await tool(me.access, "run_workflow", { repo: "acme/widget", workflow: ".upbeater/ci.yml" });
    const runId = r.runs[0].id ?? r.runs[0].run_id;
    const c = await claim(reg.token);
    return { me, token: reg.token as string, c: c.body, runId: runId as string };
  }
  const stepsOf = async (access: string, runId: string) => (await tool(access, "get_run", { run_id: runId })).jobs[0].steps;

  it("受け取りの応答で batch を知らせ、心拍で実行中の手順、終了の報告で全手順を書く（steps 表には書かない）", async () => {
    const { me, token, c, runId } = await setup();
    expect(c.steps_report).toBe("batch");
    await jobCall(token, c.job.id, c.job_token, "heartbeat", { steps: [{ index: 0, name: "make", status: "running", started_at: 1000 }] });
    expect(await stepsOf(me.access, runId)).toEqual([{ attempt: 1, idx: 0, name: "make", status: "running", exit_code: null, started_at: 1000, finished_at: null }]);
    // 手順の状態を載せない心拍（古い形）は、前の状態を消さない
    await jobCall(token, c.job.id, c.job_token, "heartbeat");
    expect(await stepsOf(me.access, runId)).toHaveLength(1);
    await jobCall(token, c.job.id, c.job_token, "complete", {
      conclusion: "failure",
      last_seq: 0,
      steps: [
        { index: 0, name: "make", status: "success", exit_code: 0, started_at: 1000, finished_at: 2000 },
        { index: 1, name: "test", status: "failure", exit_code: 2, started_at: 2000, finished_at: 3000 },
      ],
    });
    expect(await stepsOf(me.access, runId)).toEqual([
      { attempt: 1, idx: 0, name: "make", status: "success", exit_code: 0, started_at: 1000, finished_at: 2000 },
      { attempt: 1, idx: 1, name: "test", status: "failure", exit_code: 2, started_at: 2000, finished_at: 3000 },
    ]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM steps").first<{ n: number }>())!.n).toBe(0);
  });

  it("古い Runner の手順ごとの報告（/steps）も受け付け、開始の時刻を保つ", async () => {
    const { me, token, c, runId } = await setup();
    await jobCall(token, c.job.id, c.job_token, "steps", { index: 0, name: "make", status: "running" });
    const s1 = (await stepsOf(me.access, runId))[0];
    expect(s1).toMatchObject({ idx: 0, name: "make", status: "running", finished_at: null });
    await jobCall(token, c.job.id, c.job_token, "steps", { index: 0, name: "make", status: "success", exit_code: 0 });
    await jobCall(token, c.job.id, c.job_token, "steps", { index: 1, name: "test", status: "skipped" });
    const s = await stepsOf(me.access, runId);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ idx: 0, status: "success", exit_code: 0, started_at: s1.started_at });
    expect(s[0].finished_at).toBeGreaterThanOrEqual(s1.started_at);
    expect(s[1]).toMatchObject({ idx: 1, name: "test", status: "skipped" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM steps").first<{ n: number }>())!.n).toBe(0);
  });

  it("steps_json の無い古いジョブは、従来の steps 表から読む。再実行の受け取りで前の回の手順を消す", async () => {
    const { me, token, c, runId } = await setup();
    await env.DB.prepare("INSERT INTO steps (owner_id, job_id, attempt, idx, name, status, exit_code, started_at, finished_at) VALUES (?, ?, 1, 0, '古い手順', 'success', 0, 1, 2)").bind(me.owner, c.job.id).run();
    expect(await stepsOf(me.access, runId)).toEqual([{ attempt: 1, idx: 0, name: "古い手順", status: "success", exit_code: 0, started_at: 1, finished_at: 2 }]);
    await jobCall(token, c.job.id, c.job_token, "complete", { conclusion: "failure", last_seq: 0, steps: [{ index: 0, name: "make", status: "failure", exit_code: 1, started_at: 5, finished_at: 6 }] });
    expect((await stepsOf(me.access, runId))[0].name).toBe("make");
    await tool(me.access, "rerun", { run_id: runId });
    const again = (await claim(token)).body;
    expect(again.job.attempt).toBe(2);
    expect(await stepsOf(me.access, runId)).toEqual([]);
  });
});

describe("GitHub への結果表示の待ち行列", () => {
  const payload = (title: string): CheckRunInput => ({ name: "ci / build", head_sha: "a".repeat(40), external_id: "t", status: "queued", output: { title, summary: "s" } });

  it("同じ中身が送られずに残っていれば書き直さない。sqlite_sequence を書かない", async () => {
    const { enqueueCheck } = await import("../src/checks");
    await registerRepo();
    const repo = (await env.DB.prepare("SELECT * FROM repos").first<any>())!;
    await enqueueCheck(env, repo, "t1", payload("待ち"), 1);
    await enqueueCheck(env, repo, "t1", payload("待ち"), 2);
    const rows = (await env.DB.prepare("SELECT target, created_at FROM check_updates").all<any>()).results;
    expect(rows).toEqual([{ target: "t1", created_at: 1 }]);
    await enqueueCheck(env, repo, "t1", payload("新しい"), 3);
    expect((await env.DB.prepare("SELECT payload FROM check_updates").all<any>()).results.map((r) => JSON.parse(r.payload).output.title)).toEqual(["新しい"]);
    expect(await env.DB.prepare("SELECT 1 FROM sqlite_sequence WHERE name = 'check_updates'").first()).toBeNull();
  });

  it("送っている間に同じ番号で新しい表示が積まれても、それを消さない", async () => {
    const { enqueueCheck } = await import("../src/checks");
    await registerRepo();
    const repo = (await env.DB.prepare("SELECT * FROM repos").first<any>())!;
    await enqueueCheck(env, repo, "t1", payload("古い"));
    const sent: string[] = [];
    const gh = {
      async createCheckRun(_r: unknown, p: CheckRunInput) {
        sent.push(p.output!.title);
        // 送っている間に新しい表示が積まれる：古い行が消え、最大の番号が再使用される
        if (sent.length === 1) await enqueueCheck(env, repo, "t1", payload("新しい"));
        return 7;
      },
      async updateCheckRun(_r: unknown, _id: number, p: CheckRunInput) {
        sent.push(p.output!.title);
      },
    } as unknown as GitHubClient;
    await flushChecks(env, { gh });
    const left = (await env.DB.prepare("SELECT id, payload FROM check_updates").all<any>()).results;
    expect(left.map((r) => JSON.parse(r.payload).output.title)).toEqual(["新しい"]);
    await flushChecks(env, { gh });
    expect(sent).toEqual(["古い", "新しい"]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM check_updates").first<{ n: number }>())!.n).toBe(0);
  });
});
