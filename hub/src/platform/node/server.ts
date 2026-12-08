/**
 * Mac のローカルの Hub の入口（docs/DESIGN.md「Hub を Mac のローカルで動かす」）
 * - データは <置き場所>/upbeater.sqlite（D1 と同じ表）と <置き場所>/blobs（R2 と同じキーの並び）
 * - 受けるのは 127.0.0.1 だけ。外からは Cloudflare Tunnel（cloudflared）が受け渡す
 * - 5 分ごとの定期処理（Workers の Cron と同じ runCron）を、前の回が終わってから次の 5 分の区切りで動かす
 * - 秘密情報は環境変数か、macOS のキーチェーン（サービス名 upbeater-hub）から読む。値はログに出さない
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import worker, { RepoCoordinator } from "../../index";
import { runCron } from "../../scheduled";
import { apnsSendHttp2 } from "./apns-http2";
import { applyMigrationFiles, LocalD1Database } from "./d1";
import { LocalDurableNamespace } from "./durable";
import { LocalR2Bucket } from "./r2";
import { wranglerVars } from "./wrangler-vars";

/** Worker の秘密情報と同じ名前（wrangler.jsonc の冒頭の一覧。Tunnel のトークンは cloudflared が読むので Hub は読まない） */
export const SECRET_NAMES = [
  "WEBHOOK_SECRET",
  "SECRETS_KEY",
  "ADMIN_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_CLIENT_SECRET",
  "GCP_SERVICE_ACCOUNT_KEY",
  "MANIFEST_SIGNING_KEYS",
  "APNS_KEY_P8",
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "HUB_KEY_LOVERHETORIC",
] as const;

export const KEYCHAIN_SERVICE = "upbeater-hub";
export const CRON_INTERVAL_MS = 5 * 60_000;

export interface ServerOptions {
  dataDir: string;
  /** migrations と wrangler.jsonc のある場所（組み立てた Hub の隣） */
  assetsDir: string;
  port: number;
  host?: string;
  /** 秘密情報を読む（既定は環境変数 → キーチェーン） */
  readSecret?: (name: string) => string | undefined;
  cron?: boolean;
}

/** キーチェーンから読む。無ければ undefined（値は返すだけで、ログに出さない） */
export function readKeychain(name: string): string | undefined {
  try {
    const v = execFileSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    return v.replace(/\n$/, "") || undefined;
  } catch {
    return undefined;
  }
}

const defaultReadSecret = (name: string) => process.env[name] || readKeychain(name);

export function defaultDataDir(): string {
  return join(homedir(), "Library", "Application Support", "Upbeater", "hub");
}

/** 起動時の点検：SQLite が壊れていないか（壊れていれば起動しない。写しへの戻しはフェーズ 2） */
export function checkDatabase(db: LocalD1Database): { ok: boolean; detail: string } {
  const rows = db.sqlite.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
  const detail = rows.map((r) => r.quick_check).join("; ");
  return { ok: detail === "ok", detail };
}

export function openHub(o: ServerOptions) {
  mkdirSync(o.dataDir, { recursive: true });
  const db = new LocalD1Database(join(o.dataDir, "upbeater.sqlite"));
  const check = checkDatabase(db);
  if (!check.ok) {
    db.close();
    throw new Error(`データベースが壊れています（${check.detail}）`);
  }
  const migDir = join(o.assetsDir, "migrations");
  const applied = applyMigrationFiles(
    db,
    readdirSync(migDir)
      .filter((f) => f.endsWith(".sql"))
      .map((name) => ({ name, sql: readFileSync(join(migDir, name), "utf8") })),
  );
  const vars = wranglerVars(readFileSync(join(o.assetsDir, "wrangler.jsonc"), "utf8"));
  const read = o.readSecret ?? defaultReadSecret;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env: any = { ...vars };
  for (const n of SECRET_NAMES) {
    const v = read(n);
    if (v !== undefined) env[n] = v;
  }
  const ns = new LocalDurableNamespace(db, "RepoCoordinator", RepoCoordinator as never, () => env);
  Object.assign(env, { DB: db, BLOBS: new LocalR2Bucket(join(o.dataDir, "blobs")), REPO_COORDINATOR: ns, APNS_SEND: apnsSendHttp2 });
  ns.start();
  return { env, db, ns, applied };
}

/** 外から届いた要求の URL。Tunnel を通った要求は公開のホスト名（https）。手元から直接の要求だけ http */
export function requestUrl(req: IncomingMessage): string {
  const host = req.headers.host ?? "localhost";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}${req.url ?? "/"}`;
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || k.startsWith(":")) continue;
    for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(requestUrl(req), {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    // @ts-expect-error Node.js の fetch は流しながら送る本文に duplex: "half" が要る
    duplex: hasBody ? "half" : undefined,
  });
}

async function writeResponse(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => {
    if (k === "set-cookie") return;
    headers[k] = v;
  });
  const cookies = r.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(r.status, headers);
  if (!r.body) return void res.end();
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
  res.end();
}

export function startServer(o: ServerOptions) {
  const hub = openHub(o);
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.url === "/healthz") {
          const ok = hub.db.sqlite.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
          return void (await writeResponse(res, Response.json({ ok: ok?.ok === 1 }, { status: ok?.ok === 1 ? 200 : 503 })));
        }
        await writeResponse(res, await worker.fetch(await toRequest(req), hub.env));
      } catch (e) {
        console.error("要求の処理に失敗しました", e instanceof Error ? e.name : typeof e);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    })();
  });
  server.listen(o.port, o.host ?? "127.0.0.1");

  let cronTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const nextCron = () => {
    if (stopped || o.cron === false) return;
    const now = Date.now();
    cronTimer = setTimeout(async () => {
      await runCron(hub.env).catch((e) => console.error("定期処理に失敗しました", e instanceof Error ? e.name : typeof e));
      nextCron();
    }, CRON_INTERVAL_MS - (now % CRON_INTERVAL_MS));
  };
  nextCron();

  const stop = async () => {
    stopped = true;
    if (cronTimer) clearTimeout(cronTimer);
    hub.ns.stop();
    await new Promise<void>((r) => server.close(() => r()));
    hub.db.close();
  };
  return { server, hub, stop };
}

/** 直接起動された時（launchd から node hub-node.mjs で起動する） */
function main(): void {
  const assetsDir = process.env.UPBEATER_HUB_ASSETS ?? join(import.meta.dirname, "..");
  if (!existsSync(join(assetsDir, "migrations"))) throw new Error(`migrations が見つかりません：${assetsDir}`);
  const s = startServer({ dataDir: process.env.UPBEATER_HUB_DATA ?? defaultDataDir(), assetsDir, port: Number(process.env.UPBEATER_HUB_PORT ?? 8790) });
  s.server.once("listening", () =>
    console.log(`Upbeater の Hub を起動しました（127.0.0.1:${(s.server.address() as { port: number } | null)?.port ?? "?"}・migrations ${s.hub.applied.length} 件を当てました）`),
  );
  const bye = () => void s.stop().then(() => process.exit(0));
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}

if (process.env.UPBEATER_HUB_MAIN === "1") main();
