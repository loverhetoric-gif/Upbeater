/**
 * Mac のローカルの Hub の部品（D1・R2・Durable Object と同じ形の部品と、起動の入口）の試験。
 * Node.js の上だけで動かす（vitest.node.config.ts）
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import { applyMigrationFiles, expandNumbered, LocalD1Database } from "../../src/platform/node/d1";
import { DurableObject, LocalDurableNamespace, type LocalDurableState } from "../../src/platform/node/durable";
import { LocalR2Bucket } from "../../src/platform/node/r2";
import { decodeKeychainOutput, openHub, startServer } from "../../src/platform/node/server";
import { stripJsonc } from "../../src/platform/node/wrangler-vars";

const HUB = join(import.meta.dirname, "..", "..");
/** 決めた時間だけ待つと、Mac が混んだ時に間に合わず公開が止まる（2026-12-25）。そうなるまで待ち、なれば直ちに進む */
const WAIT = { timeout: 30_000, interval: 5 };
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "upbeater-node-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("D1 と同じ形の部品", () => {
  const db = () => {
    const d = new LocalD1Database(":memory:");
    d.sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b INTEGER)");
    return d;
  };

  it("番号付きの値（?1 を何度も使う）を、文字列の中の ? を壊さずに渡す", async () => {
    expect(expandNumbered("SELECT '?1', ?2, ?1 -- ?3\n")).toEqual({ sql: "SELECT '?1', ?, ? -- ?3\n", order: [2, 1] });
    const d = db();
    await d.prepare("INSERT INTO t (a, b) VALUES (?1, ?2)").bind("x", 1).run();
    const r = await d.prepare("UPDATE t SET b = ?1 WHERE a = ?2 AND (b <= ?1 OR ?3 IS NULL)").bind(5, "x", null).run();
    expect(r.meta.changes).toBe(1);
    expect(await d.prepare("SELECT b FROM t WHERE a = ?").bind("x").first("b")).toBe(5);
  });

  it("batch は 1 つのトランザクション：途中で失敗したら全部戻す", async () => {
    const d = db();
    await expect(
      d.batch([d.prepare("INSERT INTO t (id, a) VALUES (1, 'a')"), d.prepare("INSERT INTO t (id, a) VALUES (1, 'dup')")]),
    ).rejects.toThrow();
    expect(await d.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(0);
    const ok = await d.batch([d.prepare("INSERT INTO t (a) VALUES ('a')"), d.prepare("SELECT a FROM t")]);
    expect(ok[0]!.meta.changes).toBe(1);
    expect(ok[1]!.results).toEqual([{ a: "a" }]);
  });

  it("D1 と同じく undefined は断り、真偽値は 1・0 にし、RETURNING は行を返す", async () => {
    const d = db();
    await expect(d.prepare("INSERT INTO t (a) VALUES (?)").bind(undefined).run()).rejects.toThrow(/D1_TYPE_ERROR/);
    const row = await d.prepare("INSERT INTO t (a, b) VALUES (?, ?) RETURNING id, b").bind("y", true).first<{ id: number; b: number }>();
    expect(row).toEqual({ id: 1, b: 1 });
    const upd = await d.prepare("UPDATE t SET b = 2 RETURNING b").run();
    expect(upd.results).toEqual([{ b: 2 }]);
    expect(upd.meta.changes).toBe(1);
    expect(await d.prepare("SELECT * FROM t WHERE id = 99").first()).toBeNull();
  });

  it("migrations は当てていない物だけを順に当て、失敗した物は当てずに止める", () => {
    const d = new LocalD1Database(":memory:");
    expect(applyMigrationFiles(d, [{ name: "0002_b.sql", sql: "CREATE TABLE b (x)" }, { name: "0001_a.sql", sql: "CREATE TABLE a (x)" }])).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect(applyMigrationFiles(d, [{ name: "0001_a.sql", sql: "CREATE TABLE a (x)" }])).toEqual([]);
    expect(() => applyMigrationFiles(d, [{ name: "0003_bad.sql", sql: "CREATE TABLE c (x); CREATE TABLE a (x)" }])).toThrow(/0003_bad/);
    // 失敗した migration は途中まで当たらない（c も無い）
    expect(d.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'c'").get()).toBeUndefined();
  });

  it("wrangler.jsonc のコメントを、文字列の中の // を壊さずに外す", () => {
    expect(JSON.parse(stripJsonc('{ // c\n "u": "https://x/y", /* z */ "a": [1,], }'))).toEqual({ u: "https://x/y", a: [1] });
  });
});

describe("R2 と同じ形の部品（ファイル）", () => {
  it("SHA-256 が合わなければ保存せず、合えば付けた情報ごと読める", async () => {
    const b = new LocalR2Bucket(tmp());
    await expect(b.put("a/x", "hello", { sha256: "0".repeat(64) })).rejects.toThrow(/SHA-256/);
    expect(await b.head("a/x")).toBeNull();
    const sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    await b.put("a/x", new Response("hello").body, { sha256: sha, customMetadata: { sha256: sha } });
    const o = await b.get("a/x");
    expect(o?.size).toBe(5);
    expect(o?.customMetadata.sha256).toBe(sha);
    expect(await o?.text()).toBe("hello");
  });

  it("範囲の読み出し・一覧の続き（cursor）・削除", async () => {
    const b = new LocalR2Bucket(tmp());
    await b.put("f", "0123456789");
    expect(await (await b.get("f", { range: { offset: 2, length: 3 } }))?.text()).toBe("234");
    expect(await (await b.get("f", { range: { suffix: 2 } }))?.text()).toBe("89");
    for (let i = 1; i <= 5; i++) await b.put(`logs/j/1/${String(i).padStart(8, "0")}`, `l${i}`);
    await b.put("logs/j/2/00000001", "other");
    const p1 = await b.list({ prefix: "logs/j/1/", limit: 2 });
    expect(p1.objects.map((o) => o.key)).toEqual(["logs/j/1/00000001", "logs/j/1/00000002"]);
    expect(p1.truncated).toBe(true);
    const p3 = await b.list({ prefix: "logs/j/1/", limit: 2, cursor: (await b.list({ prefix: "logs/j/1/", limit: 2, cursor: p1.cursor })).cursor });
    expect(p3.objects.map((o) => o.key)).toEqual(["logs/j/1/00000005"]);
    expect(p3.truncated).toBe(false);
    await b.delete("f");
    expect(await b.get("f")).toBeNull();
  });

  it("置き場所の外を指すキーは断り、書きかけの一時ファイルは一覧に出さない", async () => {
    const root = tmp();
    const b = new LocalR2Bucket(root);
    await expect(b.put("../x", "a")).rejects.toThrow();
    await expect(b.get("a/../../x")).rejects.toThrow();
    await b.put("d/ok", "a");
    writeFileSync(join(root, "d", "half.123.tmp"), "half");
    expect((await b.list({ prefix: "d/" })).objects.map((o) => o.key)).toEqual(["d/ok"]);
  });
});

describe("Durable Object と同じ形の部品", () => {
  class Counter extends DurableObject<{ hits: string[] }> {
    constructor(ctx: LocalDurableState, env: { hits: string[] }) {
      super(ctx, env);
    }
    async fetch(): Promise<Response> {
      const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
      await this.ctx.storage.put("n", n);
      await this.ctx.storage.setAlarm(Date.now() - 1);
      return Response.json({ n });
    }
    async alarm(): Promise<void> {
      this.env.hits.push(this.ctx.id.toString());
    }
  }

  it("永続領域とアラームはプロセスが落ちても残り、起動し直した時に過ぎたアラームを鳴らす", async () => {
    const file = join(tmp(), "do.sqlite");
    const env = { hits: [] as string[] };
    const db1 = new LocalD1Database(file);
    const ns1 = new LocalDurableNamespace(db1, "Counter", Counter as never, () => env, false);
    const stub = ns1.get(ns1.idFromName("repo-1"));
    expect(await (await stub.fetch("https://do/x", { method: "POST" })).json()).toEqual({ n: 1 });
    expect(await (await stub.fetch("https://do/x", { method: "POST" })).json()).toEqual({ n: 2 });
    ns1.stop();
    db1.close(); // プロセスが落ちた

    const db2 = new LocalD1Database(file);
    const ns2 = new LocalDurableNamespace(db2, "Counter", Counter as never, () => env);
    ns2.start();
    await vi.waitFor(() => expect(env.hits).toEqual(["repo-1"]), WAIT);
    expect(await (await ns2.get(ns2.idFromName("repo-1")).fetch("https://do/x", { method: "POST" })).json()).toEqual({ n: 3 });
    ns2.stop();
    db2.close();
  });

  it("失敗したアラームは間隔を広げてやり直し、成功したら止める（Workers と同じ）", async () => {
    let calls = 0;
    class Flaky extends DurableObject<unknown> {
      async fetch(): Promise<Response> {
        await this.ctx.storage.setAlarm(Date.now());
        return new Response("ok");
      }
      async alarm(): Promise<void> {
        calls++;
        if (calls < 3) throw new Error("一時的な失敗");
      }
    }
    const db = new LocalD1Database(":memory:");
    const ns = new LocalDurableNamespace(db, "Flaky", Flaky as never, () => ({}), true, 5);
    await ns.get(ns.idFromName("r")).fetch("https://do/x", { method: "POST" });
    await vi.waitFor(async () => {
      expect(calls).toBe(3);
      expect(await ns.peek("r").state.storage.getAlarm()).toBeNull();
    }, WAIT);
    ns.stop();
    db.close();
  });
});

describe("Mac のローカルの Hub の起動", () => {
  const bindings = (inject as (k: string) => unknown)("bindings") as Record<string, string>;
  const readSecret = (n: string) => bindings[n];

  it("起動して /healthz と Hub の道に答え、起動し直してもデータが残り、migrations は二度当てない", async () => {
    const dataDir = tmp();
    const s = startServer({ dataDir, assetsDir: HUB, port: 0, readSecret, cron: false });
    expect(s.hub.applied.length).toBe(readdirSync(join(HUB, "migrations")).filter((f) => f.endsWith(".sql")).length);
    await new Promise((r) => s.server.once("listening", r));
    const port = (s.server.address() as { port: number }).port;
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ ok: true });
    // 署名の無い Webhook は断る（秘密情報はキーチェーン・環境変数から読めている）
    expect((await fetch(`http://127.0.0.1:${port}/webhook/github`, { method: "POST", body: "{}", headers: { "x-github-event": "push" } })).status).toBe(401);
    await s.hub.db.prepare("INSERT INTO owners (id, owner_id, github_user_id, github_login, created_at, updated_at) VALUES ('o1', 'o1', 1, 'a', 1, 1)").run();
    await s.stop();

    const again = openHub({ dataDir, assetsDir: HUB, port: 0, readSecret });
    expect(again.applied).toEqual([]);
    expect(await again.db.prepare("SELECT id FROM owners WHERE id = 'o1'").first("id")).toBe("o1");
    again.ns.stop();
    again.db.close();
    expect(existsSync(join(dataDir, "upbeater.sqlite"))).toBe(true);
  });

  it("壊れたデータベースでは起動しない（中途半端な状態で動かない）", () => {
    const dataDir = tmp();
    writeFileSync(join(dataDir, "upbeater.sqlite"), "これは SQLite のファイルではありません".repeat(200));
    expect(() => openHub({ dataDir, assetsDir: HUB, port: 0, readSecret })).toThrow();
  });
});

describe("キーチェーンの出力を元の値に戻す", () => {
  const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
  it("1 行の値は末尾の改行を落とすだけ", () => {
    expect(decodeKeychainOutput("abc-token\n")).toBe("abc-token");
  });
  it("改行を含む値（PEM・JSON）は security が 16 進で出すので戻す", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\nBBBB\n-----END RSA PRIVATE KEY-----\n";
    expect(decodeKeychainOutput(`${hex(pem)}\n`)).toBe(pem.replace(/\n$/, ""));
    const json = '{\n  "type": "service_account",\n  "private_key": "x"\n}';
    expect(decodeKeychainOutput(hex(json))).toBe(json);
  });
  it("16 進そのものが値の秘密情報は戻さない", () => {
    const key = "9f3a0c1d7e2b4a6f8c0d1e2f3a4b5c6d7e8f90112233445566778899aabbccdd";
    expect(decodeKeychainOutput(`${key}\n`)).toBe(key);
    // 戻すと改行を含むが、ほかの制御文字も混じる乱数
    expect(decodeKeychainOutput("0a01ff")).toBe("0a01ff");
    expect(decodeKeychainOutput("0a0102")).toBe("0a0102");
  });
  it("大文字の 16 進も戻し、奇数桁の文字列は 16 進と見なさない", () => {
    expect(decodeKeychainOutput(hex("a\nb").toUpperCase())).toBe("a\nb");
    expect(decodeKeychainOutput("abc")).toBe("abc");
  });
});
