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
 *   upbeater-testflight urgent <リポジトリ名> [分|off]  急ぎの印（次の作業がこの公開を待っている）。既定 360 分で切れ、送れたら消える
 *   upbeater-testflight settings get|set '<JSON>'  待ち時間の設定を表示する・保存する（全体の既定とアプリごとの上書き）
 *   upbeater-testflight status      このアプリの記録を表示する
 *
 * 振り分け（xcode_cloud_apps の物だけ）：枠（月 20 時間・1 日 40 分）・続けて失敗した時の止め・使用量が読めない時の Mac を先に確かめ、
 * その上で「Mac の待ち＋組み立て」と「Xcode Cloud の見積もり（上位 80% 点）」を比べて早く届く方へ送る。急ぐ物は互角の幅の内なら Mac。
 * 判定の材料と結果は ~/.upbeater/testflight/route-log.jsonl に残す（DESIGN.md「到着時刻の比較」）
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
 * 設定：~/.upbeater/testflight/config.json（無ければ既定。xcode_cloud_apps が空なら今までどおり Mac だけで組み立てる）
 * 環境変数：UPBEATER_TESTFLIGHT_DIR（記録と設定の場所）・GITHUB_REPOSITORY・GITHUB_SHA・GITHUB_EVENT_NAME（Runner が入れる）
 */
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const EXIT_SKIP = 78;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DEFAULT_CONFIG = Object.freeze({
  quiet_minutes: 20, // 静けさの待ち：main の最新のコミット（squash マージ）からこれだけ静かなら送る（2026-12-19 実測から。0 は次の判定ですぐ送る）
  max_wait_minutes: 60, // 最長の待ち：送っていない一番古いコミットからこれだけたったら送る（2026-12-19 実測から。旧項目 max_wait_hours も読む）
  apps: {}, // アプリごとの上書き：登録名（小文字にそろえる）→ { quiet_minutes, max_wait_minutes }。無いアプリは全体の値
  retry_hold_minutes: 60, // 送ろうとして失敗した後、繰り返さない時間
  xcode_cloud_apps: [], // Xcode Cloud で組み立てる対象（リポジトリ名。最初は空）
  xcc_estimate_minutes: 8, // Xcode Cloud の実測が少ない間の既定（試しの組み立ての実測 8 分）。実測が estimate_min_samples 件たまれば上位の分位点に置き換わる
  mac_estimate_minutes: 11, // 仮：Mac の組み立ての実測が少ない間の既定（runner.log 2026-12-05〜18 の TestFlight 用ジョブ成功 100 件の最大。中央 4 分・上位 80% 点 5 分）
  estimate_quantile: 0.8, // 見積もりは平均でなく上位 80% 点（悪い方寄り。Xcode Cloud の実測が 4〜24 分とばらつくため）
  estimate_min_samples: 5, // 5 件未満では上位 80% 点が最大と同じになるため、それまでは既定と実測の最大の大きい方
  estimate_window: 10, // 直近 10 件で見積もる
  xcc_urgent_margin_minutes: 10, // 互角の幅の既定（実測 7 件の上位 80% 点 19 分−中央 9 分）。実測が足りれば実測の幅に置き換わる
  xcc_margin_floor_minutes: 2, // 互角の幅の下限（xcode-cloud-run.sh が 2 分おきに終わりを確かめるため）
  urgent_default_minutes: 360, // upbeater-testflight urgent の既定の長さ（まとめ送りの最長の待ちの上限 24 時間より短く、1 日の作業の区切りに収まる長さ）
  stale_job_minutes: 120, // これより古い「始まって終わっていない」重いジョブ・送れていない Mac の組み立ては、止まった跡として待ちに数えない（ジョブの打ち切り 60 分の 2 倍）
  xcode_cloud_targets: {}, // リポジトリ名 → { bundle_id, workflow（既定 Default）, repo_dir（既定 ~/Developer/<リポジトリ名>） }。起動の呼び口が使う
  xcc_month_limit_hours: 20, // 直近 31 日の上限（無料枠 25 時間の内側に収める）
  xcc_day_limit_minutes: 40, // 1 日の上限（今日の合計がこれ未満の時だけ）
  xcc_timeout_minutes: 45, // これで終わらなければ Mac で作り直す
  xcc_hold_hours: 24, // 続けて 2 回失敗したら、この間は Xcode Cloud を使わない
  xcc_failures_before_hold: 2,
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
  if (!cfg.xcode_cloud_apps.some((a) => appKey(a) === appKey(app))) return { xcc: false, reason: "Xcode Cloud の対象ではありません。Mac で組み立てます" };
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

/** 並べた数の p 分位点（最近順位法：小さい方から ceil(p×件数) 番目。補間しないので、必ず実測のどれかの値になる） */
export function quantile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const k = Math.min(v.length, Math.max(1, Math.ceil(p * v.length)));
  return v[k - 1];
}

/**
 * 実測の並びから見積もりを作る（Xcode Cloud と Mac の両方で同じ作り方）。
 * 直近 window 件の上位 quantile の分位点（悪い方寄り）と中央値、その差（ばらつきの幅）。
 * 件数が min_samples に足りない時は「既定値と実測の最大の大きい方」（少ない実測では分位点が最大と同じになるため、最大を使って悪い方に倒す）。
 * @param {number[]} recent 新しい順の所要時間（分）
 * @returns {{minutes:number, median:number|null, spread:number|null, samples:number, basis:string}}
 */
export function estimateFrom(recent, { fallback, quantile: q, min_samples, window }) {
  const xs = recent.filter((m) => Number.isFinite(m) && m > 0).slice(0, Math.max(1, window));
  if (xs.length < Math.max(1, min_samples)) {
    const mx = xs.length ? Math.max(...xs) : 0;
    return { minutes: Math.max(fallback, mx), median: null, spread: null, samples: xs.length, basis: xs.length ? `実測 ${xs.length} 件（${min_samples} 件未満）のため、既定 ${fallback} 分と実測の最大 ${mx} 分の大きい方` : `実測が無いため既定の ${fallback} 分` };
  }
  const hi = quantile(xs, q);
  const med = quantile(xs, 0.5);
  return { minutes: hi, median: med, spread: hi - med, samples: xs.length, basis: `直近 ${xs.length} 件の上位 ${Math.round(q * 100)}% 点（中央 ${med} 分）` };
}

/**
 * Xcode Cloud の 1 回の見積もり（分）。成功した実行の所要時間（届くまで＝依頼から終了。無い記録は開始から終了）から作る。
 * @param {{minutes:number, wall_minutes?:number, succeeded?:boolean, started_at:string}[]} runs
 */
export function xccEstimate(runs, cfg) {
  const recent = (runs || [])
    .filter((r) => r.succeeded)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    .map((r) => (r.wall_minutes > 0 ? r.wall_minutes : r.minutes));
  return estimateFrom(recent, { fallback: cfg.xcc_estimate_minutes, quantile: cfg.estimate_quantile, min_samples: cfg.estimate_min_samples, window: cfg.estimate_window });
}

/** Mac の組み立ての見積もり（このアプリの mac_runs [{at, minutes}] から。作り方は Xcode Cloud と同じ） */
export function macEstimate(macRuns, cfg) {
  const recent = (macRuns || []).slice().sort((a, b) => b.at - a.at).map((r) => r.minutes);
  return estimateFrom(recent, { fallback: cfg.mac_estimate_minutes, quantile: cfg.estimate_quantile, min_samples: cfg.estimate_min_samples, window: cfg.estimate_window });
}

const LOG_START = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) ジョブ ([0-9a-f-]{36})（[^）]*?(・重いジョブ)?）を始めます/;
const LOG_END = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} ジョブ ([0-9a-f-]{36})：/;

/**
 * Runner の記録（runner.log。時刻は Mac の暦）から、ジョブの始まりと、始まってまだ終わっていないジョブを読む
 * @returns {{starts: Map<string,{at:number, heavy:boolean}>, open: {id:string, at:number, heavy:boolean}[]}}
 */
export function parseRunnerLog(text) {
  const starts = new Map();
  const ended = new Set();
  for (const line of String(text || "").split("\n")) {
    const m = LOG_START.exec(line);
    if (m) {
      const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
      starts.set(m[7], { at, heavy: !!m[8] });
      ended.delete(m[7]); // 試行し直し
      continue;
    }
    const e = LOG_END.exec(line);
    if (e) ended.add(e[1]);
  }
  const open = [];
  for (const [id, s] of starts) if (!ended.has(id)) open.push({ id, ...s });
  return { starts, open };
}

/**
 * Mac の待ち（分）。①動いている重いジョブの残り（見積もり−経過）②ほかのアプリで Mac と決めてまだ送れていない物 1 件ごとに見積もり。
 * ②のうち、決めた後に始まった重いジョブがある物は①で数えたとみなして重ねない。合計を重いジョブの枠の数で割って切り上げ。
 * log が null（読めない）なら null。
 * @param {{log:{open:{at:number,heavy:boolean}[]}|null, now:number, mac_minutes:number, pending:number[], slots:number, cfg:object}} p
 */
export function macQueue({ log, now, mac_minutes, pending, slots, cfg, self }) {
  if (!log) return null;
  const stale = cfg.stale_job_minutes * MIN;
  // 判定しているジョブ自身（self＝UPBEATER_JOB_ID）は待ちに数えない
  const running = log.open.filter((j) => j.heavy && j.id !== self && now - j.at >= 0 && now - j.at < stale).sort((a, b) => a.at - b.at);
  const left = running.map((j) => Math.max(0, mac_minutes - Math.floor((now - j.at) / MIN)));
  const used = new Set();
  let waiting = 0;
  for (const t of (pending || []).filter((t) => Number.isFinite(t) && now - t >= 0 && now - t < stale).sort((a, b) => a - b)) {
    const i = running.findIndex((j, k) => !used.has(k) && j.at >= t);
    if (i >= 0) used.add(i); // 決めた後に始まった重いジョブ＝これの組み立てとみなす
    else waiting += 1;
  }
  const n = Math.max(1, Math.floor(slots) || 1);
  const total = left.reduce((a, b) => a + b, 0) + waiting * mac_minutes;
  return { minutes: Math.ceil(total / n), running: running.length, running_left: left, waiting, slots: n };
}

/**
 * 急ぎかどうか（次の作業がこの公開を待っているか）。手動実行・環境 UPBEATER_TESTFLIGHT_URGENT・upbeater-testflight urgent の印のどれか
 * @returns {{urgent:boolean, source:string}}
 */
export function urgency({ manual, env, state, now }) {
  if (manual) return { urgent: true, source: "手動実行（人が待っている）" };
  const v = String(env?.UPBEATER_TESTFLIGHT_URGENT || "").trim().toLowerCase();
  if (v === "1" || v === "true") return { urgent: true, source: "環境 UPBEATER_TESTFLIGHT_URGENT" };
  if (state?.urgent_until && now < state.urgent_until) return { urgent: true, source: `upbeater-testflight urgent の印（${new Date(state.urgent_until).toISOString()} まで）` };
  return { urgent: false, source: "急ぎの印なし（まとめ送り）" };
}

/**
 * 早く届く方を選ぶ（枠の確認 routeBuild を通った後だけ呼ぶ）。
 * 急がない物：Xcode Cloud ≦ Mac なら Xcode Cloud（互角なら Mac を空ける）。急ぐ物：Mac ≦ Xcode Cloud＋互角の幅 なら Mac（予測の立つ方）
 * @returns {{xcc:boolean, mac_eta:number, xcc_eta:number, margin:number, reason:string}}
 */
export function chooseRoute({ queue, mac, xcc, urgent, cfg }) {
  const macEta = queue.minutes + mac.minutes;
  const xccEta = xcc.minutes;
  const margin = Math.max(cfg.xcc_margin_floor_minutes, xcc.spread ?? cfg.xcc_urgent_margin_minutes);
  const nums = `Mac は待ち ${queue.minutes} 分＋組み立て ${mac.minutes} 分＝${macEta} 分、Xcode Cloud は ${xccEta} 分`;
  if (urgent) {
    if (macEta <= xccEta + margin) return { xcc: false, mac_eta: macEta, xcc_eta: xccEta, margin, reason: `急ぎ：${nums}。互角の幅 ${margin} 分の内側なので、予測の立つ Mac で組み立てます` };
    return { xcc: true, mac_eta: macEta, xcc_eta: xccEta, margin, reason: `急ぎ：${nums}。互角の幅 ${margin} 分を超えて Xcode Cloud が早いので、Xcode Cloud で組み立てます` };
  }
  if (xccEta <= macEta) return { xcc: true, mac_eta: macEta, xcc_eta: xccEta, margin, reason: `${nums}。Xcode Cloud が早いか同じなので、Xcode Cloud で組み立てます（Mac を空ける）` };
  return { xcc: false, mac_eta: macEta, xcc_eta: xccEta, margin, reason: `${nums}。Mac が早いので、Mac で組み立てます` };
}

/** 互換：Xcode Cloud の見積もりの分だけを返す */
export function estimateMinutes(runs, cfg) {
  return xccEstimate(runs, cfg).minutes;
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
    // リポジトリ名の大文字小文字の違いは同じアプリ（小文字にそろえる）
    if (k === "xcode_cloud_targets") cfg[k] = c[k] && typeof c[k] === "object" && !Array.isArray(c[k]) ? Object.fromEntries(Object.entries(c[k]).map(([n, v]) => [appKey(n), v])) : {};
    else if (k === "xcode_cloud_apps") cfg[k] = Array.isArray(c[k]) ? [...new Set(c[k].filter((x) => typeof x === "string").map(appKey))] : DEFAULT_CONFIG[k];
    else if (Array.isArray(DEFAULT_CONFIG[k])) cfg[k] = Array.isArray(c[k]) ? c[k].filter((x) => typeof x === "string") : DEFAULT_CONFIG[k];
    else if (typeof c[k] === "number" && Number.isFinite(c[k]) && c[k] >= 0) cfg[k] = c[k];
  }
  if (!(cfg.estimate_quantile > 0 && cfg.estimate_quantile <= 1)) cfg.estimate_quantile = DEFAULT_CONFIG.estimate_quantile;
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
          const run = { id: r.id, started_at: started, minutes: ceilMinutes(started, a.finishedDate, now), succeeded: a.executionProgress === "COMPLETE" && a.completionStatus === "SUCCEEDED" };
          // 届くまでの時間（依頼から終了。Apple 側の待ちを含む）。使用量の数え方（minutes＝開始から終了）は変えない
          if (a.createdDate && a.finishedDate) run.wall_minutes = ceilMinutes(a.createdDate, a.finishedDate, now);
          out.push(run);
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

  d.state.route = "mac"; // 既定は Mac（ほかのアプリの判定が、Mac の待ちとして数える）
  writeJson(file, d.state);

  // 振り分け：Xcode Cloud の対象なら、枠を確かめ、届く時刻を比べてから呼ぶ。どこかで失敗したら Mac で作る
  if (cfg.xcode_cloud_apps.some((a) => appKey(a) === appKey(app))) {
    let usage = null;
    let runs = [];
    try {
      runs = await fetchXccRuns(now, ascToken(env)); // 鍵の場所は渡された環境から読む（試験が本物に問い合わせない）
      writeJson(join(dir, "xcode-cloud-usage.json"), { updated_at: now, runs });
      usage = sumUsage(runs, now);
    } catch (e) {
      log(`Xcode Cloud の使用時間を読めません（${e.message}）`);
    }
    const xcc = xccEstimate(runs, cfg);
    const mac = macEstimate(d.state.mac_runs, cfg);
    const urg = urgency({ manual, env, state: d.state, now });
    const entry = { at: new Date(now).toISOString(), app, sha: head, urgent: urg.urgent, urgent_source: urg.source, usage, xcc, mac };
    const r = routeBuild({ now, app, cfg, usage, hold_until: d.state.xcc_hold_until, estimate: xcc.minutes });
    let useXcc = r.xcc;
    let reason = r.reason;
    if (r.xcc) {
      const runnerLog = readRunnerLog(env);
      const queue = macQueue({ log: runnerLog ? parseRunnerLog(runnerLog) : null, now, mac_minutes: mac.minutes, pending: pendingMacBuilds(dir, app, now, cfg), slots: Number(env.UPBEATER_RUNNER_MAX_HEAVY_JOBS) || 1, cfg, self: String(env.UPBEATER_JOB_ID || "") });
      entry.queue = queue;
      if (!queue) {
        useXcc = false;
        reason = "Mac の待ち行列（Runner の記録）を読めません。Mac で組み立てます";
      } else {
        const c = chooseRoute({ queue, mac, xcc, urgent: urg.urgent, cfg });
        Object.assign(entry, { mac_eta: c.mac_eta, xcc_eta: c.xcc_eta, margin: c.margin });
        useXcc = c.xcc;
        reason = c.reason;
      }
    }
    entry.route = useXcc ? "xcc" : "mac";
    entry.reason = reason;
    appendRouteLog(dir, entry);
    log(`振り分け：${reason}`);
    log(`  見積もりの根拠：Xcode Cloud ${xcc.minutes} 分（${xcc.basis}）・Mac ${mac.minutes} 分（${mac.basis}）・${urg.source}`);
    if (useXcc) {
      writeJson(file, { ...readJson(file, {}), route: "xcc" });
      const outcome = await startXcodeCloud(dir, app, head, cfg);
      const st = applyXccOutcome(readJson(file, {}), outcome, Date.now(), cfg);
      if (outcome === "ok") {
        st.sent_sha = head;
        st.sent_at = Date.now();
        st.pending_since = null;
        st.attempt_at = null;
        st.urgent_until = null;
        st.route = null;
      } else {
        st.route = "mac"; // Mac で作り直す
        st.attempt_at = Date.now();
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

/** Runner の記録（runner.log）の末尾 512 KB。無い・読めない時は null */
export function readRunnerLog(env = process.env) {
  const path = env.UPBEATER_RUNNER_LOG || join(homedir(), "Library", "Application Support", "upbeater-runner", "logs", "runner.log");
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf8");
    return len < size ? text.slice(text.indexOf("\n") + 1) : text; // 途中から読んだ最初の 1 行は捨てる
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** ほかのアプリで、この道具が Mac と決めてまだ送れていない物の「決めた時刻」 */
export function pendingMacBuilds(dir, self, now, cfg) {
  const out = [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  const skip = new Set(["config.json", "xcode-cloud-usage.json", `${self}.json`]);
  for (const n of names) {
    if (!n.endsWith(".json") || skip.has(n)) continue;
    const s = readJson(join(dir, n), null);
    if (s && s.route === "mac" && Number.isFinite(s.attempt_at) && now - s.attempt_at < cfg.stale_job_minutes * MIN) out.push(s.attempt_at);
  }
  return out;
}

/** 判定の記録を 1 行足す（~/.upbeater/testflight/route-log.jsonl）。1 MB を超えたら古い半分を捨てる。記録の失敗で判定は止めない */
export function appendRouteLog(dir, entry) {
  const path = join(dir, "route-log.jsonl");
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (statSync(path).size > 1024 * 1024) {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, lines.slice(Math.floor(lines.length / 2)).join("\n") + "\n", { mode: 0o600 });
      renameSync(tmp, path);
    }
  } catch (e) {
    console.error(`判定の記録を書けません（${e.message}）`);
  }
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
  // Mac の組み立て時間の実測：このジョブ（UPBEATER_JOB_ID）の始まりから今まで。見つからなければ残さない
  const job = String(env.UPBEATER_JOB_ID || "");
  const text = job ? readRunnerLog(env) : null;
  const start = text ? parseRunnerLog(text).starts.get(job) : null;
  if (start && now > start.at) {
    const minutes = Math.ceil((now - start.at) / MIN);
    s.mac_runs = [{ at: now, minutes }, ...(Array.isArray(s.mac_runs) ? s.mac_runs : [])].slice(0, 10);
    log(`Mac の組み立て時間を記録しました：${minutes} 分`);
  }
  s.sent_sha = sha;
  s.sent_at = now;
  s.attempt_at = null;
  s.attempt_manual = false;
  s.urgent_until = null;
  s.route = null;
  // 組み立ての間に main が進んでいた時は、まだ送っていない版の起点を、その新しい版の時刻にする（送った版の古い時刻を残さない）
  if (s.seen_sha === sha) s.pending_since = null;
  else s.pending_since = (Number.isFinite(s.head_time) ? s.head_time : null) ?? s.last_change_at ?? now;
  writeJson(file, s);
  log(`送った版を記録しました：${sha.slice(0, 7)}`);
}

/** 急ぎの印を付ける（次の作業がこの公開を待っている）。upbeater-testflight urgent <リポジトリ名> [分] ／ off で消す */
function cmdUrgent(env, now, repo, arg) {
  if (!repo || !/^[A-Za-z0-9._-]+$/.test(repo)) throw new Error("使い方：upbeater-testflight urgent <リポジトリ名> [分|off]");
  const dir = baseDir(env);
  const file = join(dir, `${repo}.json`);
  const s = readJson(file, {});
  if (arg === "off") {
    s.urgent_until = null;
    writeJson(file, s);
    log(`急ぎの印を消しました：${repo}`);
    return;
  }
  const minutes = arg === undefined ? loadConfig(dir).urgent_default_minutes : Number(arg);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) throw new Error("分は 1〜10080 の数で指定してください");
  s.urgent_until = now + minutes * MIN;
  writeJson(file, s);
  log(`急ぎの印を付けました：${repo}（${new Date(s.urgent_until).toISOString()} まで。送れたら消えます）`);
}

function cmdXccOutcome(env, now, outcome) {
  if (!["ok", "timeout", "apple-failure"].includes(outcome)) throw new Error("ok・timeout・apple-failure のどれかを指定してください");
  const dir = baseDir(env);
  const file = join(dir, `${repoName(env)}.json`);
  writeJson(file, applyXccOutcome(readJson(file, {}), outcome, now, loadConfig(dir)));
  log(`Xcode Cloud の結果を記録しました：${outcome}`);
}

async function cmdUsage(env, now) {
  const runs = await fetchXccRuns(now, ascToken(env));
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
    const bid = cfg.xcode_cloud_targets[appKey(repoName(env))]?.bundle_id || env.UPBEATER_BUNDLE_ID;
    if (bid) latest = await fetchLatestBuild(bid, ascToken(env));
  } catch (e) {
    console.error(`最新のビルド番号を読めません（${e.message}）。日時の番号にします`); // 読めない時は日時の番号（今までどおり）
  }
  console.log(nextBuildNumber(now, latest));
}

/**
 * 待ち時間の設定：settings get（今の設定を JSON で表示）／ settings set '<JSON>'（Hub の set_testflight_settings が
 * .upbeater/testflight-settings.yml で渡す。範囲外は書かずに終了コード 1 と理由）。ほかの項目（Xcode Cloud など）は残す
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
    case "xcc-outcome": cmdXccOutcome(env, now, arg); return 0;
    case "urgent": cmdUrgent(env, now, arg, arg2); return 0;
    case "build-number": await cmdBuildNumber(env, now); return 0;
    case "usage": await cmdUsage(env, now); return 0;
    case "settings": return cmdSettings(env, arg, arg2);
    case "status": log(JSON.stringify(readJson(join(baseDir(env), `${repoName(env)}.json`), {}), null, 2)); return 0;
    default:
      console.error("使い方：upbeater-testflight decide | mark-sent | xcc-outcome <ok|timeout|apple-failure> | urgent <リポジトリ名> [分|off] | usage | build-number | settings get|set '<JSON>' | status");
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
