// node --test runner/scripts/upbeater-testflight.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCommitTimes, validateWait, waitFor, appKey, parseConfig, applyWaitSettings, waitSettings, decideSend, nextBuildNumber, DEFAULT_CONFIG, loadConfig, main, EXIT_SKIP } from "./upbeater-testflight.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const cfg = DEFAULT_CONFIG;
const OLD = { ...DEFAULT_CONFIG, quiet_minutes: 60, max_wait_minutes: 240 }; // 2026-12-19 より前の既定（30/60/240）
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
  const a = decideSend({ now: T, head: H2, manual: false, state: sent, cfg: OLD });
  assert.equal(a.send, false);
  assert.equal(decideSend({ now: T + 30 * MIN, head: H2, manual: false, state: a.state, cfg: OLD }).send, false);
  assert.equal(decideSend({ now: T + 60 * MIN, head: H2, manual: false, state: a.state, cfg: OLD }).send, true);
});
test("取り込みが続いても、一番古い未送信が 4 時間たてば送る", () => {
  let st = { sent_sha: H1 };
  let r = decideSend({ now: T, head: "1".repeat(40), manual: false, state: st, cfg: OLD });
  assert.equal(r.send, false);
  for (let i = 1; i < 8; i++) {
    r = decideSend({ now: T + i * 30 * MIN, head: String(i + 1).repeat(40), manual: false, state: r.state, cfg: OLD });
    assert.equal(r.send, false, `i=${i}`);
  }
  r = decideSend({ now: T + 4 * HOUR, head: "9".repeat(40), manual: false, state: r.state, cfg: OLD });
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
test("設定：不正な値は無視し、Xcode Cloud の旧項目は読まない", () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ xcode_cloud_apps: ["A"], xcc_day_limit_minutes: 1, retry_hold_minutes: "x", quiet_minutes: 30 }));
    const c = loadConfig(dir);
    assert.equal(c.xcode_cloud_apps, undefined);
    assert.equal(c.xcc_day_limit_minutes, undefined);
    assert.equal(c.retry_hold_minutes, 60);
    assert.equal(c.quiet_minutes, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ビルド番号：日時の番号と最新＋1 の大きい方", () => {
  const now = Date.UTC(2026, 11, 17, 3, 4);
  assert.equal(nextBuildNumber(now, null), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170000), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170500), "202612170501"); // App Store Connect の番号が先に進んでいた時
});
test("通し：decide は Mac だけを返し、Xcode Cloud の旧設定が残っていても振り分けない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ xcode_cloud_apps: ["App"] }));
    const env = { UPBEATER_TESTFLIGHT_DIR: dir, GITHUB_REPOSITORY: "o/App", GITHUB_SHA: H1, GITHUB_EVENT_NAME: "schedule" };
    assert.equal(await main(["decide"], env, T), 0);
    assert.equal(existsSync(join(dir, "route-log.jsonl")), false);
    const s = JSON.parse(readFileSync(join(dir, "App.json"), "utf8"));
    assert.equal(s.attempt_at, T);
    assert.equal(s.route, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("通し：廃止した Xcode Cloud 用の呼び方（xcc-outcome・usage・urgent）は使い方を出して 2 で終わる", async () => {
  for (const c of ["xcc-outcome", "usage", "urgent"]) assert.equal(await main([c, "ok"], {}, T), 2);
});

test("通し：mark-sent は送った版を記録する", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    const env = { UPBEATER_TESTFLIGHT_DIR: dir, GITHUB_REPOSITORY: "o/App", GITHUB_SHA: H1 };
    process.chdir(dir); // git の外：GITHUB_SHA を使う
    assert.equal(await main(["mark-sent"], env, T), 0);
    const s = JSON.parse(readFileSync(join(dir, "App.json"), "utf8"));
    assert.equal(s.sent_sha, H1);
    assert.equal(s.attempt_at, null);
    assert.equal(s.mac_runs, undefined);
  } finally {
    process.chdir(tmpdir()); // 消すフォルダの外へ出てから消す
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 待ち時間の設定（2026-12-19）

/**
 * 判定を定期の間隔で回す試算。merges はマージの時刻（分）。判定は interval 分ごと、待ちはコミットの時刻から数える。
 * 返り値：各マージが送られるまでの分（判定が「送る」と決めた時刻−マージの時刻）と、送った回数
 */
function simulate(merges, { interval, quiet, max, horizon }) {
  const c = { ...DEFAULT_CONFIG, quiet_minutes: quiet, max_wait_minutes: max };
  let state = { sent_sha: "0".repeat(40), seen_sha: "0".repeat(40) };
  let unsent = [];
  const delays = [];
  let sends = 0;
  let mi = 0;
  let headSha = "0".repeat(40), headAt = null;
  for (let t = 0; t <= horizon; t += interval) {
    while (mi < merges.length && merges[mi] <= t) {
      headAt = merges[mi];
      headSha = (mi + 1).toString(16).padStart(40, "0");
      unsent.push(merges[mi]);
      mi++;
    }
    const r = decideSend({ now: T + t * MIN, head: headSha, head_time: headAt === null ? null : T + headAt * MIN, oldest_time: unsent.length ? T + unsent[0] * MIN : null, manual: false, state, cfg: c, app: "x" });
    state = r.state;
    if (r.send) {
      sends++;
      for (const m of unsent) delays.push(t - m);
      unsent = [];
      state = { ...state, sent_sha: headSha, pending_since: null }; // mark-sent と同じ
    }
  }
  return { delays, sends };
}
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1))];

test("既定は実測から出した値（静けさ 20 分・最長 60 分）", () => {
  assert.equal(DEFAULT_CONFIG.quiet_minutes, 20);
  assert.equal(DEFAULT_CONFIG.max_wait_minutes, 60);
  assert.deepEqual(waitFor(parseConfig({}), "world-rulers."), { quiet_minutes: 20, max_wait_minutes: 60, source: "全体の設定" });
});

test("試算：新既定（10/20/60）は WORLD-rulers. 並みのマージ間隔でも最大 72 分以内に送る", () => {
  // 中央 16 分・25% 点 10 分・75% 点 44 分・90% 点 115 分に近い間隔をくり返す（1 日分）
  const gaps = [10, 16, 44, 115, 8, 12, 16, 30, 50, 10, 20, 16, 5, 44, 120, 16, 10, 9, 25, 60];
  const merges = [];
  let t = 3;
  while (t < 24 * 60) { merges.push(t); t += gaps[merges.length % gaps.length]; }
  const n = simulate(merges, { interval: 10, quiet: 20, max: 60, horizon: 26 * 60 });
  assert.ok(Math.max(...n.delays) <= 72 - 2, `最大 ${Math.max(...n.delays)} 分（組み立て 2 分を足して 72 分以内）`);
  assert.ok(pct(n.delays, 0.5) <= 31, `中央 ${pct(n.delays, 0.5)} 分`);
  // 旧（30/60/240、気づいた時刻から数える）より速い
  const o = simulate(merges, { interval: 30, quiet: 60, max: 240, horizon: 26 * 60 });
  assert.ok(pct(n.delays, 0.5) < pct(o.delays, 0.5));
  assert.ok(Math.max(...n.delays) < Math.max(...o.delays));
  assert.ok(n.sends > o.sends);
});

test("試算：1 件だけのマージは、静けさ 20 分の後の最初の判定（30 分以内）で送る", () => {
  for (const m of [0, 1, 5, 9]) {
    const r = simulate([m], { interval: 10, quiet: 20, max: 60, horizon: 120 });
    assert.equal(r.sends, 1);
    assert.ok(r.delays[0] >= 20 && r.delays[0] < 30, `マージ ${m} 分 → ${r.delays[0]} 分`);
  }
});

test("試算：マージが 10 分おきに続いても、一番古い未送信から 60 分＋判定の間隔の内に送る", () => {
  const merges = Array.from({ length: 30 }, (_, i) => 1 + i * 10);
  const r = simulate(merges, { interval: 10, quiet: 20, max: 60, horizon: 400 });
  assert.ok(Math.max(...r.delays) <= 70, `最大 ${Math.max(...r.delays)} 分`);
});

test("待ちの起点はコミットの時刻（読めない時は気づいた時刻）", () => {
  const c = parseConfig({});
  const st = { sent_sha: H1, seen_sha: H1 };
  // 25 分前のマージに、今気づいた：静けさ 20 分を満たすのですぐ送る
  assert.equal(decideSend({ now: T, head: H2, head_time: T - 25 * MIN, manual: false, state: st, cfg: c }).send, true);
  // 時刻が読めない：気づいた時刻から数える（今は送らない）
  const r = decideSend({ now: T, head: H2, head_time: null, manual: false, state: st, cfg: c });
  assert.equal(r.send, false);
  assert.equal(r.state.last_change_at, T);
  assert.equal(decideSend({ now: T + 20 * MIN, head: H2, manual: false, state: r.state, cfg: c }).send, true);
  // 先の時刻（時計のずれ）は使わない
  assert.equal(decideSend({ now: T, head: H2, head_time: T + HOUR, manual: false, state: st, cfg: c }).state.head_time, null);
  // 一番古い未送信のコミットの時刻から最長の待ちを数える
  const o = decideSend({ now: T, head: H2, head_time: T - 5 * MIN, oldest_time: T - 61 * MIN, manual: false, state: st, cfg: c });
  assert.equal(o.send, true);
  assert.match(o.reason, /一番古い未送信から 61 分/);
});

test("設定を変えたら次の判定から新しい値（待ちをやり直さない）", () => {
  const st = { sent_sha: H1, seen_sha: H1 };
  const a = decideSend({ now: T, head: H2, head_time: T, manual: false, state: st, cfg: parseConfig({ quiet_minutes: 60, max_wait_minutes: 240 }) });
  assert.equal(a.send, false);
  // 30 分後に静けさを 20 分へ縮めた：起点はそのまま（マージから 30 分）なので送る
  assert.equal(decideSend({ now: T + 30 * MIN, head: H2, manual: false, state: a.state, cfg: parseConfig({ quiet_minutes: 20, max_wait_minutes: 60 }) }).send, true);
});

test("アプリごとの上書き：大文字小文字の違いは同じアプリ、無いアプリは全体の値", () => {
  const c = parseConfig({ quiet_minutes: 15, max_wait_minutes: 90, apps: { "WORLD-rulers.": { quiet_minutes: 0, max_wait_minutes: 30 } } });
  assert.deepEqual(waitFor(c, "world-rulers."), { quiet_minutes: 0, max_wait_minutes: 30, source: "アプリごとの設定" });
  assert.equal(waitFor(c, "World-Rulers.").quiet_minutes, 0);
  assert.deepEqual(waitFor(c, "upbeater"), { quiet_minutes: 15, max_wait_minutes: 90, source: "全体の設定" });
  // 静けさ 0：変更を見たら次の判定ですぐ送る
  assert.equal(decideSend({ now: T, head: H2, head_time: T, manual: false, state: { sent_sha: H1, seen_sha: H1 }, cfg: c, app: "world-rulers." }).send, true);
  assert.equal(appKey(" WORLD-rulers. "), "world-rulers.");
});

test("範囲の検査：静けさ 0〜240・最長 10〜1440・最長 ≧ 静けさ・整数", () => {
  assert.equal(validateWait({ quiet_minutes: 0, max_wait_minutes: 10 }), null);
  assert.equal(validateWait({ quiet_minutes: 240, max_wait_minutes: 1440 }), null);
  assert.match(validateWait({ quiet_minutes: -1, max_wait_minutes: 60 }), /静けさ/);
  assert.match(validateWait({ quiet_minutes: 241, max_wait_minutes: 300 }), /静けさ/);
  assert.match(validateWait({ quiet_minutes: 0, max_wait_minutes: 9 }), /最長/);
  assert.match(validateWait({ quiet_minutes: 0, max_wait_minutes: 1441 }), /最長/);
  assert.match(validateWait({ quiet_minutes: 30, max_wait_minutes: 20 }), /以上/);
  assert.match(validateWait({ quiet_minutes: 1.5, max_wait_minutes: 20 }), /整数/);
  assert.match(validateWait({ quiet_minutes: "20", max_wait_minutes: 60 }), /整数/);
});

test("旧項目の互換：quiet_minutes と max_wait_hours だけの config も読める", () => {
  const c = parseConfig({ quiet_minutes: 60, max_wait_hours: 4 });
  assert.equal(c.quiet_minutes, 60);
  assert.equal(c.max_wait_minutes, 240);
  // 新しい項目があれば新しい方
  assert.equal(parseConfig({ max_wait_hours: 4, max_wait_minutes: 90 }).max_wait_minutes, 90);
});

test("壊れた・範囲外の config は既定で動く（送る側に倒れる）", () => {
  for (const raw of [null, [], "x", { quiet_minutes: 999 }, { quiet_minutes: 50, max_wait_minutes: 30 }, { apps: "x" }]) {
    const c = parseConfig(raw);
    assert.equal(c.quiet_minutes, 20, JSON.stringify(raw));
    assert.equal(c.max_wait_minutes, 60, JSON.stringify(raw));
  }
  // 範囲外のアプリの上書きは捨てて全体の値
  assert.equal(waitFor(parseConfig({ apps: { a: { quiet_minutes: 500, max_wait_minutes: 600 } } }), "a").source, "全体の設定");
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    writeFileSync(join(dir, "config.json"), "{壊れた");
    assert.equal(loadConfig(dir).max_wait_minutes, 60);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("設定の反映：範囲外は書かずに理由、ほかの項目は残す、名前は小文字にまとめる", () => {
  const raw = { xcode_cloud_apps: ["world-rulers."], max_wait_hours: 4, apps: { "WORLD-rulers.": { quiet_minutes: 5, max_wait_minutes: 30 }, "world-rulers.": { quiet_minutes: 6, max_wait_minutes: 30 } } };
  const bad = applyWaitSettings(raw, { default: { quiet_minutes: 30, max_wait_minutes: 20 } });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /全体の設定：最長の待ちは静けさの待ち以上/);
  assert.equal(applyWaitSettings(raw, { apps: { "../x": { quiet_minutes: 1, max_wait_minutes: 10 } } }).ok, false);
  const ok = applyWaitSettings(raw, { default: { quiet_minutes: 20, max_wait_minutes: 60 }, apps: { "Upbeater": { quiet_minutes: 0, max_wait_minutes: 10 } } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.config.xcode_cloud_apps, ["world-rulers."]);
  assert.equal(ok.config.max_wait_hours, undefined);
  assert.deepEqual(Object.keys(ok.config.apps).sort(), ["upbeater", "world-rulers."]);
  assert.deepEqual(ok.settings.default, { quiet_minutes: 20, max_wait_minutes: 60 });
  // null で上書きを外す
  const off = applyWaitSettings(ok.config, { apps: { upbeater: null } });
  assert.deepEqual(Object.keys(off.config.apps), ["world-rulers."]);
  assert.deepEqual(waitSettings(parseConfig({})).limits, { quiet_min: 0, quiet_max: 240, max_min: 10, max_max: 1440 });
});

test("手動の送信の失敗には間あけをかけない（定期の判定の失敗だけ 60 分あける）", () => {
  const st = { sent_sha: H1, seen_sha: H2, head_time: T - 3 * HOUR, last_change_at: T - 3 * HOUR, pending_since: T - 3 * HOUR, attempt_at: T - 20 * MIN, attempt_manual: true };
  assert.equal(decideSend({ now: T, head: H2, manual: false, state: st, cfg }).send, true);
  assert.equal(decideSend({ now: T, head: H2, manual: false, state: { ...st, attempt_manual: false }, cfg }).send, false);
  // 手動は前回と同じ版でも送り、そう添える
  const same = decideSend({ now: T, head: H1, manual: true, state: { sent_sha: H1, seen_sha: H1 }, cfg });
  assert.equal(same.send, true);
  assert.match(same.reason, /前回と同じ版です/);
});

test("コミットの時刻：compare から最新と一番古い未送信、読めない時は空", async () => {
  const env = { GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t" };
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ commits: [{ sha: "c".repeat(40), commit: { committer: { date: "2026-12-16T00:00:00Z" } } }, { sha: H2, commit: { committer: { date: "2026-12-16T00:30:00Z" } } }] }) };
  };
  const r = await fetchCommitTimes(env, H1, H2, f);
  assert.equal(calls[0], `https://api.github.com/repos/o/r/compare/${H1}...${H2}`);
  assert.equal(r.head_time, Date.parse("2026-12-16T00:30:00Z"));
  assert.equal(r.oldest_time, Date.parse("2026-12-16T00:00:00Z"));
  assert.deepEqual(await fetchCommitTimes({ GITHUB_REPOSITORY: "o/r" }, H1, H2, f), {}); // トークンが無い
  assert.deepEqual(await fetchCommitTimes(env, H1, H2, async () => ({ ok: false })), {});
  assert.deepEqual(await fetchCommitTimes(env, H1, H2, async () => { throw new Error("x"); }), {});
  const one = await fetchCommitTimes(env, null, H2, async (u) => { assert.match(u, /\/commits\//); return { ok: true, json: async () => ({ commit: { committer: { date: "2026-12-16T01:00:00Z" } } }) }; });
  assert.equal(one.head_time, Date.parse("2026-12-16T01:00:00Z"));
});

test("settings set／get：config.json に書き、ほかの項目は残す。範囲外は書かない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  const env = { UPBEATER_TESTFLIGHT_DIR: dir };
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ xcode_cloud_apps: ["world-rulers."] }));
    assert.equal(await main(["settings", "set", JSON.stringify({ default: { quiet_minutes: 30, max_wait_minutes: 20 } })], env), 1);
    assert.equal(await main(["settings", "set", "{壊れ"], env), 1);
    assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).quiet_minutes, undefined);
    assert.equal(await main(["settings", "set", JSON.stringify({ apps: { "WORLD-rulers.": { quiet_minutes: 10, max_wait_minutes: 30 } } })], env), 0);
    const c = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    assert.deepEqual(c.xcode_cloud_apps, ["world-rulers."]);
    assert.deepEqual(c.apps, { "world-rulers.": { quiet_minutes: 10, max_wait_minutes: 30 } });
    assert.equal(waitFor(loadConfig(dir), "World-Rulers.").quiet_minutes, 10);
    assert.equal(await main(["settings", "get"], env), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("送った後に main が進んでいたら、未送信の起点は新しい版の時刻にする", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  const env = { UPBEATER_TESTFLIGHT_DIR: dir, GITHUB_REPOSITORY: "o/App", GITHUB_SHA: H1 };
  try {
    writeFileSync(join(dir, "App.json"), JSON.stringify({ seen_sha: H2, head_time: T - 5 * MIN, last_change_at: T, pending_since: T - 90 * MIN }));
    await main(["mark-sent"], env, T + MIN);
    const s = JSON.parse(readFileSync(join(dir, "App.json"), "utf8"));
    assert.equal(s.pending_since, T - 5 * MIN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
