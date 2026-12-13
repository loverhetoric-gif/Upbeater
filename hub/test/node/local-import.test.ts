/**
 * D1 から Mac のローカルの Hub へ設定と身元の表を移す道具（scripts/local-import.mjs）の試験。Node.js の上だけで動かす
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error 型の無い .mjs の道具
import { blobPath, IMPORT_TABLES, importAll, latestReleases } from "../../scripts/local-import.mjs";
import { applyMigrationFiles, LocalD1Database } from "../../src/platform/node/d1";

const HUB = join(import.meta.dirname, "..", "..");

function freshDb(): DatabaseSync {
  const d = new LocalD1Database(":memory:");
  const dir = join(HUB, "migrations");
  applyMigrationFiles(
    d,
    readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
  );
  return d.sqlite as unknown as DatabaseSync;
}

describe("D1 から設定の表を移す", () => {
  it("移す表はすべてローカルの表にあり、履歴の表は含まない", () => {
    const db = freshDb();
    const names = (IMPORT_TABLES as [string][]).map(([t]) => t);
    for (const t of names) expect(db.prepare(`PRAGMA table_info("${t}")`).all().length, t).toBeGreaterThan(0);
    for (const h of ["runs", "jobs", "steps", "log_chunks", "operations", "webhook_deliveries", "hub_outbox", "oauth_codes"]) expect(names).not.toContain(h);
    // ビルド番号・TestFlight の番号が戻らないよう、repos（next_run_number）を必ず移す
    expect(names).toContain("repos");
  });

  it("ローカルにある列だけを入れ、表の行数を返す。開いていない自動マージは読まない", () => {
    const db = freshDb();
    const cols = (t: string) => (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string; notnull: number; dflt_value: unknown }[]);
    // 必須の列に値を入れた最小の行を作る
    const row = (t: string, extra: Record<string, unknown>) => {
      const r: Record<string, unknown> = { not_in_local: "x" };
      for (const c of cols(t)) if (c.notnull && c.dflt_value === null) r[c.name] = typeof extra[c.name] === "undefined" ? (c.name.endsWith("_at") || c.name === "seq" || c.name.startsWith("next_") ? 1 : `v-${c.name}`) : extra[c.name];
      return { ...r, ...extra };
    };
    const seen: Record<string, string | undefined> = {};
    const data: Record<string, unknown[]> = {
      owners: [row("owners", { id: "o1" })],
      repos: [row("repos", { id: "r1", owner_id: "o1", next_run_number: 42 })],
    };
    const counts = importAll(db, (t: string, where?: string) => {
      seen[t] = where;
      return data[t] ?? [];
    });
    expect(counts.owners).toBe(1);
    expect(counts.repos).toBe(1);
    expect((db.prepare("SELECT next_run_number AS n FROM repos WHERE id = 'r1'").get() as { n: number }).n).toBe(42);
    expect(seen.auto_merges).toMatch(/waiting/);
  });

  it("参照の食い違いがあれば何も入れずに巻き戻す", () => {
    const db = freshDb();
    const required = (t: string) =>
      Object.fromEntries(
        (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string; notnull: number; dflt_value: unknown }[])
          .filter((c) => c.notnull && c.dflt_value === null)
          .map((c) => [c.name, c.name.endsWith("_at") ? 1 : `v-${c.name}`]),
      );
    // 無いリポジトリを指す定義
    expect(() => importAll(db, (t: string) => (t === "workflows" ? [{ ...required("workflows"), id: "w1", repo_id: "missing" }] : []))).toThrow(/参照の食い違い/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM workflows").get() as { n: number }).n).toBe(0);
  });

  it("配布物はリポジトリ×種類ごとに ready の最新だけ", () => {
    const db = freshDb();
    db.exec("PRAGMA foreign_keys = OFF");
    const ins = db.prepare("INSERT INTO releases (id, owner_id, repo_id, platform, seq, commit_sha, r2_key, sha256, status, created_at) VALUES (?, 'o', ?, ?, ?, 'c', ?, 's', ?, 1)");
    ins.run("a", "r1", "ios", 1, "k/a", "ready");
    ins.run("b", "r1", "ios", 2, "k/b", "ready");
    ins.run("c", "r1", "ios", 3, "k/c", "discarded");
    ins.run("d", "r1", "android", 1, "k/d", "ready");
    expect((latestReleases(db) as { key: string }[]).map((r) => r.key).sort()).toEqual(["k/b", "k/d"]);
  });

  it("置き場所の外を指すキーを断る", () => {
    expect(() => blobPath("/tmp/blobs", "../etc/passwd")).toThrow();
    expect(blobPath("/tmp/blobs", "a/b")).toBe("/tmp/blobs/a/b");
  });
});
