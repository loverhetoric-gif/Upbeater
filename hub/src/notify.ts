/**
 * 完了通知：マージ・公開（デプロイ）・TestFlight への提出の完了を、Apple のプッシュ通知（APNs）で
 * Upbeater アプリ（iPhone・Mac）へ直接送る。アプリを閉じていても届く。WORLD ruler. など他の経路は通らない。
 *
 * - 種類ごと・リポジトリごとにオン・オフできる（notify_settings。行が無いリポジトリは全部オン）
 * - 同じ出来事は 1 回だけ（notify_events の id が重複防止のキー。端末側も collapse-id で 1 つにまとめる）
 * - 送り損ねても失わない：送れなかった分は notify_events に残し、Cron で送り直す
 * - 特定のアプリ・言語・公開先に依存しない：公開・TestFlight は、ワークフローの名前とファイル名の一般的な語で見分ける
 * - 本文は最小：リポジトリ名・種類・題名（ログや秘密の値は入れない）
 */
import { apnsConfigured, sendApns, type ApnsSend } from "./apns";
import type { Env, SendKind } from "./env";

export const NOTIFY_KINDS = ["merge", "deploy", "testflight"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type NotifySettings = Record<NotifyKind, boolean>;
export const NOTIFY_DEFAULTS: NotifySettings = { merge: true, deploy: true, testflight: true };

/** 通知の見出し（アプリの画面の文言と合わせる） */
export const KIND_TITLES: Record<NotifyKind, string> = {
  merge: "マージが完了しました",
  deploy: "公開が完了しました",
  testflight: "TestFlight への提出が完了しました",
};
/** 失敗の通知（エラー）の種類と見出し。オン・オフの設定は持たない（エラーは必ず知らせる） */
export const FAILURE_KINDS = { testflight_failed: "TestFlight へ送れませんでした", deploy_failed: "公開できませんでした" } as const;
export type FailureKind = keyof typeof FAILURE_KINDS;
const TITLES: Record<string, string> = { ...KIND_TITLES, ...FAILURE_KINDS };

/** 送り直しの上限と間隔（最初は 5 分、倍々で、最長 1 時間）。超えたら諦める */
export const NOTIFY_MAX_ATTEMPTS = 6;
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const PER_CRON = 20;

/** 1 行の文字だけにして長さを切る（改行・制御文字は空白に） */
export function oneLine(v: string | null | undefined, max: number): string {
  // eslint-disable-next-line no-control-regex
  return (v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

/** ワークフローが TestFlight か公開（デプロイ）かを、名前の語で見分ける（TestFlight を先に見る） */
export function classifyWorkflow(file: string, name: string): "testflight" | "deploy" | null {
  const s = `${file} ${name}`.toLowerCase().replace(/[-_\s]/g, "");
  if (s.includes("testflightsettings")) return null; // 廃止した待ち時間の設定の定義。残っている過去の実行の記録を、TestFlight への送信と数えない
  if (s.includes("testflight")) return "testflight";
  if (/(deploy|release|publish|公開|配信|デプロイ)/.test(s)) return "deploy";
  return null;
}

/** 公開に含めない定義の名前（構造の変更・バックアップ・検査・設定・戻し・見回り） */
const NOT_PUBLISH = /migrat|backup|restore|rollback|settings|probe|(^|[^a-z])(check|audit)([^a-z]|$)|バックアップ|検査|設定|見回り/;

/** 手動の送信・時系列で使う種類。定義の publish（true・false）を先に見て、省かれていれば名前で見分ける */
export function sendKind(file: string, name: string, publish?: boolean): SendKind | null {
  const k = classifyWorkflow(file, name);
  if (k === "testflight") return k;
  if (publish !== undefined) return publish ? "deploy" : null;
  return k === "deploy" && !NOT_PUBLISH.test(`${file.replace(/^\.upbeater\//, "")} ${name}`.toLowerCase()) ? k : null;
}

export async function getNotifySettings(env: Env, repoFullName: string): Promise<NotifySettings> {
  const r = await env.DB.prepare("SELECT merge_enabled, deploy_enabled, testflight_enabled FROM notify_settings WHERE repo_full_name = ?")
    .bind(repoFullName.toLowerCase())
    .first<{ merge_enabled: number; deploy_enabled: number; testflight_enabled: number }>();
  return r ? { merge: r.merge_enabled === 1, deploy: r.deploy_enabled === 1, testflight: r.testflight_enabled === 1 } : { ...NOTIFY_DEFAULTS };
}

export async function setNotifySettings(env: Env, repoFullName: string, patch: Partial<NotifySettings>, now = Date.now()): Promise<NotifySettings> {
  const cur = await getNotifySettings(env, repoFullName);
  const next = { ...cur, ...patch };
  await env.DB.prepare(
    `INSERT INTO notify_settings (repo_full_name, merge_enabled, deploy_enabled, testflight_enabled, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(repo_full_name) DO UPDATE SET merge_enabled = excluded.merge_enabled, deploy_enabled = excluded.deploy_enabled, testflight_enabled = excluded.testflight_enabled, updated_at = excluded.updated_at`,
  )
    .bind(repoFullName.toLowerCase(), next.merge ? 1 : 0, next.deploy ? 1 : 0, next.testflight ? 1 : 0, now)
    .run();
  return next;
}

interface DeviceRow {
  token: string;
  bundle_id: string;
  environment: string;
}

/** 端末の登録（同じトークンなら更新。見た時刻は 1 日に 1 回までしか書かない） */
export async function registerPushDevice(
  env: Env,
  a: { owner_id: string; token: string; platform: "ios" | "macos"; bundle_id: string; environment: "production" | "sandbox" },
  now = Date.now(),
): Promise<{ changed: boolean }> {
  const cur = await env.DB.prepare("SELECT owner_id, platform, bundle_id, environment, seen_at, disabled_at FROM push_devices WHERE token = ?")
    .bind(a.token)
    .first<{ owner_id: string; platform: string; bundle_id: string; environment: string; seen_at: number; disabled_at: number | null }>();
  if (!cur) {
    await env.DB.prepare("INSERT INTO push_devices (token, owner_id, platform, bundle_id, environment, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(a.token, a.owner_id, a.platform, a.bundle_id, a.environment, now, now)
      .run();
    return { changed: true };
  }
  const same = cur.owner_id === a.owner_id && cur.platform === a.platform && cur.bundle_id === a.bundle_id && cur.environment === a.environment && cur.disabled_at === null;
  if (same && now - cur.seen_at < 86_400_000) return { changed: false };
  await env.DB.prepare("UPDATE push_devices SET owner_id = ?, platform = ?, bundle_id = ?, environment = ?, seen_at = ?, disabled_at = NULL WHERE token = ?")
    .bind(a.owner_id, a.platform, a.bundle_id, a.environment, now, a.token)
    .run();
  return { changed: !same };
}

export async function unregisterPushDevice(env: Env, owner_id: string, token: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM push_devices WHERE token = ? AND owner_id = ?").bind(token, owner_id).run();
  return (r.meta.changes ?? 0) > 0;
}

/** 端末へ送る。送り直しが要る端末が 1 台でもあれば true */
/** 出来事の ID の末尾にある実行の ID（通知から、その失敗を開くため）。実行の ID でない物（PR の番号など）は null */
const runIdOf = (id: string): string | null => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(id)?.[0] ?? null;

async function deliver(env: Env, e: { id: string; repo_full_name: string; kind: NotifyKind | FailureKind; title: string }, now: number, send?: ApnsSend): Promise<{ retry: boolean }> {
  const devices = (await env.DB.prepare("SELECT token, bundle_id, environment FROM push_devices WHERE disabled_at IS NULL LIMIT 50").all<DeviceRow>()).results;
  let retry = false;
  const runId = runIdOf(e.id);
  for (const d of devices) {
    const r = await sendApns(env, d, { title: TITLES[e.kind] ?? "Upbeater", body: `${e.repo_full_name}・${e.title}`, collapseId: e.id, data: { kind: e.kind, repo: e.repo_full_name, ...(runId ? { run_id: runId } : {}) } }, { now, send });
    if (r === "invalid") await env.DB.prepare("UPDATE push_devices SET disabled_at = ? WHERE token = ?").bind(now, d.token).run();
    else if (r === "retry") retry = true;
  }
  return { retry };
}

async function settle(env: Env, id: string, attempts: number, retry: boolean, now: number): Promise<void> {
  if (!retry || attempts + 1 >= NOTIFY_MAX_ATTEMPTS) {
    await env.DB.prepare("UPDATE notify_events SET sent_at = ?, attempts = ? WHERE id = ?").bind(now, attempts + 1, id).run();
    return;
  }
  await env.DB.prepare("UPDATE notify_events SET attempts = ?, next_at = ? WHERE id = ?").bind(attempts + 1, now + Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS), id).run();
}

/**
 * 完了を 1 件、記録して端末へ送る。key は出来事を決める値（PR 番号・実行の ID など）で、同じ出来事は 1 回だけ。
 * 設定でオフ・APNs の設定が無い時は何もしない。失敗しても呼び出し元の処理は止めない。新しい出来事なら true
 */
export async function enqueueDone(env: Env, a: { repo: string; kind: NotifyKind; key: string; title: string }, now = Date.now(), send?: ApnsSend): Promise<boolean> {
  try {
    if (!apnsConfigured(env)) return false;
    const repo = a.repo.toLowerCase();
    if (!(await getNotifySettings(env, repo))[a.kind]) return false;
    const id = `${a.kind}-${repo}-${a.key}`.replace(/[^A-Za-z0-9_.\/-]/g, "-");
    const title = oneLine(a.title, 100);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO notify_events (id, repo_full_name, kind, title, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, repo, a.kind, title, now, now).run();
    if ((ins.meta.changes ?? 0) === 0) return false;
    const { retry } = await deliver(env, { id, repo_full_name: repo, kind: a.kind, title }, now, send);
    await settle(env, id, 0, retry, now);
    return true;
  } catch {
    console.error("完了通知の送信に失敗");
    return false;
  }
}

/** エラーの通知（手動の TestFlight の送信の失敗など）。完了通知と同じ表・同じ送り直しを使う。同じ出来事は 1 回だけ */
export async function enqueueFailure(env: Env, a: { repo: string; kind: FailureKind; key: string; title: string }, now = Date.now(), send?: ApnsSend): Promise<boolean> {
  try {
    if (!apnsConfigured(env)) return false;
    const repo = a.repo.toLowerCase();
    const id = `${a.kind}-${repo}-${a.key}`.replace(/[^A-Za-z0-9_.\/-]/g, "-");
    const title = oneLine(a.title, 180);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO notify_events (id, repo_full_name, kind, title, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, repo, a.kind, title, now, now).run();
    if ((ins.meta.changes ?? 0) === 0) return false;
    const { retry } = await deliver(env, { id, repo_full_name: repo, kind: a.kind, title }, now, send);
    await settle(env, id, 0, retry, now);
    return true;
  } catch {
    console.error("エラーの通知の送信に失敗");
    return false;
  }
}

/** Cron から：送り損ねた通知を送り直す（送る物が無い時は索引だけを見て、読む行は 0） */
export async function flushNotifyEvents(env: Env, now = Date.now(), send?: ApnsSend): Promise<number> {
  if (!apnsConfigured(env)) return 0;
  const rows = (await env.DB.prepare("SELECT id, repo_full_name, kind, title, attempts FROM notify_events WHERE sent_at IS NULL AND next_at <= ? ORDER BY next_at LIMIT ?")
    .bind(now, PER_CRON)
    .all<{ id: string; repo_full_name: string; kind: NotifyKind | FailureKind; title: string; attempts: number }>()).results;
  for (const r of rows) {
    const { retry } = await deliver(env, r, now, send);
    await settle(env, r.id, r.attempts, retry, now);
  }
  // 古い記録の片付け（14 日）
  if (rows.length > 0) await env.DB.prepare("DELETE FROM notify_events WHERE sent_at IS NOT NULL AND sent_at < ?").bind(now - 14 * 86_400_000).run();
  return rows.length;
}
