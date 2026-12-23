import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, HEARTBEAT_WRITE_INTERVAL_MS, MAX_ATTEMPTS, RUNNER_ONLINE_MS, RUNNER_SEEN_INTERVAL_MS } from "../src/routes/runner";
import { expireQueuedJobs, noticeWaitingJobs, QUEUE_LIMIT_MS, sweepJobs } from "../src/scheduled";
import { claim, finish, jobCall, jobsOf, ORIGIN, pushAndRun, registerRepo, registerRunner } from "./helpers";

const one = (extra = "") => `on: { push: { branches: [main] } }\njobs:\n  build:\n    runs-on: linux\n${extra}    steps: [{ run: make }]\n`;

describe("Runner の生存確認（D1 の書き込みを減らす）", () => {
  const seen = async () => (await env.DB.prepare("SELECT last_seen_at, labels FROM runners").first<{ last_seen_at: number; labels: string }>())!;

  it("書き直す間隔はオンライン判定のしきい値の半分以下", () => {
    expect(RUNNER_SEEN_INTERVAL_MS).toBeLessThanOrEqual(RUNNER_ONLINE_MS / 2);
  });

  it("間隔内の受け取りでは last_seen_at を書き直さず、間隔を過ぎれば書く", async () => {
    const t = await registerRunner(["linux"]);
    await claim(t);
    const a = await seen();
    await claim(t);
    expect((await seen()).last_seen_at).toBe(a.last_seen_at);
    await env.DB.prepare("UPDATE runners SET last_seen_at = ?").bind(a.last_seen_at - RUNNER_SEEN_INTERVAL_MS - 1000).run();
    await claim(t);
    expect((await seen()).last_seen_at).toBeGreaterThanOrEqual(a.last_seen_at);
  });

  it("ラベルが変わった時は間隔内でも書く", async () => {
    const t = await registerRunner(["linux"]);
    await claim(t);
    const r = await SELF.fetch(`${ORIGIN}/v1/runners/claim`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ labels: ["linux", "gpu"] }) });
    expect(r.status).toBe(204);
    expect(JSON.parse((await seen()).labels)).toEqual(["linux", "gpu"]);
  });
});

describe("心拍の記録（D1 の書き込みを減らす）", () => {
  const hbOf = async (id: string) => (await env.DB.prepare("SELECT heartbeat_at, steps_json FROM jobs WHERE id = ?").bind(id).first<{ heartbeat_at: number; steps_json: string | null }>())!;
  const step = (status: string) => ({ steps: [{ index: 0, name: "make", status, started_at: 1000 }] });

  it("記録の間隔は心拍の間隔より長く、心拍を 2 回取りこぼしても落ちたとみなさない", () => {
    expect(HEARTBEAT_WRITE_INTERVAL_MS).toBeGreaterThan(HEARTBEAT_INTERVAL_MS);
    // 記録が最も古くなるのは「記録の間隔＋心拍 2 回分」の取りこぼし
    expect(HEARTBEAT_TIMEOUT_MS).toBeGreaterThan(HEARTBEAT_WRITE_INTERVAL_MS + 2 * HEARTBEAT_INTERVAL_MS);
  });

  it("手順の状態が変わらない心拍は、間隔内なら書かず、間隔を過ぎれば書く", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const c = (await claim(t)).body;
    const a = await hbOf(c.job.id);
    const r = await jobCall(t, c.job.id, c.job_token, "heartbeat");
    expect(r.body).toMatchObject({ continue: true });
    expect((await hbOf(c.job.id)).heartbeat_at).toBe(a.heartbeat_at);
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").bind(a.heartbeat_at - HEARTBEAT_WRITE_INTERVAL_MS - 1000, c.job.id).run();
    await jobCall(t, c.job.id, c.job_token, "heartbeat");
    expect((await hbOf(c.job.id)).heartbeat_at).toBeGreaterThanOrEqual(a.heartbeat_at);
  });

  it("手順の状態が変わった心拍は、間隔内でもすぐ書く（同じ状態なら書かない）", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const c = (await claim(t)).body;
    const a = await hbOf(c.job.id);
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").bind(a.heartbeat_at - 1000, c.job.id).run();
    await jobCall(t, c.job.id, c.job_token, "heartbeat", step("running"));
    const b = await hbOf(c.job.id);
    expect(JSON.parse(b.steps_json!)["0"].status).toBe("running");
    expect(b.heartbeat_at).toBeGreaterThanOrEqual(a.heartbeat_at);
    // 同じ状態をもう一度：書かない
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").bind(b.heartbeat_at - 1000, c.job.id).run();
    await jobCall(t, c.job.id, c.job_token, "heartbeat", step("running"));
    expect((await hbOf(c.job.id)).heartbeat_at).toBe(b.heartbeat_at - 1000);
    // 状態が変わった：書く
    await jobCall(t, c.job.id, c.job_token, "heartbeat", { steps: [{ index: 0, name: "make", status: "success", exit_code: 0, started_at: 1000, finished_at: 2000 }] });
    expect(JSON.parse((await hbOf(c.job.id)).steps_json!)["0"].status).toBe("success");
  });

  it("書かない心拍でも、中断の指示は届く", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const c = (await claim(t)).body;
    await env.DB.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ?").bind(c.job.id).run();
    const r = await jobCall(t, c.job.id, c.job_token, "heartbeat");
    expect(r.body).toMatchObject({ continue: false, cancel: true });
  });
});

describe("Runner の登録と受け取り", () => {
  it("登録コードは一回限りで、Hub はトークンのハッシュだけを保存する", async () => {
    const { admin } = await import("./helpers");
    const { code } = (await (await admin("POST", "/v1/admin/runner-codes", { owner_id: "owner1" })).json()) as { code: string };
    const reg = (body: unknown) => SELF.fetch(`${ORIGIN}/v1/runners/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await reg({ code, name: "mac", labels: ["macos"] });
    expect(r.status).toBe(201);
    const { token } = (await r.json()) as { token: string };
    expect((await reg({ code, name: "again", labels: ["macos"] })).status).toBe(400);
    const dump = JSON.stringify((await env.DB.prepare("SELECT * FROM runners").all()).results);
    expect(dump).not.toContain(token);
  });

  it("同じジョブを二重に渡さない（同時に取りに来ても 1 台だけ）", async () => {
    await registerRepo();
    const runners = await Promise.all([1, 2, 3, 4, 5].map((i) => registerRunner(["linux"], `r${i}`)));
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const results = await Promise.all(runners.map((t) => claim(t)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 204)).toHaveLength(4);
  });

  it("ラベルに合うジョブだけを渡す", async () => {
    await registerRepo();
    const mac = await registerRunner(["macos"]);
    const linux = await registerRunner(["linux", "large"]);
    await pushAndRun("a", { ".upbeater/ci.yml": `on: push\njobs:\n  ios:\n    runs-on: macos\n    steps: [{run: x}]\n  big:\n    runs-on: [linux, large]\n    steps: [{run: x}]\n` });
    expect((await claim(mac)).body.job.job_key).toBe("ios");
    expect((await claim(mac)).status).toBe(204);
    expect((await claim(linux)).body.job.job_key).toBe("big");
  });

  it("受け取った Runner 以外・古い実行からの報告は受け付けない（二重実行の防止）", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    const other = await registerRunner(["linux"], "other");
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const c = (await claim(t)).body;
    expect((await jobCall(other, c.job.id, c.job_token, "complete", { conclusion: "success" })).status).toBe(409);
    expect((await jobCall(t, c.job.id, "upb_j_wrong", "complete", { conclusion: "success" })).status).toBe(409);
    expect((await finish(t, c)).status).toBe(200);
  });
});

describe("心拍の途絶と時間超過", () => {
  it("心拍が途絶えたら失敗として扱って再実行し、古い実行の報告は拒否する", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one() });
    const first = (await claim(t)).body;
    expect(first.job.attempt).toBe(1);
    // Runner が落ちた：心拍が 2 分半以上来ない
    expect(await sweepJobs(env, Date.now() + 3 * 60_000)).toEqual({ lost: 1, timedOut: 0 });
    expect((await jobsOf())[0]).toMatchObject({ status: "queued" });
    const second = (await claim(t)).body;
    expect(second.job.attempt).toBe(2);
    // 落ちたはずの古い実行が戻ってきても、報告は受け付けない
    expect((await jobCall(t, first.job.id, first.job_token, "heartbeat")).status).toBe(409);
    expect((await jobCall(t, first.job.id, first.job_token, "complete", { conclusion: "success" })).status).toBe(409);
    expect((await finish(t, second)).status).toBe(200);
    expect((await jobsOf())[0].status).toBe("succeeded");
  });

  it("再実行しない設定（rerun: false）のジョブ・上限に達したジョブは失敗にする", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one("    rerun: false\n") });
    await claim(t);
    await sweepJobs(env, Date.now() + 3 * 60_000);
    expect((await jobsOf())[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("再実行しない設定") });

    await pushAndRun("b", { ".upbeater/ci.yml": one() });
    let now = Date.now();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await claim(t);
      now += 3 * 60_000;
      await sweepJobs(env, now);
    }
    expect((await jobsOf())[1]).toMatchObject({ status: "failed", attempt: MAX_ATTEMPTS });
  });

  it("時間超過は打ち切り、Runner に中断を指示する（子プロセスまで止めさせる）", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await pushAndRun("a", { ".upbeater/ci.yml": one("    timeout: 5\n") });
    const c = (await claim(t)).body;
    expect(c.job.timeout_minutes).toBe(5);
    await jobCall(t, c.job.id, c.job_token, "heartbeat");
    // 心拍は続いているが、5 分＋猶予を超えた
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = ?").bind(Date.now() + 7 * 60_000).run();
    expect(await sweepJobs(env, Date.now() + 7 * 60_000)).toEqual({ lost: 0, timedOut: 1 });
    expect((await jobsOf())[0]).toMatchObject({ status: "failed", reason: "時間超過（5 分）" });
    const hb = await jobCall(t, c.job.id, c.job_token, "heartbeat");
    expect(hb.body).toMatchObject({ continue: false, status: "failed" });
  });

  it("Runner が停止中でもジョブは待ち行列に残り、一定時間を超えたら一度だけ通知する", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/ci.yml": `on: push\njobs:\n  ios:\n    runs-on: macos\n    steps: [{run: x}]\n` });
    expect(await noticeWaitingJobs(env, Date.now() + 31 * 60_000)).toBe(1);
    expect(await noticeWaitingJobs(env, Date.now() + 62 * 60_000)).toBe(0);
    const op = await env.DB.prepare("SELECT reason, needs_human FROM operations WHERE stage = 'no_runner'").first();
    expect(op).toMatchObject({ needs_human: 1, reason: expect.stringContaining("macos") });
    const mac = await registerRunner(["macos"]);
    expect((await claim(mac)).status).toBe(200); // 復帰したら受け取れる
  });
});

describe("受け取りの待ちの上限（受け取られないジョブが concurrency の組を塞ぎ続けない）", () => {
  const mac = `on: { push: { branches: [main] } }\njobs:\n  mac:\n    runs-on: macos\n    concurrency: { group: install-mac, cancel-in-progress: false }\n    steps: [{ run: install }]\n`;
  const st = async () => (await jobsOf()).map((j) => j.status);

  it("上限は GitHub Actions のセルフホスト Runner と同じ 24 時間", () => {
    expect(QUEUE_LIMIT_MS).toBe(24 * 60 * 60_000);
  });

  it("受け取る Runner のいないまま 24 時間を過ぎた先頭は取り消し、同じ group の次を待ち行列に進める", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/install.yml": mac });
    await pushAndRun("b", { ".upbeater/install.yml": mac });
    await pushAndRun("c", { ".upbeater/install.yml": mac });
    expect(await st()).toEqual(["queued", "blocked", "blocked"]);
    // 上限の前は何もしない
    expect(await expireQueuedJobs(env, Date.now() + QUEUE_LIMIT_MS - 60_000)).toBe(0);
    expect(await st()).toEqual(["queued", "blocked", "blocked"]);
    // 上限を過ぎた先頭だけを取り消す。順番待ち（blocked）の間は数えない
    const later = Date.now() + QUEUE_LIMIT_MS + 60_000;
    expect(await expireQueuedJobs(env, later)).toBe(1);
    const [a] = await jobsOf();
    expect(a).toMatchObject({ status: "cancelled", reason: expect.stringContaining("24 時間受け取らなかった") });
    expect(await st()).toEqual(["cancelled", "queued", "blocked"]);
    const op = await env.DB.prepare("SELECT needs_human FROM operations WHERE stage = 'queue_expired'").first<{ needs_human: number }>();
    expect(op?.needs_human).toBe(1);
    // 進めたばかりの次のジョブは、待ち行列に入った時から数え直す（開放は実際の時刻で行われる）
    expect(await expireQueuedJobs(env, Date.now() + QUEUE_LIMIT_MS - 60_000)).toBe(0);
    expect(await st()).toEqual(["cancelled", "queued", "blocked"]);
    // 次のジョブも後ろを塞げば取り消し、後ろに何も無い最後のジョブは残す
    expect(await expireQueuedJobs(env, Date.now() + QUEUE_LIMIT_MS + 60_000)).toBe(1);
    expect(await st()).toEqual(["cancelled", "cancelled", "queued"]);
    expect(await expireQueuedJobs(env, Date.now() + 10 * QUEUE_LIMIT_MS)).toBe(0);
    expect(await st()).toEqual(["cancelled", "cancelled", "queued"]);
    // Runner が戻れば残ったジョブを受け取れる
    const t = await registerRunner(["macos"]);
    const c = (await claim(t)).body;
    expect(c.job.run_number).toBe(3);
    expect(await st()).toEqual(["cancelled", "cancelled", "claimed"]);
  });

  it("後ろで待っているジョブが無ければ、24 時間を過ぎても取り消さない（Mac が戻った後に実行する）", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/install.yml": mac, ".upbeater/ci.yml": one() });
    expect(await expireQueuedJobs(env, Date.now() + 10 * QUEUE_LIMIT_MS)).toBe(0);
    expect(await st()).toEqual(["queued", "queued"]);
  });

  it("先頭の無くなった組（取り消しの後の処理が途中で止まった時など）は、次の回で次のジョブを進める", async () => {
    await registerRepo();
    await pushAndRun("a", { ".upbeater/install.yml": mac });
    await pushAndRun("b", { ".upbeater/install.yml": mac });
    // 後続の処理を通さずに先頭だけが取り消された状態
    const [a] = await jobsOf();
    await env.DB.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").bind(a.id).run();
    expect(await st()).toEqual(["cancelled", "blocked"]);
    expect(await expireQueuedJobs(env)).toBe(0);
    expect(await st()).toEqual(["cancelled", "queued"]);
  });

  it("受け取られた（実行中の）ジョブは待ちの上限で取り消さない（時間超過・心拍の途絶の扱いのまま）", async () => {
    await registerRepo();
    const t = await registerRunner(["macos"]);
    await pushAndRun("a", { ".upbeater/install.yml": mac });
    const c = (await claim(t)).body;
    await env.DB.prepare("UPDATE jobs SET updated_at = 0").run();
    expect(await expireQueuedJobs(env, Date.now() + QUEUE_LIMIT_MS + 60_000)).toBe(0);
    expect(await st()).toEqual(["claimed"]);
    expect((await finish(t, c)).status).toBe(200);
  });

  it("心拍の途絶で待ち行列に戻ったジョブは、戻った時から数え直す", async () => {
    await registerRepo();
    const t = await registerRunner(["macos"]);
    await pushAndRun("a", { ".upbeater/install.yml": mac });
    await claim(t);
    await pushAndRun("b", { ".upbeater/install.yml": mac });
    // 受け取りから 23 時間後に心拍が途絶えた（時間超過にはならない長さの定義と見なすため、上限を延ばす）
    await env.DB.prepare("UPDATE jobs SET spec = json_set(spec, '$.timeout', 100000)").run();
    const lostAt = Date.now() + QUEUE_LIMIT_MS - 60 * 60_000;
    await env.DB.prepare("UPDATE jobs SET heartbeat_at = ?").bind(lostAt - 3 * 60_000).run();
    expect(await sweepJobs(env, lostAt)).toMatchObject({ lost: 1 });
    expect(await st()).toEqual(["queued", "blocked"]);
    // 最初に作られてから 24 時間を過ぎても、待ち行列に戻ってからは 24 時間たっていない
    expect(await expireQueuedJobs(env, Date.now() + QUEUE_LIMIT_MS + 60_000)).toBe(0);
    expect(await expireQueuedJobs(env, lostAt + QUEUE_LIMIT_MS + 60_000)).toBe(1);
  });
});
