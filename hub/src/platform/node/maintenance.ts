/**
 * Mac のローカルの Hub の手入れ（docs/DESIGN.md「あらゆる局面」「新しく決める数値」。数値は 2026-12-13 に利用者が承認）
 * - SQLite の写し：1 日 1 回（VACUUM INTO）、7 世代。起動時に壊れていれば最新の写しに戻す
 * - ディスクの空き：下限 10 GB。割ったら新しいジョブを受けない（今のジョブは続ける）
 * - 履歴の保存：実行の記録 90 日、ログ 30 日
 * - 起動時の再配達：GitHub App の失敗した配達のうち、まだ受けていない配信だけを 1 回の起動で最大 100 件・5 秒おきに再配達してもらう
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LocalD1Database } from "./d1";
import type { LocalR2Bucket } from "./r2";

export const BACKUP_KEEP = 7;
export const DISK_FLOOR_BYTES = 10 * 1024 ** 3;
export const RUN_RETENTION_MS = 90 * 86_400_000;
export const LOG_RETENTION_MS = 30 * 86_400_000;
export const REDELIVER_MAX = 100;
export const REDELIVER_INTERVAL_MS = 5_000;
/** 起動し直しが続いても GitHub に短い間隔で問い合わせない：前回の再配達の問い合わせからこの間は飛ばす（定期処理と同じ 5 分） */
export const REDELIVER_MIN_GAP_MS = 5 * 60_000;

const BACKUP_RE = /^upbeater-(\d{8})\.sqlite$/;

/** 写しの日付（日本時間の日付。1 日 1 回の区切り） */
export function backupDay(now: number): string {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
}

export function listBackups(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => BACKUP_RE.test(f))
    .sort()
    .map((f) => join(dir, f));
}

/** 今日の写しが無ければ取り、7 世代を超えた古い写しを消す。取ったら写しの場所を返す */
export function backupIfDue(db: LocalD1Database, dir: string, now = Date.now()): string | undefined {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `upbeater-${backupDay(now)}.sqlite`);
  let made: string | undefined;
  if (!existsSync(file)) {
    const tmp = `${file}.tmp`;
    rmSync(tmp, { force: true });
    db.sqlite.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    renameSync(tmp, file); // 途中で落ちても半端な写しを残さない
    made = file;
  }
  const all = listBackups(dir);
  for (const old of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) rmSync(old, { force: true });
  return made;
}

function quickCheck(path: string): boolean {
  try {
    const d = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = d.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
      return rows.length === 1 && rows[0]!.quick_check === "ok";
    } finally {
      d.close();
    }
  } catch {
    return false;
  }
}

/**
 * 起動前の点検：データベースが壊れていれば、壊れたファイルを脇に除け、点検に通る最新の写しに戻す。
 * 戻した写しの場所を返す（壊れていない・ファイルが無い時は undefined。戻せる写しが無ければ投げる）
 */
export function restoreIfCorrupt(dbPath: string, backupDir: string, now = Date.now()): string | undefined {
  if (!existsSync(dbPath) || quickCheck(dbPath)) return undefined;
  for (const b of listBackups(backupDir).reverse()) {
    if (!quickCheck(b)) continue;
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, `${dbPath}${suffix}.corrupt-${now}`);
    copyFileSync(b, dbPath);
    return b;
  }
  throw new Error("データベースが壊れていて、戻せる写しもありません");
}

/** 置き場所のディスクの空き（バイト） */
export function freeBytes(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** 保存期間を過ぎた履歴を消す。消した実行の数とログの数を返す */
export async function pruneHistory(db: LocalD1Database, blobs: LocalR2Bucket, now = Date.now()): Promise<{ runs: number; logs: number }> {
  const s = db.sqlite;
  // ログ（30 日）：終わった実行のジョブのログの台帳とファイル
  const logJobs = s
    .prepare(
      `SELECT j.id AS id, j.owner_id AS owner FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.status = 'completed' AND r.created_at < ? AND EXISTS (SELECT 1 FROM log_chunks c WHERE c.job_id = j.id)`,
    )
    .all(now - LOG_RETENTION_MS) as { id: string; owner: string }[];
  for (const j of logJobs) {
    await deletePrefix(blobs, `logs/${j.owner}/${j.id}/`);
    s.prepare("DELETE FROM log_chunks WHERE job_id = ?").run(j.id);
  }
  // 実行の記録（90 日）：終わった実行と、その下のジョブ・手順・ログ・成果物
  const runs = s.prepare("SELECT id FROM runs WHERE status = 'completed' AND created_at < ?").all(now - RUN_RETENTION_MS) as { id: string }[];
  for (const r of runs) {
    const arts = s.prepare("SELECT a.r2_key AS key FROM artifacts a JOIN jobs j ON j.id = a.job_id WHERE j.run_id = ?").all(r.id) as { key: string }[];
    if (arts.length) await blobs.delete(arts.map((a) => a.key));
    s.exec("BEGIN IMMEDIATE");
    try {
      for (const t of ["steps", "log_chunks", "artifacts"]) s.prepare(`DELETE FROM ${t} WHERE job_id IN (SELECT id FROM jobs WHERE run_id = ?)`).run(r.id);
      s.prepare("DELETE FROM jobs WHERE run_id = ?").run(r.id);
      s.prepare("DELETE FROM runs WHERE id = ?").run(r.id);
      s.exec("COMMIT");
    } catch (e) {
      s.exec("ROLLBACK");
      throw e;
    }
  }
  return { runs: runs.length, logs: logJobs.length };
}

async function deletePrefix(blobs: LocalR2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await blobs.list({ prefix, cursor });
    if (page.objects.length) await blobs.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export interface Delivery {
  /** 配達の ID。2^53 を超えるため、数として読むと丸まり、再配達を頼んでも 404 になる（appApi が文字列で渡す） */
  id: number | string;
  guid: string;
  status_code: number;
  delivered_at?: string;
}

/**
 * 再配達してもらう配信を選ぶ：失敗した配達（2xx 以外）のうち、同じ配信 ID の成功が無く、Hub がまだ受けていないもの。
 * 配信 ID ごとに最新の 1 件だけ、古い順に最大 REDELIVER_MAX 件
 */
export function pickRedeliveries(deliveries: Delivery[], received: (guid: string) => boolean): Delivery[] {
  const byGuid = new Map<string, Delivery[]>();
  for (const d of deliveries) byGuid.set(d.guid, [...(byGuid.get(d.guid) ?? []), d]);
  const out: Delivery[] = [];
  for (const [guid, ds] of byGuid) {
    if (ds.some((d) => d.status_code >= 200 && d.status_code < 300)) continue;
    if (received(guid)) continue;
    out.push(ds.reduce((a, b) => (BigInt(a.id) > BigInt(b.id) ? a : b)));
  }
  return out.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)).slice(0, REDELIVER_MAX);
}

/**
 * 起動時に 1 回だけ、届かなかった Webhook を再配達してもらう（定期的な問い合わせはしない）。
 * gh は GitHub App の JWT で GitHub API を呼ぶ関数（path・method を受け、JSON を返す）
 */
export async function redeliverMissed(
  db: LocalD1Database,
  gh: (path: string, method?: string) => Promise<unknown>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now(),
): Promise<number> {
  const last = db.sqlite.prepare("SELECT v FROM hub_out_state WHERE k = 'redeliver_at'").get() as { v: number } | undefined;
  if (last && now - last.v < REDELIVER_MIN_GAP_MS) return 0;
  db.sqlite.prepare("INSERT OR REPLACE INTO hub_out_state (k, v) VALUES ('redeliver_at', ?)").run(now);
  const list = (await gh("/app/hook/deliveries?per_page=100")) as Delivery[];
  const has = db.sqlite.prepare("SELECT 1 FROM webhook_deliveries WHERE delivery_id = ?");
  const picks = pickRedeliveries(Array.isArray(list) ? list : [], (guid) => has.get(guid) !== undefined);
  let n = 0;
  for (const d of picks) {
    if (n > 0) await wait(REDELIVER_INTERVAL_MS);
    try {
      await gh(`/app/hook/deliveries/${d.id}/attempts`, "POST");
      n++;
    } catch {
      console.error("再配達を頼めませんでした", d.id);
    }
  }
  return n;
}
