// node --test runner/scripts/upbeater-testflight.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideSend, routeBuild, sumUsage, ceilMinutes, applyXccOutcome, estimateMinutes, nextBuildNumber, hookEnv, DEFAULT_CONFIG, loadConfig, main, EXIT_SKIP } from "./upbeater-testflight.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const cfg = DEFAULT_CONFIG;
const H1 = "a".repeat(40), H2 = "b".repeat(40);
const T = Date.UTC(2026, 11, 16, 0, 0, 0);

test("最新が前回送った版と同じなら送らない（手動は送る）", () => {
  const state = { sent_sha: H1, seen_sha: H1, last_change_at: T - 9 * HOUR };
  assert.equal(decideSend({ now: T, head: H1, manual: false, state, cfg }).send, false);
  assert.equal(decideSend({ now: T, head: H1, manual: true, state, cfg }).send, true);
});
test("記録が無い（消えた）なら送る側に倒れる", () => {
  assert.equal(decideSend({ now: T, head: H1, manual: false, state: {}, cfg }).send, true);
  assert.equal(decideSend({ now: T, head: H1, manual: false, state: undefined, cfg }).send, true);
});
test("新しい版が入った直後は送らず、60 分静かなら送る", () => {
  const sent = { sent_sha: H1, seen_sha: H1 };
  const a = decideSend({ now: T, head: H2, manual: false, state: sent, cfg });
  assert.equal(a.send, false);
  assert.equal(decideSend({ now: T + 30 * MIN, head: H2, manual: false, state: a.state, cfg }).send, false);
  assert.equal(decideSend({ now: T + 60 * MIN, head: H2, manual: false, state: a.state, cfg }).send, true);
});
test("取り込みが続いても、一番古い未送信が 4 時間たてば送る", () => {
  let st = { sent_sha: H1 };
  let r = decideSend({ now: T, head: "1".repeat(40), manual: false, state: st, cfg });
  assert.equal(r.send, false);
  for (let i = 1; i < 8; i++) {
    r = decideSend({ now: T + i * 30 * MIN, head: String(i + 1).repeat(40), manual: false, state: r.state, cfg });
    assert.equal(r.send, false, `i=${i}`);
  }
  r = decideSend({ now: T + 4 * HOUR, head: "9".repeat(40), manual: false, state: r.state, cfg });
  assert.equal(r.send, true);
});
test("手動は未送信の条件が足りなくても送る", () => {
  assert.equal(decideSend({ now: T, head: H2, manual: true, state: { sent_sha: H1 }, cfg }).send, true);
});
test("送ろうとして失敗した直後は 60 分あける", () => {
  const st = { sent_sha: H1, seen_sha: H2, last_change_at: T - 3 * HOUR, pending_since: T - 3 * HOUR, attempt_at: T - 20 * MIN };
  assert.equal(decideSend({ now: T, head: H2, manual: false, state: st, cfg }).send, false);
  assert.equal(decideSend({ now: T + 41 * MIN, head: H2, manual: false, state: st, cfg }).send, true);
});

test("使用時間は分単位で切り上げる", () => {
  assert.equal(ceilMinutes("2026-12-16T00:00:00Z", "2026-12-16T00:00:01Z"), 1);
  assert.equal(ceilMinutes("2026-12-16T00:00:00Z", "2026-12-16T00:10:00Z"), 10);
  assert.equal(ceilMinutes("2026-12-16T00:00:00Z", "2026-12-16T00:10:01Z"), 11);
  assert.equal(ceilMinutes("2026-12-16T00:00:00Z", null, Date.parse("2026-12-16T00:02:30Z")), 3);
  assert.equal(ceilMinutes("bad", "x"), 0);
});
test("直近 31 日と今日の合計", () => {
  const now = Date.now();
  const runs = [
    { started_at: new Date(now - 2 * 60_000).toISOString(), minutes: 5 },
    { started_at: new Date(now - 40 * 24 * HOUR).toISOString(), minutes: 99 },
    { started_at: new Date(now - 10 * 24 * HOUR).toISOString(), minutes: 7 },
  ];
  const u = sumUsage(runs, now);
  assert.equal(u.month_minutes, 12);
  assert.ok(u.today_minutes === 5 || u.today_minutes === 0); // 日付の境目の直後は 0
});

const usage = (m, d) => ({ month_minutes: m, today_minutes: d });
test("振り分け：対象が空なら常に Mac", () => {
  assert.equal(routeBuild({ now: T, app: "X", cfg, usage: usage(0, 0) }).xcc, false);
});
test("振り分け：対象で枠に余裕があれば Xcode Cloud、境目の確認", () => {
  const c = { ...cfg, xcode_cloud_apps: ["X"] };
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: usage(0, 0) }).xcc, true);
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: usage(1192, 0) }).xcc, true); // 1192+8=1200（20 時間ちょうど）
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: usage(1193, 0) }).xcc, false);
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: usage(0, 32) }).xcc, true); // 32+8=40
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: usage(0, 33) }).xcc, false);
  assert.equal(routeBuild({ now: T, app: "X", cfg: c, usage: null }).xcc, false);
  assert.equal(routeBuild({ now: T, app: "Y", cfg: c, usage: usage(0, 0) }).xcc, false);
});
test("2 回続けて失敗したら 24 時間 Xcode Cloud を使わず、成功で戻る", () => {
  const c = { ...cfg, xcode_cloud_apps: ["X"] };
  let s = applyXccOutcome({}, "timeout", T, c);
  assert.equal(s.xcc_hold_until, undefined);
  s = applyXccOutcome(s, "apple-failure", T, c);
  assert.equal(s.xcc_hold_until, T + 24 * HOUR);
  assert.equal(routeBuild({ now: T + HOUR, app: "X", cfg: c, usage: usage(0, 0), hold_until: s.xcc_hold_until }).xcc, false);
  assert.equal(routeBuild({ now: T + 25 * HOUR, app: "X", cfg: c, usage: usage(0, 0), hold_until: s.xcc_hold_until }).xcc, true);
  s = applyXccOutcome(s, "ok", T, c);
  assert.equal(s.xcc_failures, 0);
});

test("decide → mark-sent の通し（記録ファイル・見送りの終了コード）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    const env = { UPBEATER_TESTFLIGHT_DIR: dir, GITHUB_REPOSITORY: "o/App", GITHUB_SHA: H1, GITHUB_EVENT_NAME: "schedule" };
    assert.equal(await main(["decide"], env, T), 0); // 記録なし → 送る
    process.chdir(dir);
    assert.equal(await main(["mark-sent"], env, T), 0);
    assert.equal(await main(["decide"], env, T + 30 * MIN), EXIT_SKIP); // 同じ版 → 送らない
    assert.equal(await main(["decide"], { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" }, T + 31 * MIN), 0); // 手動
    const s = JSON.parse(readFileSync(join(dir, "App.json"), "utf8"));
    assert.equal(s.seen_sha, H1);
    writeFileSync(join(dir, "App.json"), "{壊れた"); // 壊れても送る側に倒れる
    assert.equal(await main(["decide"], env, T + 32 * MIN), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("設定：対象が空の既定・不正な値は無視", () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    assert.deepEqual(loadConfig(dir).xcode_cloud_apps, []);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ xcode_cloud_apps: ["A", 3], xcc_day_limit_minutes: "x", quiet_minutes: 30 }));
    const c = loadConfig(dir);
    assert.deepEqual(c.xcode_cloud_apps, ["A"]);
    assert.equal(c.xcc_day_limit_minutes, 40);
    assert.equal(c.quiet_minutes, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("見積もり：既定 8 分。終わった実行が 3 回たまったら平均の切り上げ", () => {
  const r = (m, d, f = true) => ({ minutes: m, started_at: `2026-12-${d}T00:00:00Z`, succeeded: f });
  assert.equal(estimateMinutes([], cfg), 8);
  assert.equal(estimateMinutes([r(8, 10), r(9, 11)], cfg), 8);
  assert.equal(estimateMinutes([r(8, 10), r(9, 11), r(9, 12)], cfg), 9); // 26/3=8.67→9
  assert.equal(estimateMinutes([r(8, 10), r(9, 11), r(30, 12, false)], cfg), 8);
  assert.equal(estimateMinutes([], { ...cfg, xcc_estimate_samples: 0 }), 8); // 0 でも NaN にならない // 成功していない実行は数えない
});
test("ビルド番号：日時の番号と最新＋1 の大きい方", () => {
  const now = Date.UTC(2026, 11, 17, 3, 4);
  assert.equal(nextBuildNumber(now, null), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170000), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170500), "202612170501"); // Xcode Cloud が先の番号を使った後
});
test("起動の呼び口へ、枠の確認済みと打ち切りの分数を渡す", () => {
  const e = hookEnv({ A: "1" }, cfg);
  assert.equal(e.XCC_QUOTA_CHECKED, "1");
  assert.equal(e.XCC_TIMEOUT_MINUTES, "45");
  assert.equal(e.A, "1");
});
