#!/usr/bin/env node
/**
 * TestFlight の「まとめ送り」の送り判定と、Xcode Cloud への振り分け（Runner の Mac に 1 つだけ置く共通の道具）
 *
 * 各アプリの .upbeater/testflight.yml は、最初のジョブでこれを呼ぶだけにする（判定を各アプリへ写さない）。
 *   upbeater-testflight decide      送るか決める。終了コード 0＝この Mac で組み立てて送る・78＝今回は送らない（Runner が「見送り」で終える）
 *   upbeater-testflight mark-sent   送れた版を記録する（送るジョブの最後に呼ぶ）
 *   upbeater-testflight xcc-outcome <ok|timeout|apple-failure>   Xcode Cloud の結果を記録する（呼び口。起動の本体は別の作業）
 *   upbeater-testflight usage       Xcode Cloud の使用時間（直近 31 日・今日）を表示する
 *   upbeater-testflight build-number  Mac で組み立てる時のビルド番号を表示する（日時の番号と、App Store Connect の最新＋1 の大きい方）
 *   upbeater-testflight status      このアプリの記録を表示する
 *
 * 送る条件（手動実行は判定なしで送る）：
 *   - main の最新 ＝ 前回送った版 → 送らない
 *   - 前回送った版の記録が無い（消えた・初めて）→ 送る
 *   - 最後に main の最新が変わってから 60 分静か → 送る
 *   - 送っていない版のうち一番古いものが 4 時間たった → 送る
 *   - 直近に送ろうとして失敗した時は、60 分は繰り返さない（通信の失敗などで 30 分ごとに組み立てない）
 *
 * 記録（アプリごとの小さなファイル）：~/.upbeater/testflight/<リポジトリ名>.json（消えても「送る」側に倒れるだけ）
 * 設定：~/.upbeater/testflight/config.json（無ければ既定。xcode_cloud_apps が空なら今までどおり Mac だけで組み立てる）
 * 環境変数：UPBEATER_TESTFLIGHT_DIR（記録と設定の場所）・GITHUB_REPOSITORY・GITHUB_SHA・GITHUB_EVENT_NAME（Runner が入れる）
 */
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const EXIT_SKIP = 78;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DEFAULT_CONFIG = Object.freeze({
  quiet_minutes: 60, // 最後の取り込みからこれだけ静かなら送る
  max_wait_hours: 4, // 一番古い未送信がこれだけたったら送る
  retry_hold_minutes: 60, // 送ろうとして失敗した後、繰り返さない時間
  xcode_cloud_apps: [], // Xcode Cloud で組み立てる対象（リポジトリ名。最初は空）
  xcc_estimate_minutes: 8, // 今回の見積もり（実測 8 分。終わった実行が xcc_estimate_samples 回たまったら、その平均の切り上げに置き換える）
  xcc_estimate_samples: 3,
  xcode_cloud_targets: {}, // リポジトリ名 → { bundle_id, workflow（既定 Default）, repo_dir（既定 ~/Developer/<リポジトリ名>） }。起動の呼び口が使う
  xcc_month_limit_hours: 20, // 直近 31 日の上限（無料枠 25 時間の内側に収める）
  xcc_day_limit_minutes: 40, // 1 日の上限（今日の合計がこれ未満の時だけ）
  xcc_timeout_minutes: 45, // これで終わらなければ Mac で作り直す
  xcc_hold_hours: 24, // 続けて 2 回失敗したら、この間は Xcode Cloud を使わない
  xcc_failures_before_hold: 2,
});

// ---------------------------------------------------------------- 判定（純粋な関数）

/**
 * 送るかを決める。state は更新後の記録を返す（書き込みは呼び出し側）。
 * @returns {{send:boolean, reason:string, state:object}}
 */
export function decideSend({ now, head, manual, state, cfg }) {
  const s = { ...(state || {}) };
  // 最新の版が変わったら、いつ変わったと見たかを残す（定期実行の間隔の精度で足りる）
  if (s.seen_sha !== head) {
    s.seen_sha = head;
    s.last_change_at = now;
  }
  const noSent = !s.sent_sha;
  if (!noSent && s.sent_sha === head) {
    s.pending_since = null;
    return { send: manual, reason: manual ? "手動実行のため、前回と同じ版でも送ります" : "main の最新は前回送った版と同じです。送りません", state: s };
  }
  // 送っていない版がある：一番古い未送信の時刻を残す
  if (!s.pending_since) s.pending_since = s.last_change_at ?? now;
  if (manual) return { send: true, reason: "手動実行のため、判定なしで送ります", state: s };
  if (noSent) return { send: true, reason: "前回送った版の記録がありません。送ります", state: s };
  if (s.attempt_at && now - s.attempt_at < cfg.retry_hold_minutes * MIN) {
    return { send: false, reason: `直近に送ろうとして済んでいません。${cfg.retry_hold_minutes} 分あけます`, state: s };
  }
  const quiet = now - s.last_change_at;
  if (quiet >= cfg.quiet_minutes * MIN) return { send: true, reason: `最後の取り込みから ${Math.floor(quiet / MIN)} 分静かです。送ります`, state: s };
  const wait = now - s.pending_since;
  if (wait >= cfg.max_wait_hours * HOUR) return { send: true, reason: `一番古い未送信が ${Math.floor(wait / HOUR)} 時間たちました。送ります`, state: s };
  const left = Math.min(cfg.quiet_minutes * MIN - quiet, cfg.max_wait_hours * HOUR - wait);
  return { send: false, reason: `まだ送りません（あと最大 ${Math.ceil(left / MIN)} 分で送る条件になります）`, state: s };
}

/** 分単位の切り上げ */
export function ceilMinutes(startedAt, finishedAt, now = Date.now()) {
  const a = Date.parse(startedAt);
  if (!Number.isFinite(a)) return 0;
  const b = finishedAt ? Date.parse(finishedAt) : now;
  if (!Number.isFinite(b) || b <= a) return 0;
  return Math.ceil((b - a) / MIN);
}

/** 実行の記録 [{started_at, minutes}] から、直近 31 日と今日（Mac の暦の日）の合計 */
export function sumUsage(runs, now) {
  const since = now - 31 * DAY;
  const d0 = new Date(now);
  d0.setHours(0, 0, 0, 0);
  let month = 0;
  let today = 0;
  for (const r of runs) {
    const t = Date.parse(r.started_at);
    if (!Number.isFinite(t)) continue;
    if (t >= since) month += r.minutes;
    if (t >= d0.getTime()) today += r.minutes;
  }
  return { month_minutes: month, today_minutes: today };
}

/**
 * Xcode Cloud を使うか。使うのは「対象アプリ」かつ「直近 31 日の合計＋今回の見積もり ≦ 上限」かつ「今日の合計 < 1 日の上限」
 * かつ「止めている期間でない」時だけ。それ以外は Mac。
 * @returns {{xcc:boolean, reason:string}}
 */
export function routeBuild({ now, app, cfg, usage, hold_until, estimate }) {
  const est = estimate ?? cfg.xcc_estimate_minutes;
  if (!cfg.xcode_cloud_apps.includes(app)) return { xcc: false, reason: "Xcode Cloud の対象ではありません。Mac で組み立てます" };
  if (hold_until && now < hold_until) return { xcc: false, reason: "Xcode Cloud を続けて失敗したため、しばらく使いません。Mac で組み立てます" };
  if (!usage) return { xcc: false, reason: "Xcode Cloud の使用時間を確かめられません。Mac で組み立てます" };
  const limit = cfg.xcc_month_limit_hours * 60;
  if (usage.month_minutes + est > limit) {
    return { xcc: false, reason: `Xcode Cloud の直近 31 日の使用が ${usage.month_minutes} 分で、見積もりを足すと ${cfg.xcc_month_limit_hours} 時間を超えます。Mac で組み立てます` };
  }
  if (usage.today_minutes + est > cfg.xcc_day_limit_minutes) {
    return { xcc: false, reason: `Xcode Cloud の今日の使用が ${usage.today_minutes} 分で、見積もりを足すと 1 日の上限（${cfg.xcc_day_limit_minutes} 分）を超えます。Mac で組み立てます` };
  }
  return { xcc: true, reason: `Xcode Cloud で組み立てます（直近 31 日 ${usage.month_minutes} 分・今日 ${usage.today_minutes} 分）` };
}

/**
 * 1 回の見積もり（分）。終わった実行が xcc_estimate_samples 回以上たまったら、直近 10 回の平均の切り上げ。足りなければ設定の値
 * @param {{minutes:number, succeeded?:boolean}[]} runs
 */
export function estimateMinutes(runs, cfg) {
  const done = (runs || []).filter((r) => r.succeeded && r.minutes > 0).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)).slice(0, 10);
  if (done.length < Math.max(1, cfg.xcc_estimate_samples)) return cfg.xcc_estimate_minutes;
  const m = Math.ceil(done.reduce((t, r) => t + r.minutes, 0) / done.length);
  return Number.isFinite(m) && m > 0 ? m : cfg.xcc_estimate_minutes;
}

/** Mac で組み立てる時のビルド番号：日時の番号（UTC の yyyyMMddHHmm）と、App Store Connect にある最新のビルド番号＋1 の大きい方 */
export function nextBuildNumber(now, latest) {
  const d = new Date(now).toISOString().replace(/\D/g, "").slice(0, 12);
  const l = Number.isFinite(latest) ? latest + 1 : 0;
  return String(Math.max(Number(d), l));
}

/** 起動の呼び口へ渡す環境（無料枠の確認は Upbeater が済ませたこと・打ち切りの分数を伝える） */
export function hookEnv(base, cfg) {
  return Object.assign({}, base, { XCC_QUOTA_CHECKED: "1", XCC_TIMEOUT_MINUTES: String(cfg.xcc_timeout_minutes) });
}

/** Xcode Cloud の結果を記録に反映する。ok 以外が続けて回数に達したら、止める期間を付ける */
export function applyXccOutcome(state, outcome, now, cfg) {
  const s = { ...(state || {}) };
  if (outcome === "ok") {
    s.xcc_failures = 0;
    s.xcc_hold_until = null;
    return s;
  }
  s.xcc_failures = (s.xcc_failures || 0) + 1;
  if (s.xcc_failures >= cfg.xcc_failures_before_hold) s.xcc_hold_until = now + cfg.xcc_hold_hours * HOUR;
  return s;
}

// ---------------------------------------------------------------- 記録・設定

export function baseDir(env = process.env) {
  return env.UPBEATER_TESTFLIGHT_DIR || join(homedir(), ".upbeater", "testflight");
}

export function repoName(env = process.env) {
  const full = String(env.GITHUB_REPOSITORY || "");
  const name = full.split("/").pop();
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error("GITHUB_REPOSITORY がありません（Runner のジョブの中で呼んでください）");
  return name;
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback; // 消えた・壊れた → 初めてと同じ（送る側に倒れる）
  }
}

function writeJson(path, obj) {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function loadConfig(dir) {
  const c = readJson(join(dir, "config.json"), {});
  const cfg = { ...DEFAULT_CONFIG };
  for (const k of Object.keys(DEFAULT_CONFIG)) {
    if (c[k] === undefined) continue;
    if (k === "xcode_cloud_targets") cfg[k] = c[k] && typeof c[k] === "object" && !Array.isArray(c[k]) ? c[k] : {};
    else if (Array.isArray(DEFAULT_CONFIG[k])) cfg[k] = Array.isArray(c[k]) ? c[k].filter((x) => typeof x === "string") : DEFAULT_CONFIG[k];
    else if (typeof c[k] === "number" && Number.isFinite(c[k]) && c[k] >= 0) cfg[k] = c[k];
  }
  return cfg;
}

// ---------------------------------------------------------------- App Store Connect（Xcode Cloud の使用時間）

const ASC = "https://api.appstoreconnect.apple.com";

export function ascToken(env = process.env, nowSec = Math.floor(Date.now() / 1000)) {
  const keyId = env.ASC_KEY_ID || "TGT37VBUY9";
  const issuer = env.ASC_ISSUER_ID || "bd737835-c327-48a7-a397-8e8993d4f593";
  const keyPath = env.ASC_KEY_PATH || join(homedir(), ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`);
  if (!existsSync(keyPath)) throw new Error("App Store Connect API の .p8 ファイルがこの Mac にありません");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b64({ alg: "ES256", kid: keyId, typ: "JWT" });
  const body = b64({ iss: issuer, iat: nowSec, exp: nowSec + 600, aud: "appstoreconnect-v1" });
  const sig = cryptoSign("sha256", Buffer.from(`${head}.${body}`), { key: createPrivateKey(readFileSync(keyPath)), dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${sig.toString("base64url")}`;
}

async function ascGet(url, token) {
  const res = await fetch(url.startsWith("http") ? url : ASC + url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`App Store Connect の応答 ${res.status}`);
  return res.json();
}

/** ciBuildRuns の開始・終了時刻から、直近 31 日の実行を [{id, started_at, minutes}] で返す */
export async function fetchXccRuns(now = Date.now(), token = ascToken()) {
  const since = now - 31 * DAY;
  const out = [];
  let products = await ascGet("/v1/ciProducts?limit=200", token);
  for (;;) {
    for (const p of products.data || []) {
      let page = await ascGet(`/v1/ciProducts/${p.id}/buildRuns?limit=200&sort=-number`, token);
      let more = true;
      while (more) {
        for (const r of page.data || []) {
          const a = r.attributes || {};
          const started = a.startedDate || a.createdDate;
          if (!started) continue;
          if (Date.parse(started) < since) { more = false; continue; }
          out.push({ id: r.id, started_at: started, minutes: ceilMinutes(started, a.finishedDate, now), succeeded: a.executionProgress === "COMPLETE" && a.completionStatus === "SUCCEEDED" });
        }
        if (!more || !page.links?.next) break;
        page = await ascGet(page.links.next, token);
      }
    }
    if (!products.links?.next) break;
    products = await ascGet(products.links.next, token);
  }
  return out;
}

// ---------------------------------------------------------------- 使い方（コマンド）

const log = (s) => console.log(s);

async function cmdDecide(env, now) {
  const dir = baseDir(env);
  const app = repoName(env);
  const head = String(env.GITHUB_SHA || "");
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("GITHUB_SHA がありません（Runner のジョブの中で呼んでください）");
  const manual = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  const cfg = loadConfig(dir);
  const file = join(dir, `${app}.json`);
  const d = decideSend({ now, head, manual, state: readJson(file, {}), cfg });
  log(`送り判定：${d.reason}`);
  if (!d.send) {
    writeJson(file, d.state);
    return EXIT_SKIP;
  }
  d.state.attempt_at = now;
  writeJson(file, d.state);

  // 振り分け：Xcode Cloud の対象なら、使用時間を確かめてから呼ぶ。どこかで失敗したら Mac で作る
  if (cfg.xcode_cloud_apps.includes(app)) {
    let usage = null;
    let runs = [];
    try {
      runs = await fetchXccRuns(now);
      writeJson(join(dir, "xcode-cloud-usage.json"), { updated_at: now, runs });
      usage = sumUsage(runs, now);
    } catch (e) {
      log(`Xcode Cloud の使用時間を読めません（${e.message}）`);
    }
    const r = routeBuild({ now, app, cfg, usage, hold_until: d.state.xcc_hold_until, estimate: estimateMinutes(runs, cfg) });
    log(`振り分け：${r.reason}`);
    if (r.xcc) {
      const outcome = await startXcodeCloud(dir, app, head, cfg);
      const st = applyXccOutcome(readJson(file, {}), outcome, Date.now(), cfg);
      if (outcome === "ok") {
        st.sent_sha = head;
        st.sent_at = Date.now();
        st.pending_since = null;
        st.attempt_at = null;
      }
      writeJson(file, st);
      if (outcome === "ok") {
        log("Xcode Cloud で送れました。Mac では組み立てません");
        return EXIT_SKIP;
      }
      log(`Xcode Cloud が終わらなかった・失敗したため、Mac で作り直します（${outcome}）`);
    }
  }
  return 0;
}

/** Xcode Cloud の起動の呼び口。本体（~/.upbeater/testflight/xcode-cloud-start.sh）は別の作業が置く。無ければ失敗として Mac へ戻す */
async function startXcodeCloud(dir, app, sha, cfg) {
  const hook = join(dir, "xcode-cloud-start.sh");
  if (!existsSync(hook)) return "apple-failure";
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", [hook, app, sha], { stdio: "inherit", detached: true, env: hookEnv(process.env, cfg) });
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } resolve("timeout"); }, (cfg.xcc_timeout_minutes + 2) * MIN); // 呼び口の打ち切り（XCC_TIMEOUT_MINUTES）が先に働くよう 2 分の余裕を置く
    child.on("exit", (code) => { clearTimeout(timer); resolve(code === 0 ? "ok" : "apple-failure"); });
    child.on("error", () => { clearTimeout(timer); resolve("apple-failure"); });
  });
}

function headSha(env) {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : String(env.GITHUB_SHA || "");
}

function cmdMarkSent(env, now) {
  const dir = baseDir(env);
  const file = join(dir, `${repoName(env)}.json`);
  const sha = headSha(env);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("送った版を特定できません");
  const s = readJson(file, {});
  s.sent_sha = sha;
  s.sent_at = now;
  s.attempt_at = null;
  if (s.seen_sha === sha) s.pending_since = null;
  writeJson(file, s);
  log(`送った版を記録しました：${sha.slice(0, 7)}`);
}

function cmdXccOutcome(env, now, outcome) {
  if (!["ok", "timeout", "apple-failure"].includes(outcome)) throw new Error("ok・timeout・apple-failure のどれかを指定してください");
  const dir = baseDir(env);
  const file = join(dir, `${repoName(env)}.json`);
  writeJson(file, applyXccOutcome(readJson(file, {}), outcome, now, loadConfig(dir)));
  log(`Xcode Cloud の結果を記録しました：${outcome}`);
}

async function cmdUsage(env, now) {
  const runs = await fetchXccRuns(now);
  writeJson(join(baseDir(env), "xcode-cloud-usage.json"), { updated_at: now, runs });
  const u = sumUsage(runs, now);
  log(`Xcode Cloud：直近 31 日 ${u.month_minutes} 分（${(u.month_minutes / 60).toFixed(1)} 時間）・今日 ${u.today_minutes} 分・実行 ${runs.length} 件`);
}

/** App Store Connect にある、このアプリの最新のビルド番号（無ければ null）。Xcode Cloud が使った番号も含む */
export async function fetchLatestBuild(bundleId, token = ascToken()) {
  const app = await ascGet(`/v1/apps?filter%5BbundleId%5D=${encodeURIComponent(bundleId)}&limit=2`, token);
  const id = app.data?.[0]?.id;
  if (!id) return null;
  const b = await ascGet(`/v1/builds?filter%5Bapp%5D=${id}&sort=-version&limit=20`, token);
  const nums = (b.data || []).map((x) => Number(x.attributes?.version)).filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : null;
}

async function cmdBuildNumber(env, now) {
  const cfg = loadConfig(baseDir(env));
  let latest = null;
  try {
    const bid = cfg.xcode_cloud_targets[repoName(env)]?.bundle_id || env.UPBEATER_BUNDLE_ID;
    if (bid) latest = await fetchLatestBuild(bid);
  } catch (e) {
    console.error(`最新のビルド番号を読めません（${e.message}）。日時の番号にします`); // 読めない時は日時の番号（今までどおり）
  }
  console.log(nextBuildNumber(now, latest));
}

export async function main(argv, env = process.env, now = Date.now()) {
  const [cmd, arg] = argv;
  switch (cmd) {
    case "decide": return cmdDecide(env, now);
    case "mark-sent": cmdMarkSent(env, now); return 0;
    case "xcc-outcome": cmdXccOutcome(env, now, arg); return 0;
    case "build-number": await cmdBuildNumber(env, now); return 0;
    case "usage": await cmdUsage(env, now); return 0;
    case "status": log(JSON.stringify(readJson(join(baseDir(env), `${repoName(env)}.json`), {}), null, 2)); return 0;
    default:
      console.error("使い方：upbeater-testflight decide | mark-sent | xcc-outcome <ok|timeout|apple-failure> | usage | build-number | status");
      return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      // 判定そのものが壊れた時は「送る」側に倒す（送り損ねるより、1 回余分に送る方が安全）
      console.error(`送り判定でエラー：${e.message}`);
      process.exit(process.argv[2] === "decide" ? 0 : 1);
    },
  );
}
