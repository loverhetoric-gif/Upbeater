// 定期処理（5 分ごと）の D1 読み取り行数（meta.rows_read）を測る。全件走査に戻ったらここで気づく
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HAS_WAITER } from "../src/runs";

const DAY = 86_400_000;

async function seed(now: number) {
  const st: D1PreparedStatement[] = [];
  st.push(env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, default_branch, created_at) VALUES ('r1', 'o1', 'a/b', 'main', 1)"));
  st.push(
    env.DB.prepare(
      "INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, created_at, updated_at) VALUES ('run1', 'o1', 'r1', 1, 'w.yml', 'w', 'push', 's', 'completed', 1, 1)",
    ),
  );
  const job = "INSERT INTO jobs (id, owner_id, run_id, repo_id, job_key, name, runs_on, spec, status, created_at, updated_at) VALUES (?, 'o1', 'run1', 'r1', 'j', 'j', '[\"ubuntu-latest\"]', '{}', ?, ?, ?)";
  // 終わったジョブが大量にある状態（本番で増え続ける部分）
  for (let i = 0; i < 3000; i++) st.push(env.DB.prepare(job).bind(`done${i}`, "succeeded", now - i, now - i));
  // 待ち 2 件・実行中 1 件
  for (let i = 0; i < 2; i++) st.push(env.DB.prepare(job).bind(`q${i}`, "queued", now - 3_600_000, now - 3_600_000));
  st.push(env.DB.prepare(job).bind("c1", "claimed", now, now));
  // 使い捨て Runner（7 日分）・常駐 Runner
  const runner = "INSERT INTO runners (id, owner_id, name, labels, token_hash, ephemeral, created_at, last_seen_at, expires_at) VALUES (?, 'o1', 'r', ?, ?, ?, 1, 1, ?)";
  for (let i = 0; i < 1500; i++) st.push(env.DB.prepare(runner).bind(`e${i}`, '["ubuntu-latest"]', `th${i}`, 1, now - i));
  for (let i = 0; i < 5; i++) st.push(env.DB.prepare(runner).bind(`p${i}`, '["macos"]', `thp${i}`, 0, null));
  for (let i = 0; i < 20; i++)
    st.push(
      env.DB.prepare("INSERT INTO oauth_codes (code_hash, owner_id, grant_id, client_id, redirect_uri, code_challenge, expires_at, created_at) VALUES (?, 'o1', 'g', 'c', 'u', 'x', ?, 1)").bind(`code${i}`, now + 10 * DAY),
    );
  // 記録（operations）が大量にある状態と、要対応のお知らせ 1 件
  const op = "INSERT INTO operations (owner_id, repo_id, kind, stage, status, needs_human, detail, created_at) VALUES ('o1', ?, ?, 'report', 'ok', ?, ?, ?)";
  // 古い要対応 150 件を先に入れ、その後ろに要対応でない記録 3,000 件が続く（新しい順に読むと、要対応は奥にある）
  for (let i = 0; i < 150; i++) st.push(env.DB.prepare(op).bind("r1", "run", 1, null, now - 5 * DAY - i));
  for (let i = 0; i < 3000; i++) st.push(env.DB.prepare(op).bind("r1", "job", 0, null, now - i));
  st.push(env.DB.prepare(op).bind("r1", "checks", 1, '{"fallback":"statuses","count":1}', now));
  // 終わった実行が大量にある状態（古い失敗）と、最近の失敗 2 件
  const runIns = "INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, conclusion, created_at, updated_at) VALUES (?, 'o1', 'r1', ?, 'w.yml', 'w', 'push', 's', 'completed', ?, 1, ?)";
  for (let i = 0; i < 3000; i++) st.push(env.DB.prepare(runIns).bind(`old${i}`, 100 + i, "failure", now - 10 * DAY - i));
  for (let i = 0; i < 2; i++) st.push(env.DB.prepare(runIns).bind(`new${i}`, 5000 + i, "failure", now - i));
  // 成功した実行が大量にある状態（走査位置より後の分）と、古い失敗のジョブ・要対応の操作
  for (let i = 0; i < 3000; i++) st.push(env.DB.prepare(runIns).bind(`ok${i}`, 9000 + i, "success", now - i));
  for (let i = 0; i < 300; i++) st.push(env.DB.prepare(job.replace("'run1'", `'old${i}'`)).bind(`failed${i}`, "failed", now - i, now - i));
  for (let i = 0; i < st.length; i += 400) await env.DB.batch(st.slice(i, i + 400));
}

const Q = (now: number): Record<string, { sql: string; binds: unknown[]; limit: number }> => ({
  "sweepJobs: claimed": { sql: "SELECT * FROM jobs WHERE status = 'claimed'", binds: [], limit: 3 },
  "expireQueuedJobs: queued": { sql: `SELECT * FROM jobs WHERE status = 'queued' AND updated_at < ? AND ${HAS_WAITER}`, binds: [now - DAY], limit: 6 },
  "noticeWaitingJobs: queued": { sql: "SELECT * FROM jobs WHERE status = 'queued' AND waiting_notified = 0 AND created_at < ?", binds: [now], limit: 6 },
  "dispatchCloudRunners: queued": {
    sql: `SELECT j.* FROM jobs j WHERE j.status = 'queued' AND j.updated_at < ? AND (j.cloud_dispatched_at IS NULL OR j.cloud_dispatched_at < ?)
       AND NOT EXISTS (SELECT 1 FROM json_each(j.runs_on) l WHERE l.value NOT IN (SELECT value FROM json_each(?))) ORDER BY j.created_at LIMIT 10`,
    binds: [now, now, '["ubuntu-latest"]'],
    limit: 12, // json_each の展開分を含む。待ちは 2 件なので、終わったジョブの件数（3,000）には比例しない
  },
  "dispatchCloudRunners: 常駐 Runner": {
    sql: `SELECT 1 FROM runners n WHERE n.owner_id = ? AND n.ephemeral = 0 AND n.revoked_at IS NULL AND n.last_seen_at > ?
       AND NOT EXISTS (SELECT 1 FROM json_each(?) l WHERE l.value NOT IN (SELECT value FROM json_each(n.labels)))`,
    binds: ["o1", 0, '["macos"]'],
    limit: 40, // 常駐 5 台分（json_each の展開を含む）。使い捨て 1,500 台は読まない
  },
  "cleanup: runners": { sql: "DELETE FROM runners WHERE ephemeral = 1 AND expires_at < ?", binds: [now - 7 * DAY], limit: 2 },
  "cleanup: oauth_codes": { sql: "DELETE FROM oauth_codes WHERE expires_at < ?", binds: [now - DAY], limit: 2 },
  "cleanup: oauth_tokens": { sql: "DELETE FROM oauth_tokens WHERE expires_at < ?", binds: [now - DAY], limit: 2 },
  "cleanup: oauth_requests": { sql: "DELETE FROM oauth_requests WHERE expires_at < ?", binds: [now], limit: 2 },
  "cleanup: webhook_deliveries": { sql: "DELETE FROM webhook_deliveries WHERE received_at < ?", binds: [now - 7 * DAY], limit: 2 },
  "cleanup: requested_refs": { sql: "DELETE FROM requested_refs WHERE created_at < ?", binds: [now - 30 * DAY], limit: 2 },
  "checks: 権限が無いお知らせの更新": {
    sql: `UPDATE operations SET needs_human = 0 WHERE owner_id = ? AND kind = 'checks' AND stage = 'report' AND status = 'ok' AND needs_human = 1
  AND json_extract(detail, '$.fallback') = 'statuses'`,
    binds: ["o1"],
    limit: 160, // owner ごとに 1 件へ束ねたので、未解決（151 件）の部分索引で探す。記録 3,000 件には比例しない
  },
  "attention: owner の一覧": { sql: "SELECT DISTINCT owner_id FROM repos", binds: [], limit: 3 },
  "attention: 未解決の job・auto_merge（Cron）": {
    sql: "SELECT id, repo_id, job_id, kind, stage, reason, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind IN ('job', 'auto_merge') ORDER BY id DESC LIMIT 200",
    binds: ["o1"],
    limit: 160, // 未解決は 151 件。記録 3,000 件には比例しない
  },
  "attention: 重複の探索（記録の時）": {
    sql: `SELECT id, detail FROM operations WHERE owner_id = ? AND needs_human = 1 AND kind = ? AND stage = ?
       AND COALESCE(repo_id, '') = ? AND rtrim(lower(COALESCE(json_extract(detail, '$.repo'), '')), '.') = ?
       AND COALESCE(json_extract(detail, '$.code'), reason, '') = ? AND COALESCE(json_extract(detail, '$.pr_number'), -1) = ?
     ORDER BY id DESC LIMIT 1`,
    binds: ["o1", "job", "no_runner", "r1", "", "x", -1],
    limit: 160,
  },
  "hubout: 失敗した実行": {
    sql: `SELECT x.id, x.number, x.workflow_file, x.conclusion, x.problems, x.updated_at, r.full_name AS repo
       FROM runs x JOIN repos r ON r.id = x.repo_id
      WHERE x.status = 'completed' AND x.conclusion IN ('failure', 'definition_error') AND x.updated_at >= ?
      ORDER BY x.updated_at LIMIT 100`,
    binds: [now - DAY],
    limit: 12,
  },
  "list_operations: 要対応だけ": {
    sql: `SELECT o.id FROM operations o LEFT JOIN repos r ON r.id = o.repo_id WHERE o.owner_id = ? AND o.needs_human = 1 ORDER BY o.id DESC LIMIT 30`,
    binds: ["o1"],
    limit: 70, // 要対応は 151 件。30 件で止まる（記録 3,000 件には比例しない）
  },
  "hubout: 失敗の理由": {
    sql: "SELECT name, reason FROM jobs WHERE run_id = ? AND status = 'failed' ORDER BY COALESCE(finished_at, updated_at) LIMIT 1",
    binds: ["old5"],
    limit: 3,
  },
  "checks: check_updates": { sql: "SELECT id FROM check_updates WHERE next_at <= ? ORDER BY id LIMIT 20", binds: [now], limit: 2 },
});

async function measure(now: number): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [k, q] of Object.entries(Q(now))) {
    const r = await env.DB.prepare(q.sql).bind(...q.binds).all();
    out[k] = (r.meta as { rows_read?: number }).rows_read ?? 999999;
  }
  return out;
}

describe("定期処理の読み取り行数", () => {
  it("索引があれば、終わったジョブ・使い捨て Runner の件数に比例しない", async () => {
    const now = Date.now();
    await seed(now);
    const after = await measure(now);
    for (const [k, q] of Object.entries(Q(now))) expect(after[k], k).toBeLessThanOrEqual(q.limit);
    // 比較用：この変更の索引を外した状態（全件走査になることを確かめ、試験が索引の有無を見分けられるようにする）
    await env.DB.batch([
      env.DB.prepare("DROP INDEX jobs_claimed"),
      env.DB.prepare("DROP INDEX jobs_queued"),
      env.DB.prepare("DROP INDEX runners_ephemeral_expires"),
      env.DB.prepare("DROP INDEX oauth_codes_expires"),
      env.DB.prepare("DROP INDEX runners_owner_online"),
      env.DB.prepare("DROP INDEX operations_open_checks"),
      env.DB.prepare("DROP INDEX runs_updated"),
      env.DB.prepare("DROP INDEX runs_failed_updated"),
      env.DB.prepare("DROP INDEX operations_open_human"),
      env.DB.prepare("DROP INDEX jobs_run"),
    ]);
    const before = await measure(now);
    console.log("CRONROWS " + JSON.stringify({ before, after }, null, 1));
    expect(before["sweepJobs: claimed"]).toBeGreaterThan(1000);
    expect(before["cleanup: runners"]).toBeGreaterThan(1000);
    expect(before["hubout: 失敗した実行"]).toBeGreaterThan(1000);
    expect(before["list_operations: 要対応だけ"]).toBeGreaterThan(1000);
    expect(before["hubout: 失敗の理由"]).toBeGreaterThan(100);
  });
});
