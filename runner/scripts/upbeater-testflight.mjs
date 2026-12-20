#!/usr/bin/env node
/**
 * TestFlight の「まとめ送り」の送り判定（Runner の Mac に 1 つだけ置く共通の道具。組み立ては必ずこの Mac で行う）
 *
 * 各アプリの .upbeater/testflight.yml は、最初のジョブでこれを呼ぶだけにする（判定を各アプリへ写さない）。
 *   upbeater-testflight decide      送るか決める。終了コード 0＝この Mac で組み立てて送る・78＝今回は送らない（Runner が「見送り」で終える）
 *   upbeater-testflight mark-sent   送れた版を記録する（送るジョブの最後に呼ぶ）
 *   upbeater-testflight build-number  Mac で組み立てる時のビルド番号を表示する（日時の番号と、App Store Connect の最新＋1 の大きい方）
 *   upbeater-testflight settings get|set '<JSON>'  待ち時間の設定を表示する・保存する（全体の既定とアプリごとの上書き）
 *   upbeater-testflight status      このアプリの記録を表示する
 *
 * 送る条件（手動実行は判定なしで送る）：
 *   - main の最新 ＝ 前回送った版 → 送らない
 *   - 前回送った版の記録が無い（消えた・初めて）→ 送る
 *   - main の最新のコミット（squash マージの時刻）から「静けさの待ち」（既定 20 分）静か → 送る
 *   - 送っていない一番古いコミットから「最長の待ち」（既定 60 分）たった → 送る
 *   - 待ち時間は config.json の全体の値と apps.<登録名> の上書き（大文字小文字は同じアプリ）。コミットの時刻が読めない時は気づいた時刻から数える
 *   - 定期の判定が起こした送信が失敗した時は、60 分は繰り返さない（手動の送信の失敗にはかけない）
 *
 * 記録（アプリごとの小さなファイル）：~/.upbeater/testflight/<リポジトリ名>.json（消えても「送る」側に倒れるだけ）
 * 設定：~/.upbeater/testflight/config.json（無ければ既定）
 * 環境変数：UPBEATER_TESTFLIGHT_DIR（記録と設定の場所）・GITHUB_REPOSITORY・GITHUB_SHA・GITHUB_EVENT_NAME（Runner が入れる）
 */
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const EXIT_SKIP = 78;
const MIN = 60_000;
const HOUR = 60 * MIN;

export const DEFAULT_CONFIG = Object.freeze({
  quiet_minutes: 20, // 静けさの待ち：main の最新のコミット（squash マージ）からこれだけ静かなら送る（2026-12-19 実測から。0 は次の判定ですぐ送る）
  max_wait_minutes: 60, // 最長の待ち：送っていない一番古いコミットからこれだけたったら送る（2026-12-19 実測から。旧項目 max_wait_hours も読む）
  apps: {}, // アプリごとの上書き：登録名（小文字にそろえる）→ { quiet_minutes, max_wait_minutes }。無いアプリは全体の値
  retry_hold_minutes: 60, // 送ろうとして失敗した後、繰り返さない時間
});

// ---------------------------------------------------------------- 判定（純粋な関数）

/** 待ち時間の範囲（設定の画面・MCP・config.json の検査で共通） */
export const WAIT_LIMITS = Object.freeze({ quiet_min: 0, quiet_max: 240, max_min: 10, max_max: 1440 });

/** リポジトリの登録名を比べる形にする（大文字小文字の違いは同じアプリ。world-rulers. と WORLD-rulers. は同じ） */
export function appKey(name) {
  return String(name || "").trim().toLowerCase();
}

/**
 * 待ち時間の組を確かめる。正しければ null、外れていれば理由（日本語）。
 * 静けさ 0〜240 分（0 は次の判定ですぐ送る）・最長 10〜1440 分・最長 ≧ 静けさ。整数の分だけ
 */
export function validateWait(w) {
  const q = w?.quiet_minutes;
  const m = w?.max_wait_minutes;
  const L = WAIT_LIMITS;
  if (!Number.isInteger(q) || q < L.quiet_min || q > L.quiet_max) return `静けさの待ちは ${L.quiet_min}〜${L.quiet_max} 分の整数で指定してください`;
  if (!Number.isInteger(m) || m < L.max_min || m > L.max_max) return `最長の待ちは ${L.max_min}〜${L.max_max} 分の整数で指定してください`;
  if (m < q) return "最長の待ちは静けさの待ち以上にしてください";
  return null;
}

/** このアプリに効く待ち時間（アプリごとの上書きがあればそれ、無ければ全体の値） */
export function waitFor(cfg, app) {
  const o = cfg.apps?.[appKey(app)];
  if (o) return { quiet_minutes: o.quiet_minutes, max_wait_minutes: o.max_wait_minutes, source: "アプリごとの設定" };
  return { quiet_minutes: cfg.quiet_minutes, max_wait_minutes: cfg.max_wait_minutes, source: "全体の設定" };
}

/** コミットの時刻として使えるか（数で、今より 5 分以上先でない） */
function commitTime(t, now) {
  return Number.isFinite(t) && t > 0 && t <= now + 5 * MIN ? t : null;
}

/**
 * 送るかを決める。state は更新後の記録を返す（書き込みは呼び出し側）。
 * 待ちの起点は「main の最新コミットの時刻（committer＝squash マージの時刻）」と「送っていない一番古いコミットの時刻」。
 * コミットの時刻が読めない時だけ、判定が変更に気づいた時刻（last_change_at）に戻す。
 * 待ち時間は毎回 cfg から読む（設定を変えたら次の判定から新しい値。待ちを最初からやり直さない）。
 * @param {{now:number, head:string, head_time?:number|null, oldest_time?:number|null, manual:boolean, state:object, cfg:object, app?:string}} p
 * @returns {{send:boolean, reason:string, state:object}}
 */
export function decideSend({ now, head, head_time = null, oldest_time = null, manual, state, cfg, app = "" }) {
  const s = { ...(state || {}) };
  const w = waitFor(cfg, app);
  // 最新の版が変わったら、いつ変わったと見たかと、そのコミットの時刻を残す
  if (s.seen_sha !== head) {
    s.seen_sha = head;
    s.last_change_at = now;
    s.head_time = commitTime(head_time, now);
  } else if (!commitTime(s.head_time, now) && commitTime(head_time, now)) {
    s.head_time = head_time; // 前回読めなかった時刻が今回読めた
  }
  const noSent = !s.sent_sha;
  if (!noSent && s.sent_sha === head) {
    s.pending_since = null;
    return { send: manual, reason: manual ? "手動実行のため、前回と同じ版でも送ります（前回と同じ版です）" : "main の最新は前回送った版と同じです。送りません", state: s };
  }
  const changeAt = commitTime(s.head_time, now) ?? s.last_change_at ?? now;
  // 送っていない版がある：一番古い未送信の時刻を残す（一番古い未送信のコミットの時刻、無ければ最新のコミットの時刻、それも無ければ気づいた時刻）
  const oldest = Math.min(changeAt, commitTime(oldest_time, now) ?? Infinity);
  if (!s.pending_since || oldest < s.pending_since) s.pending_since = oldest;
  if (manual) return { send: true, reason: "手動実行のため、判定なしで送ります", state: s };
  if (noSent) return { send: true, reason: "前回送った版の記録がありません。送ります", state: s };
  // 失敗の後の間あけは、定期の判定が起こした送信の失敗だけにかける（手動の送信の失敗は、人が見てエラーの通知で知る）
  if (s.attempt_at && !s.attempt_manual && now - s.attempt_at < cfg.retry_hold_minutes * MIN) {
    return { send: false, reason: `直近に送ろうとして済んでいません。${cfg.retry_hold_minutes} 分あけます`, state: s };
  }
  const quiet = now - changeAt;
  if (quiet >= w.quiet_minutes * MIN) return { send: true, reason: `最後の取り込みから ${Math.floor(quiet / MIN)} 分静かです（静けさの待ち ${w.quiet_minutes} 分・${w.source}）。送ります`, state: s };
  const wait = now - s.pending_since;
  if (wait >= w.max_wait_minutes * MIN) return { send: true, reason: `一番古い未送信から ${Math.floor(wait / MIN)} 分たちました（最長の待ち ${w.max_wait_minutes} 分・${w.source}）。送ります`, state: s };
  const left = Math.min(w.quiet_minutes * MIN - quiet, w.max_wait_minutes * MIN - wait);
  return { send: false, reason: `まだ送りません（あと最大 ${Math.ceil(left / MIN)} 分で送る条件になります。静けさ ${w.quiet_minutes} 分・最長 ${w.max_wait_minutes} 分・${w.source}）`, state: s };
}

/** Mac で組み立てる時のビルド番号：日時の番号（UTC の yyyyMMddHHmm）と、App Store Connect にある最新のビルド番号＋1 の大きい方 */
export function nextBuildNumber(now, latest) {
  const d = new Date(now).toISOString().replace(/\D/g, "").slice(0, 12);
  const l = Number.isFinite(latest) ? latest + 1 : 0;
  return String(Math.max(Number(d), l));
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

/** config.json から待ち時間の組を読む（新しい分単位の項目、無ければ旧項目 max_wait_hours）。読めない・範囲外は null */
function readWait(c, fallback) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const w = { quiet_minutes: c.quiet_minutes ?? fallback.quiet_minutes, max_wait_minutes: c.max_wait_minutes ?? (Number.isFinite(c.max_wait_hours) ? Math.round(c.max_wait_hours * 60) : fallback.max_wait_minutes) };
  return validateWait(w) ? null : w;
}

export function loadConfig(dir) {
  return parseConfig(readJson(join(dir, "config.json"), {}));
}

/** config.json の中身を設定にする（無い・壊れた・範囲外の項目は既定。送る側に倒れる） */
export function parseConfig(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const cfg = { ...DEFAULT_CONFIG };
  for (const k of Object.keys(DEFAULT_CONFIG)) {
    if (c[k] === undefined || k === "apps" || k === "quiet_minutes" || k === "max_wait_minutes") continue;
    if (Array.isArray(DEFAULT_CONFIG[k])) cfg[k] = Array.isArray(c[k]) ? c[k].filter((x) => typeof x === "string") : DEFAULT_CONFIG[k];
    else if (typeof c[k] === "number" && Number.isFinite(c[k]) && c[k] >= 0) cfg[k] = c[k];
  }
  // 待ち時間（全体）：範囲外・最長＜静けさなら組ごと既定に戻す
  const g = readWait(c, DEFAULT_CONFIG) || { quiet_minutes: DEFAULT_CONFIG.quiet_minutes, max_wait_minutes: DEFAULT_CONFIG.max_wait_minutes };
  cfg.quiet_minutes = g.quiet_minutes;
  cfg.max_wait_minutes = g.max_wait_minutes;
  // アプリごとの上書き：名前は小文字にそろえる。欠けた項目は全体の値で補い、範囲外の上書きは捨てる（全体の値で動く）
  cfg.apps = {};
  if (c.apps && typeof c.apps === "object" && !Array.isArray(c.apps)) {
    for (const [name, v] of Object.entries(c.apps)) {
      const w = readWait(v, g);
      if (w && appKey(name)) cfg.apps[appKey(name)] = w;
    }
  }
  return cfg;
}

/** 設定の画面・MCP に返す待ち時間の設定（全体・アプリごと・範囲・既定） */
export function waitSettings(cfg) {
  return {
    default: { quiet_minutes: cfg.quiet_minutes, max_wait_minutes: cfg.max_wait_minutes },
    apps: cfg.apps,
    limits: WAIT_LIMITS,
    builtin: { quiet_minutes: DEFAULT_CONFIG.quiet_minutes, max_wait_minutes: DEFAULT_CONFIG.max_wait_minutes },
  };
}

/**
 * 待ち時間の設定を config.json に反映する（ほかの項目は残す）。範囲外は書かずに理由を返す。
 * patch：{ default?: {quiet_minutes, max_wait_minutes}, apps?: { <登録名>: {quiet_minutes, max_wait_minutes} | null } }（null は上書きを外す）
 * @returns {{ok:true, settings:object}|{ok:false, error:string}}
 */
export function applyWaitSettings(raw, patch) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  if (!patch || typeof patch !== "object") return { ok: false, error: "設定の中身がありません" };
  if (patch.default !== undefined) {
    const w = { quiet_minutes: patch.default?.quiet_minutes, max_wait_minutes: patch.default?.max_wait_minutes };
    const e = validateWait(w);
    if (e) return { ok: false, error: `全体の設定：${e}` };
    c.quiet_minutes = w.quiet_minutes;
    c.max_wait_minutes = w.max_wait_minutes;
    delete c.max_wait_hours; // 旧項目は新しい項目に置き換える
  }
  if (patch.apps !== undefined) {
    if (!patch.apps || typeof patch.apps !== "object" || Array.isArray(patch.apps)) return { ok: false, error: "アプリごとの設定の形が違います" };
    // 今ある上書きも小文字にそろえて引き継ぐ（大文字小文字の違う 2 つは 1 つにまとまる）
    const apps = {};
    if (c.apps && typeof c.apps === "object" && !Array.isArray(c.apps)) for (const [k, v] of Object.entries(c.apps)) if (appKey(k)) apps[appKey(k)] = v;
    for (const [name, v] of Object.entries(patch.apps)) {
      const k = appKey(name);
      if (!/^[a-z0-9._-]+$/.test(k)) return { ok: false, error: `アプリの名前が正しくありません：${name}` };
      if (v === null) { delete apps[k]; continue; }
      const w = { quiet_minutes: v?.quiet_minutes, max_wait_minutes: v?.max_wait_minutes };
      const e = validateWait(w);
      if (e) return { ok: false, error: `${name}：${e}` };
      apps[k] = w;
    }
    c.apps = apps;
  }
  return { ok: true, config: c, settings: waitSettings(parseConfig(c)) };
}

// ---------------------------------------------------------------- App Store Connect（ビルド番号の読み取り）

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
  const prev = readJson(file, {});
  // コミットの時刻は、最新が変わった時だけ GitHub に 1 回聞く（定期の判定ごとには聞かない。読めなければ気づいた時刻で数える）
  const times = prev.seen_sha !== head ? await fetchCommitTimes(env, prev.sent_sha, head) : {};
  const d = decideSend({ now, head, head_time: times.head_time ?? null, oldest_time: times.oldest_time ?? null, manual, state: prev, cfg, app });
  log(`送り判定：${d.reason}`);
  if (!d.send) {
    writeJson(file, d.state);
    return EXIT_SKIP;
  }
  d.state.attempt_at = now;
  d.state.attempt_manual = manual; // 手動の送信の失敗には、定期の判定の間あけ（retry_hold_minutes）をかけない
  writeJson(file, d.state);

  // 組み立ては必ずこの Mac で行う（Xcode Cloud への振り分けは 2026-12-19 に外した）
  return 0;
}

/**
 * main の最新コミットと、送っていない一番古いコミットの committer 時刻（ミリ秒。squash マージの時刻）。
 * GitHub の compare（前回送った版…最新）か commits（送った版が無い時）を 1 回だけ読む。トークンはジョブに渡る
 * GITHUB_TOKEN（このリポジトリだけの短期トークン）。無い・読めない時は {}（呼び出し側は気づいた時刻に戻す）
 */
export async function fetchCommitTimes(env, sentSha, head, fetchImpl = globalThis.fetch) {
  const repo = String(env.GITHUB_REPOSITORY || "");
  const token = String(env.GITHUB_TOKEN || "");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || !token || !/^[0-9a-f]{40}$/.test(head)) return {};
  const ok = /^[0-9a-f]{40}$/.test(String(sentSha || "")) && sentSha !== head;
  const url = ok ? `https://api.github.com/repos/${repo}/compare/${sentSha}...${head}` : `https://api.github.com/repos/${repo}/commits/${head}`;
  try {
    const r = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "upbeater-testflight" }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return {};
    const j = await r.json();
    const t = (c) => Date.parse(c?.commit?.committer?.date ?? "");
    if (!ok) {
      const h = t(j);
      return Number.isFinite(h) ? { head_time: h, oldest_time: h } : {};
    }
    const ts = (Array.isArray(j.commits) ? j.commits : []).map(t).filter(Number.isFinite);
    const head_time = t(j.commits?.find((c) => c.sha === head));
    return { head_time: Number.isFinite(head_time) ? head_time : ts.length ? Math.max(...ts) : null, oldest_time: ts.length ? Math.min(...ts) : null };
  } catch {
    return {};
  }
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
  s.attempt_manual = false;
  // 組み立ての間に main が進んでいた時は、まだ送っていない版の起点を、その新しい版の時刻にする（送った版の古い時刻を残さない）
  if (s.seen_sha === sha) s.pending_since = null;
  else s.pending_since = (Number.isFinite(s.head_time) ? s.head_time : null) ?? s.last_change_at ?? now;
  writeJson(file, s);
  log(`送った版を記録しました：${sha.slice(0, 7)}`);
}

/** App Store Connect にある、このアプリの最新のビルド番号（無ければ null） */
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
    const bid = env.UPBEATER_BUNDLE_ID;
    if (bid) latest = await fetchLatestBuild(bid, ascToken(env));
  } catch (e) {
    console.error(`最新のビルド番号を読めません（${e.message}）。日時の番号にします`); // 読めない時は日時の番号（今までどおり）
  }
  console.log(nextBuildNumber(now, latest));
}

/**
 * 待ち時間の設定：settings get（今の設定を JSON で表示）／ settings set '<JSON>'（Hub の set_testflight_settings が
 * .upbeater/testflight-settings.yml で渡す。範囲外は書かずに終了コード 1 と理由）。ほかの項目は残す
 */
function cmdSettings(env, sub, arg) {
  const dir = baseDir(env);
  const path = join(dir, "config.json");
  if (sub === "get") {
    log(JSON.stringify(waitSettings(loadConfig(dir)), null, 2));
    return 0;
  }
  if (sub !== "set") throw new Error("使い方：upbeater-testflight settings get | set '<JSON>'");
  let patch;
  try {
    patch = JSON.parse(String(arg || ""));
  } catch {
    console.error("設定の JSON を読めません");
    return 1;
  }
  const r = applyWaitSettings(readJson(path, {}), patch);
  if (!r.ok) {
    console.error(`設定を保存しませんでした：${r.error}`);
    return 1;
  }
  writeJson(path, r.config);
  log(`待ち時間の設定を保存しました。次の送り判定から使います：${JSON.stringify(r.settings.default)}・アプリごと ${JSON.stringify(r.settings.apps)}`);
  return 0;
}

export async function main(argv, env = process.env, now = Date.now()) {
  const [cmd, arg, arg2] = argv;
  switch (cmd) {
    case "decide": return cmdDecide(env, now);
    case "mark-sent": cmdMarkSent(env, now); return 0;
    case "build-number": await cmdBuildNumber(env, now); return 0;
    case "settings": return cmdSettings(env, arg, arg2);
    case "status": log(JSON.stringify(readJson(join(baseDir(env), `${repoName(env)}.json`), {}), null, 2)); return 0;
    default:
      console.error("使い方：upbeater-testflight decide | mark-sent | build-number | settings get|set '<JSON>' | status");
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
