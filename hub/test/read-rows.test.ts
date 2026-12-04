// D1 の読み取り行数（meta.rows_read）を、索引の有無で比べる。本番と同じ規模の行数を入れて測る
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const INDEXES = ["jobs_queued", "jobs_claimed", "runs_owner_created", "operations_owner_id"];

async function seed() {
  const now = Date.now();
  const st: D1PreparedStatement[] = [];
  st.push(env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, default_branch, created_at) VALUES ('r1', 'o1', 'a/b', 'main', 1)"));
  for (let i = 0; i < 1900; i++)
    st.push(
      env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES (?, 'o1', 'r1', ?, 'w.yml', 'w', 'push', 's', 'completed', ?, ?)").bind(
        `run${i}`,
        i,
        now - i,
        now - i,
      ),
    );
  for (let i = 0; i < 3300; i++)
    st.push(
      env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, runner_id, created_at, updated_at) VALUES (?, 'o1', ?, 'r1', 'j', 'j', '[]', '{}', 'succeeded', ?, ?, ?)").bind(
        `job${i}`,
        `run${i % 1900}`,
        i % 2 ? "n1" : null,
        now - i,
        now - i,
      ),
    );
  for (let i = 0; i < 14800; i++)
    st.push(env.DB.prepare("INSERT INTO operations (owner_id, kind, stage, status, needs_human, created_at) VALUES ('o1', 'job', 's', 'ok', 0, ?)").bind(now - i));
  for (let i = 0; i < st.length; i += 500) await env.DB.batch(st.slice(i, i + 500));
}

const QUERIES: Record<string, { sql: string; binds?: unknown[] }> = {
  "Cron: sweepJobs（claimed を探す）": { sql: "SELECT * FROM jobs WHERE status = 'claimed'" },
  "Cron: noticeWaitingJobs（queued を探す）": { sql: "SELECT * FROM jobs WHERE status = 'queued' AND waiting_notified = 0 AND created_at < ?", binds: [Date.now()] },
  "Runner: claim（queued を古い順に 1 件）": {
    sql: "SELECT j.id FROM jobs j WHERE j.owner_id = 'o1' AND j.status = 'queued' AND (NULL IS NULL OR j.id = NULL) ORDER BY j.created_at, j.id LIMIT 1",
  },
  "MCP: list_runners（Runner の動作中ジョブ）": { sql: "SELECT json_group_array(j.id) FROM jobs j WHERE j.runner_id = 'n1' AND j.status = 'claimed'" },
  "MCP: list_runs（新しい順 20 件）": {
    sql: "SELECT x.id FROM runs x JOIN repos r ON r.id = x.repo_id WHERE x.owner_id = 'o1' ORDER BY x.created_at DESC LIMIT 20",
  },
  "MCP: list_operations（新しい順 30 件）": {
    sql: "SELECT o.id FROM operations o LEFT JOIN repos r ON r.id = o.repo_id WHERE o.owner_id = 'o1' ORDER BY o.id DESC LIMIT 30",
  },
};

describe("D1 読み取り行数", () => {
  it("索引の前後で比べる", async () => {
    await seed();
    const measure = async () => {
      const out: Record<string, number> = {};
      for (const [name, q] of Object.entries(QUERIES)) {
        const r = await env.DB.prepare(q.sql).bind(...(q.binds ?? [])).all();
        out[name] = (r.meta as { rows_read?: number }).rows_read ?? -1;
      }
      return out;
    };
    const after = await measure();
    for (const i of INDEXES) await env.DB.exec(`DROP INDEX ${i}`);
    const before = await measure();
    console.log("READROWS " + JSON.stringify({ before, after }, null, 1));
    for (const k of Object.keys(QUERIES)) expect(after[k]).toBeLessThanOrEqual(before[k]!);
  });
});
