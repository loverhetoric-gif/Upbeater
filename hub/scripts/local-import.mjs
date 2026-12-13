#!/usr/bin/env node
/**
 * D1 から Mac のローカルの Hub（SQLite）へ、設定と身元の表だけを移す（docs/DESIGN.md「データの移し方」）
 *
 *   node hub/scripts/local-import.mjs [--data-dir <置き場所>] [--dry-run] [--from-json <フォルダ>] [--no-blobs]
 *
 *   - D1 は表ごとに 1 回だけ全件を読む（wrangler d1 execute --remote）。履歴の表は読まない
 *   - 配布物（R2）は、端末が今のバージョンを照合するのに要る最新のもの（リポジトリ×種類ごとに ready の最新）だけを移し、SHA-256 を照合する
 *   - --dry-run：本物の置き場所を変えず、写しのデータベース（<置き場所>/import-dry-run.sqlite）に入れて数だけを出す
 *   - --from-json：D1 を読まず、<フォルダ>/<表>.json（行の配列）から入れる（予行・試験用）
 *   - 値はログに出さない（表ごとの行数だけ）。ローカルの Hub を止めてから使う（動いていれば止める）
 * 終了コード：0 = 移した／1 = 失敗（何も書き換えない）／2 = 使い方の誤り
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HUB = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 移す表（並びは参照の向き：参照される側を先に）と、読む時の絞り込み */
export const IMPORT_TABLES = [
  ["owners"],
  ["repos"],
  ["workflows"],
  ["schedules"],
  ["secrets"],
  ["runners"],
  ["devices"],
  ["push_devices"],
  ["apns_token"],
  ["dist_settings"],
  ["dist_targets"],
  ["releases"],
  ["installs"],
  ["notify_settings"],
  ["oauth_clients"],
  ["oauth_tokens"],
  ["oauth_preapprovals"],
  ["mcp_tokens"],
  ["auto_merges", "status IN ('waiting', 'merging')"],
  ["hub_out_state"],
];

const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** D1 から 1 つの表を読む（全件を 1 回） */
function readD1(table, where) {
  const sql = `SELECT * FROM ${quoteIdent(table)}${where ? ` WHERE ${where}` : ""}`;
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "upbeater", "--remote", "--json", "--command", sql], {
    cwd: HUB,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 512 << 20,
  }).toString();
  const parsed = JSON.parse(out);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || !Array.isArray(first.results)) throw new Error(`${table} を読めません`);
  return first.results;
}

/** 行を入れる（ローカルにある列だけ）。同じ主キーは置き換える */
export function insertRows(db, table, rows) {
  const cols = new Set(db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name));
  if (cols.size === 0) throw new Error(`ローカルのデータベースに表 ${table} がありません（Hub を一度起動して migrations を当ててください）`);
  let n = 0;
  for (const row of rows) {
    const keys = Object.keys(row).filter((k) => cols.has(k));
    if (keys.length === 0) continue;
    db.prepare(`INSERT OR REPLACE INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
      ...keys.map((k) => row[k]),
    );
    n++;
  }
  return n;
}

/** 表をすべて 1 つのトランザクションで入れる。参照の食い違いがあれば巻き戻す */
export function importAll(db, read) {
  const counts = {};
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [table, where] of IMPORT_TABLES) counts[table] = insertRows(db, table, read(table, where));
    const bad = db.prepare("PRAGMA foreign_key_check").all();
    if (bad.length) throw new Error(`参照の食い違いが ${bad.length} 件あります（${[...new Set(bad.map((b) => b.table))].join("・")}）`);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  return counts;
}

/** 端末が照合する最新の配布物（リポジトリ×種類ごとに ready の最新） */
export function latestReleases(db) {
  return db
    .prepare(
      `SELECT r.r2_key AS key, r.sha256 AS sha256 FROM releases r
       WHERE r.status = 'ready' AND r.r2_key IS NOT NULL
         AND r.seq = (SELECT MAX(x.seq) FROM releases x WHERE x.repo_id = r.repo_id AND x.platform = r.platform AND x.status = 'ready')`,
    )
    .all();
}

/** 置き場所の外を指すキーを断る（r2.ts と同じ決まり） */
export function blobPath(root, key) {
  const p = resolve(root, key);
  if (!p.startsWith(resolve(root) + sep)) throw new Error("置き場所の外を指すキーです");
  return p;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function copyBlob(blobsDir, key, sha256) {
  const dest = blobPath(blobsDir, key);
  if (existsSync(dest) && (!sha256 || sha256File(dest) === sha256)) return "あり";
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.importing`;
  execFileSync("npx", ["wrangler", "r2", "object", "get", `upbeater-blobs/${key}`, "--remote", "--file", tmp], { cwd: HUB, stdio: "ignore" });
  if (sha256 && sha256File(tmp) !== sha256) {
    rmSync(tmp, { force: true });
    throw new Error("配布物の SHA-256 が合いません");
  }
  renameSync(tmp, dest);
  return "移した";
}

function main() {
  const args = process.argv.slice(2);
  let dataDir = join(homedir(), "Library", "Application Support", "Upbeater", "hub");
  let dry = false;
  let fromJson;
  let blobs = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--data-dir") dataDir = args[++i];
    else if (a === "--dry-run") dry = true;
    else if (a === "--from-json") fromJson = args[++i];
    else if (a === "--no-blobs") blobs = false;
    else {
      console.error("使い方：node hub/scripts/local-import.mjs [--data-dir <置き場所>] [--dry-run] [--from-json <フォルダ>] [--no-blobs]");
      process.exit(2);
    }
  }
  const live = join(dataDir, "upbeater.sqlite");
  if (!existsSync(live)) {
    console.error(`ローカルのデータベースがありません：${live}（Hub を一度起動して migrations を当ててください）`);
    process.exit(1);
  }
  let target = live;
  if (dry) {
    target = join(dataDir, "import-dry-run.sqlite");
    rmSync(target, { force: true });
    const src = new DatabaseSync(live);
    src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    src.close();
  } else {
    // 入れる前の写し（失敗・やり直しの時に戻せるように）
    copyFileSync(live, join(dataDir, `before-import-${Date.now()}.sqlite`));
  }
  const read = fromJson ? (table) => (existsSync(join(fromJson, `${table}.json`)) ? JSON.parse(readFileSync(join(fromJson, `${table}.json`), "utf8")) : []) : readD1;
  const db = new DatabaseSync(target);
  try {
    const counts = importAll(db, read);
    for (const [t, n] of Object.entries(counts)) console.log(`${t}：${n} 行`);
    if (blobs && !fromJson) {
      const blobsDir = join(dry ? join(dataDir, "import-dry-run-blobs") : join(dataDir, "blobs"));
      for (const r of latestReleases(db)) console.log(`配布物 ${createHash("sha256").update(r.key).digest("hex").slice(0, 8)}：${copyBlob(blobsDir, r.key, r.sha256)}`);
    }
    console.log(dry ? `予行が終わりました（本物の置き場所は変えていません：${target}）` : "移し終えました");
  } catch (e) {
    console.error(`移せませんでした：${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
