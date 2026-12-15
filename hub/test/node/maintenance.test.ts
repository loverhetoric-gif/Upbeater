/**
 * Mac のローカルの Hub の手入れ（写し・壊れた時の戻し・空き・履歴の片付け・起動時の再配達）の試験。Node.js の上だけで動かす
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrationFiles, LocalD1Database } from "../../src/platform/node/d1";
import {
  BACKUP_KEEP,
  backupIfDue,
  DISK_FLOOR_BYTES,
  listBackups,
  pickRedeliveries,
  pruneHistory,
  REDELIVER_INTERVAL_MS,
  REDELIVER_MAX,
  redeliverMissed,
  restoreIfCorrupt,
} from "../../src/platform/node/maintenance";
import { LocalR2Bucket } from "../../src/platform/node/r2";
import { maintain, openHub, parseGitHubJson } from "../../src/platform/node/server";

const HUB = join(import.meta.dirname, "..", "..");
const DAY = 86_400_000;
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "upbeater-mnt-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function migrated(path: string) {
  const db = new LocalD1Database(path);
  const dir = join(HUB, "migrations");
  applyMigrationFiles(
    db,
    readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
  );
  return db;
}

describe("SQLite の写しと戻し", () => {
  it("1 日 1 回だけ写しを取り、7 世代を超えた古い写しを消す", () => {
    const d = tmp();
    const db = migrated(join(d, "upbeater.sqlite"));
    const base = Date.UTC(2026, 11, 1, 3);
    expect(backupIfDue(db, join(d, "b"), base)).toBeDefined();
    expect(backupIfDue(db, join(d, "b"), base + 3_600_000)).toBeUndefined();
    for (let i = 1; i <= 9; i++) backupIfDue(db, join(d, "b"), base + i * DAY);
    const all = listBackups(join(d, "b"));
    expect(all.length).toBe(BACKUP_KEEP);
    expect(all.at(-1)).toMatch(/upbeater-20261210\.sqlite$/);
    db.close();
  });

  it("壊れたデータベースは脇に除け、最新の写しに戻して起動する", () => {
    const d = tmp();
    const dbPath = join(d, "upbeater.sqlite");
    const db = migrated(dbPath);
    db.sqlite.exec("INSERT INTO hub_out_state (k, v) VALUES ('probe', 42)");
    backupIfDue(db, join(d, "backups"));
    db.close();
    writeFileSync(dbPath, "壊れたファイル".repeat(1000));
    for (const s of ["-wal", "-shm"]) rmSync(dbPath + s, { force: true });
    const hub = openHub({ dataDir: d, assetsDir: HUB, port: 0, readSecret: () => undefined });
    expect(hub.restored).toMatch(/upbeater-\d{8}\.sqlite$/);
    expect(readdirSync(d).some((f) => f.includes(".corrupt-"))).toBe(true);
    expect((hub.db.sqlite.prepare("SELECT v FROM hub_out_state WHERE k = 'probe'").get() as { v: number }).v).toBe(42);
    hub.ns.stop();
    hub.db.close();
  });

  it("壊れていて写しも無ければ起動しない", () => {
    const d = tmp();
    writeFileSync(join(d, "upbeater.sqlite"), "x".repeat(5000));
    expect(() => restoreIfCorrupt(join(d, "upbeater.sqlite"), join(d, "backups"))).toThrow(/戻せる写しもありません/);
  });
});

describe("ディスクの空き", () => {
  it("下限を割ると、新しいジョブを受けない印を返す", async () => {
    const d = tmp();
    const hub = openHub({ dataDir: d, assetsDir: HUB, port: 0, readSecret: () => undefined });
    expect(await maintain(hub, d, Date.now(), () => DISK_FLOOR_BYTES - 1)).toBe(true);
    expect(await maintain(hub, d, Date.now(), () => DISK_FLOOR_BYTES * 2)).toBe(false);
    expect(existsSync(join(d, "backups"))).toBe(true);
    hub.ns.stop();
    hub.db.close();
  });
});

describe("履歴の片付け", () => {
  it("ログは 30 日、実行の記録は 90 日を過ぎた終わった物だけを消す", async () => {
    const d = tmp();
    const db = migrated(join(d, "upbeater.sqlite"));
    const blobs = new LocalR2Bucket(join(d, "blobs"));
    const now = Date.UTC(2026, 11, 13);
    const s = db.sqlite;
    s.exec("PRAGMA foreign_keys = OFF");
    const cols = (t: string) => s.prepare(`PRAGMA table_info("${t}")`).all() as { name: string; notnull: number; dflt_value: unknown }[];
    const insert = (t: string, v: Record<string, unknown>) => {
      const row: Record<string, unknown> = {};
      for (const c of cols(t)) if (c.notnull && c.dflt_value === null) row[c.name] = c.name.endsWith("_at") || c.name === "number" || c.name === "attempt" || c.name === "seq" || c.name === "size" ? 1 : `v`;
      Object.assign(row, v);
      const k = Object.keys(row);
      s.prepare(`INSERT INTO ${t} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...(Object.values(row) as never[]));
    };
    let num = 0;
    const mk = async (id: string, age: number, status = "completed") => {
      insert("runs", { id, status, number: ++num, created_at: now - age * DAY });
      insert("jobs", { id: `j-${id}`, run_id: id, owner_id: "o", status: status === "completed" ? "succeeded" : "claimed", created_at: now - age * DAY });
      insert("log_chunks", { job_id: `j-${id}`, seq: 0 });
      await blobs.put(`logs/o/j-${id}/1/0`, "log");
    };
    await mk("new", 5);
    await mk("mid", 40);
    await mk("old", 100);
    await mk("oldrunning", 100, "running");
    const r = await pruneHistory(db, blobs, now);
    expect(r).toEqual({ runs: 1, logs: 2 });
    const left = (s.prepare("SELECT id FROM runs ORDER BY id").all() as { id: string }[]).map((x) => x.id);
    expect(left).toEqual(["mid", "new", "oldrunning"]);
    expect(await blobs.get("logs/o/j-new/1/0")).not.toBeNull();
    expect(await blobs.get("logs/o/j-mid/1/0")).toBeNull();
    expect(await blobs.get("logs/o/j-oldrunning/1/0")).not.toBeNull();
    db.close();
  });
});

describe("起動時の再配達", () => {
  it("失敗したまま受けていない配信だけを、配信ごとに 1 件・最大 100 件選ぶ", () => {
    const picks = pickRedeliveries(
      [
        { id: 1, guid: "ok", status_code: 200 },
        { id: 2, guid: "failed-then-ok", status_code: 502 },
        { id: 3, guid: "failed-then-ok", status_code: 200 },
        { id: 4, guid: "lost", status_code: 0 },
        { id: 5, guid: "lost", status_code: 502 },
        { id: 6, guid: "received", status_code: 504 },
      ],
      (g) => g === "received",
    );
    expect(picks.map((p) => p.id)).toEqual([5]);
    const many = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, guid: `g${i}`, status_code: 500 }));
    expect(pickRedeliveries(many, () => false).length).toBe(REDELIVER_MAX);
  });

  it("2^53 を超える配達の ID を丸めずに、そのまま再配達を頼む", async () => {
    // 2026-12-15 の切り替えで、数として読んだ ID が丸まり、再配達がすべて 404 になった
    const list = parseGitHubJson('[{"id":3859735192115617794,"guid":"a","status_code":404},{"id":3859735192115617801,"guid":"a","status_code":404},{"id":12,"guid":"b","status_code":502}]') as {
      id: number | string;
      guid: string;
      status_code: number;
    }[];
    expect(list.map((d) => d.id)).toEqual(["3859735192115617794", "3859735192115617801", 12]);
    expect(pickRedeliveries(list, () => false).map((d) => d.id)).toEqual([12, "3859735192115617801"]);
    const d = tmp();
    const db = migrated(join(d, "upbeater.sqlite"));
    const calls: string[] = [];
    await redeliverMissed(
      db,
      async (path, method = "GET") => {
        calls.push(`${method} ${path}`);
        return path.startsWith("/app/hook/deliveries?") ? list : null;
      },
      async () => undefined,
    );
    expect(calls).toContain("POST /app/hook/deliveries/3859735192115617801/attempts");
    db.close();
  });

  it("5 秒おきに再配達を頼み、1 回の起動で 1 度だけ一覧を読む", async () => {
    const d = tmp();
    const db = migrated(join(d, "upbeater.sqlite"));
    const calls: string[] = [];
    const waits: number[] = [];
    const n = await redeliverMissed(
      db,
      async (path, method = "GET") => {
        calls.push(`${method} ${path}`);
        return path.startsWith("/app/hook/deliveries?")
          ? [
              { id: 10, guid: "a", status_code: 502 },
              { id: 11, guid: "b", status_code: 0 },
            ]
          : null;
      },
      async (ms) => void waits.push(ms),
    );
    expect(n).toBe(2);
    expect(calls).toEqual(["GET /app/hook/deliveries?per_page=100", "POST /app/hook/deliveries/10/attempts", "POST /app/hook/deliveries/11/attempts"]);
    expect(waits).toEqual([REDELIVER_INTERVAL_MS]);
    expect(REDELIVER_INTERVAL_MS).toBeGreaterThanOrEqual(5000);
    // 起動し直しが続いても、5 分の内は GitHub に問い合わせない
    const before = calls.length;
    expect(await redeliverMissed(db, async (p) => void calls.push(p), async () => undefined)).toBe(0);
    expect(calls.length).toBe(before);
    db.close();
  });
});
