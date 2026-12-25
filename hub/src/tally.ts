/**
 * 自動処理の数の知らせ：予定の一覧と、予定で始まった実行の数を、1 時間に 1 通 WORLD ruler. へ送る（event.upbeater.schedule.tally）。
 * 失敗の知らせ（hubout.ts）だけでは「動かなかった処理」が分からない。予定の回数を数えて照らすのは WORLD ruler. の中継（Mac の外）で行う。
 *
 * - 規格：LOVE connect HUB 規格書 第19章。封筒の保存・送り直しは hubout.ts の hub_outbox に任せる
 * - 数は直近 3 日の数え直しで、差分ではない（1 通届かなくても、次の 1 通で直る）
 * - 本文にログ・秘密の値は入れない
 */
import type { Env } from "./env";
import { COMPANY, HUB_ID, signEnvelope } from "./hubout";

export const TALLY_FORMAT = "event.upbeater.schedule.tally";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 日本時間 */
const JST = 9 * HOUR;
/** 今日を含めて数え直す日数 */
export const TALLY_DAYS = 3;
/** 規格の上限（schedules 100 行・days 400 行）と、本文 16 KiB に対する余裕 */
const MAX_SCHEDULES = 100;
const MAX_ROWS = 400;
const MAX_BYTES = 14 * 1024;

const jstDay = (ms: number): string => new Date(ms + JST).toISOString().slice(0, 10);

interface Row {
  day: string;
  repo: string;
  workflow: string;
  ok: number;
  failed: number;
  cancelled: number;
  running: number;
}

export interface Tally {
  at: number;
  from: string;
  schedules: { repo: string; workflow: string; cron: string }[];
  days: Row[];
}

/** 今の予定（一時停止中のリポジトリは動かさないので入れない。入れると、受ける側が「回数が足りない」と知らせる）と、直近の日ごとの実行の数。大きすぎる時は、古い日から外して from を後ろへずらす */
export async function buildTally(env: Env, now: number): Promise<Tally> {
  const schedules = (
    await env.DB.prepare(
      `SELECT r.full_name AS repo, w.file AS workflow, s.cron FROM schedules s JOIN workflows w ON w.id = s.workflow_id JOIN repos r ON r.id = w.repo_id WHERE r.paused = 0 ORDER BY 1, 2, 3 LIMIT ?`,
    )
      .bind(MAX_SCHEDULES)
      .all<Tally["schedules"][number]>()
  ).results;
  const first = Date.parse(`${jstDay(now - (TALLY_DAYS - 1) * DAY)}T00:00:00Z`) - JST;
  // 更新の時刻は始まった時刻より前にならないので、索引（runs_updated）で読む範囲を絞れる
  const rows = (
    await env.DB.prepare(
      `SELECT date((x.created_at + ?) / 1000, 'unixepoch') AS day, r.full_name AS repo, x.workflow_file AS workflow,
              SUM(x.conclusion IS 'success') AS ok, SUM(x.conclusion IS 'failure' OR x.conclusion IS 'definition_error') AS failed,
              SUM(x.conclusion IS 'cancelled') AS cancelled, SUM(x.status <> 'completed') AS running
         FROM runs x JOIN repos r ON r.id = x.repo_id
        WHERE x.updated_at >= ? AND x.created_at >= ? AND x.event = 'schedule'
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
    )
      .bind(JST, first, first)
      .all<Row>()
  ).results;
  const t: Tally = { at: now, from: jstDay(first), schedules, days: rows };
  while (t.from < jstDay(now) && (t.days.length > MAX_ROWS || new TextEncoder().encode(JSON.stringify(t)).byteLength > MAX_BYTES)) {
    t.from = jstDay(Date.parse(`${t.from}T00:00:00Z`) - JST + DAY);
    t.days = t.days.filter((r) => r.day >= t.from);
  }
  return t;
}

/** この 1 時間の分をまだ作っていなければ、封筒にして hub_outbox に入れる。署名鍵が読めない間は何もしない（false） */
export async function queueTally(env: Env, now: number): Promise<boolean> {
  const id = `upb-tally-${Math.floor(now / HOUR)}`;
  if (await env.DB.prepare("SELECT 1 FROM hub_outbox WHERE id = ?").bind(id).first()) return false;
  const envelope: Record<string, unknown> = { v: 1, l: "event", f: TALLY_FORMAT, id, co: COMPANY, by: HUB_ID, at: now, c: 1, b: await buildTally(env, now) };
  const sig = await signEnvelope(env.HUB_KEY_LOVERHETORIC, envelope);
  if (!sig) return false;
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO hub_outbox (id, envelope, next_at, created_at) VALUES (?, ?, ?, ?)").bind(id, JSON.stringify({ ...envelope, sig }), now, now).run();
  return (ins.meta.changes ?? 0) > 0;
}
