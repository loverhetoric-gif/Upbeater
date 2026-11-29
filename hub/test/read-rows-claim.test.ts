// Runner の受け取り（5 秒ごと）と Cron の読み取り行数（meta.rows_read）を測る
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function seed() {
  const now = Date.now();
  const st: D1PreparedStatement[] = [];
  for (let i = 0; i < 40; i++) st.push(env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, default_branch, created_at) VALUES (?, 'o1', ?, 'main', 1)").bind(`r${i}`, `a/b${i}`));
  st.push(env.DB.prepare("INSERT INTO runners (id, owner_id, name, labels, token_hash, ephemeral, created_at, last_seen_at) VALUES ('n1', 'o1', 'mac', '[\"macos\"]', 'th', 0, 1, 1)"));
  for (let i = 0; i < 1900; i++)
    st.push(
      env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES (?, 'o1', ?, ?, 'w.yml', 'w', 'push', 's', 'completed', ?, ?)").bind(`run${i}`, `r${i % 40}`, i, now - i, now - i),
    );
  for (let i = 0; i < 3300; i++)
    st.push(
      env.DB.prepare("INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, created_at, updated_at) VALUES (?, 'o1', ?, ?, 'j', 'j', '[\"macos\"]', '{}', 'succeeded', ?, ?)").bind(`job${i}`, `run${i % 1900}`, `r${i % 40}`, now - i, now - i),
    );
  for (let i = 0; i < st.length; i += 500) await env.DB.batch(st.slice(i, i + 500));
}

const Q: Record<string, { sql: string; binds?: unknown[] }> = {
  "Runner 認証": { sql: "SELECT id, owner_id, name, labels, job_id FROM runners WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", binds: ["th", Date.now()] },
  "Runner last_seen 更新": { sql: "UPDATE runners SET last_seen_at = ?, labels = ? WHERE id = ?", binds: [Date.now(), '["macos"]', "n1"] },
  "claim（待ちなし）": {
    sql: `UPDATE jobs SET status = 'claimed', runner_id = ?, attempt = attempt + 1 WHERE id = (
       SELECT j.id FROM jobs j WHERE j.owner_id = ? AND j.status = 'queued' AND (? IS NULL OR j.id = ?)
         AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?)))
       ORDER BY j.created_at, j.id LIMIT 1) AND status = 'queued' RETURNING *`,
    binds: ["n1", "o1", null, null, '["macos"]'],
  },
  list_repos: { sql: "SELECT r.id, (SELECT x.number FROM runs x WHERE x.repo_id = r.id ORDER BY x.number DESC LIMIT 1) AS n FROM repos r WHERE r.owner_id = 'o1' ORDER BY r.full_name" },
  "cleanup: runners": { sql: "DELETE FROM runners WHERE ephemeral = 1 AND expires_at < ?", binds: [Date.now()] },
  "cleanup: oauth_codes": { sql: "DELETE FROM oauth_codes WHERE expires_at < ?", binds: [Date.now()] },
  "cloud: queued": { sql: "SELECT j.* FROM jobs j WHERE j.status = 'queued' AND j.updated_at < ? ORDER BY j.created_at LIMIT 10", binds: [Date.now()] },
};

describe("読み取り行数（claim・Cron）", () => {
  it("測る", async () => {
    await seed();
    const out: Record<string, string> = {};
    // 1 回あたりの読み取り行の上限（Runner は 5 秒ごと = 1 日 17,280 回呼ぶ。全件走査に戻ったらここで気づく）
    const LIMIT: Record<string, number> = { "Runner 認証": 2, "Runner last_seen 更新": 2, "claim（待ちなし）": 4, list_repos: 120, "cleanup: runners": 2, "cleanup: oauth_codes": 2, "cloud: queued": 2 };
    for (const [k, q] of Object.entries(Q)) {
      const r = await env.DB.prepare(q.sql).bind(...(q.binds ?? [])).all();
      const m = r.meta as { rows_read?: number; rows_written?: number };
      out[k] = `read ${m.rows_read} / written ${m.rows_written}`;
      expect(m.rows_read ?? 999).toBeLessThanOrEqual(LIMIT[k]!);
    }
    console.log("READROWS2 " + JSON.stringify(out, null, 1));
  });
});
