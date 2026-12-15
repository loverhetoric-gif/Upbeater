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
import { pipeline } from "node:stream/promises";
import worker, { RepoCoordinator } from "../../index";
import { createAppJwt } from "../../github-app";
import { queueHubNotice } from "../../hubout";
import { runCron } from "../../scheduled";
import { apnsSendHttp2 } from "./apns-http2";
import { applyMigrationFiles, LocalD1Database } from "./d1";
import { LocalDurableNamespace } from "./durable";
import { backupIfDue, DISK_FLOOR_BYTES, freeBytes, pruneHistory, redeliverMissed, restoreIfCorrupt } from "./maintenance";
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
  /** 起動時に、届かなかった Webhook の再配達を頼む（切り替えの後だけ） */
  redeliver?: boolean;
}

/**
 * `security find-generic-password -w` の出力を元の値に戻す。
 * 値に改行などの表示できない文字があると、security は値を 16 進の文字列で出す（PEM の秘密鍵・JSON の鍵・APNs の .p8 が当たる）。
 * 16 進を戻した物が UTF-8 として読め、改行を含み、改行・タブ以外の制御文字が無い時だけ戻す。
 * 16 進そのものが値の秘密情報（例：乱数の鍵）は、戻すと制御文字か壊れた UTF-8 になるため、そのまま返す
 */
export function decodeKeychainOutput(out: string): string {
  const v = out.replace(/\n$/, "");
  if (!/^(?:[0-9a-f]{2})+$/i.test(v)) return v;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Buffer.from(v, "hex"));
  } catch {
    return v;
  }
  // eslint-disable-next-line no-control-regex
  if (!text.includes("\n") || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return v;
  return text.replace(/\n$/, "");
}

/** キーチェーンから読む。無ければ undefined（値は返すだけで、ログに出さない） */
export function readKeychain(name: string): string | undefined {
  try {
    const v = execFileSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    return decodeKeychainOutput(v) || undefined;
  } catch {
    return undefined;
  }
}

const defaultReadSecret = (name: string) => process.env[name] || readKeychain(name);

export function defaultDataDir(): string {
  return join(homedir(), "Library", "Application Support", "Upbeater", "hub");
}

/** 起動時の点検：SQLite が壊れていないか（openHub は先に写しへ戻すので、ここで壊れていれば起動しない） */
export function checkDatabase(db: LocalD1Database): { ok: boolean; detail: string } {
  const rows = db.sqlite.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
  const detail = rows.map((r) => r.quick_check).join("; ");
  return { ok: detail === "ok", detail };
}

export function openHub(o: ServerOptions) {
  mkdirSync(o.dataDir, { recursive: true });
  // 壊れていれば、壊れたファイルを脇に除けて最新の写しに戻す（戻せなければ投げて起動しない）
  const restored = restoreIfCorrupt(join(o.dataDir, "upbeater.sqlite"), backupDir(o.dataDir));
  if (restored) console.error(`データベースが壊れていたため、写しに戻しました（${restored}）`);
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
  const blobs = new LocalR2Bucket(join(o.dataDir, "blobs"));
  Object.assign(env, { DB: db, BLOBS: blobs, REPO_COORDINATOR: ns, APNS_SEND: apnsSendHttp2 });
  ns.start();
  return { env, db, ns, blobs, applied, restored };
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
  if (!r.body || res.req.method === "HEAD") {
    await r.body?.cancel().catch(() => undefined);
    return void res.end();
  }
  // 受け手の速さに合わせて流す（大きな配布物・成果物をメモリーに溜めない）。受け手が切れたら読むのをやめる
  await pipeline(Readable.fromWeb(r.body as unknown as import("node:stream/web").ReadableStream), res).catch(() => undefined);
}

/** node:http の要求を標準の Request にして fetch の形の処理へ渡し、答えを流しながら返す */
export function nodeHandler(handle: (req: Request) => Promise<Response>, healthy: () => boolean) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        if (req.url === "/healthz") {
          const ok = healthy();
          return void (await writeResponse(res, Response.json({ ok }, { status: ok ? 200 : 503 })));
        }
        await writeResponse(res, await handle(await toRequest(req)));
      } catch (e) {
        console.error("要求の処理に失敗しました", e instanceof Error ? e.name : typeof e);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    })();
  };
}

export const backupDir = (dataDir: string) => join(dataDir, "backups");

/** 新しいジョブの受け取り（Runner の「仕事はあるか」）。ディスクの空きが下限を割っている間は渡さない */
const isClaim = (url: string | undefined) => /\/v1\/runners\/claim(\?|$)/.test(url ?? "");

/** 1 日の区切りごと・5 分ごとの手入れ（写し・空きの確かめ・履歴の片付け）。空きが下限を割っていれば true */
export async function maintain(hub: ReturnType<typeof openHub>, dataDir: string, now = Date.now(), free = freeBytes): Promise<boolean> {
  try {
    backupIfDue(hub.db, backupDir(dataDir), now);
  } catch (e) {
    console.error("写しを取れませんでした", e instanceof Error ? e.message : typeof e);
  }
  const low = free(dataDir) < DISK_FLOOR_BYTES;
  if (low) {
    console.error("ディスクの空きが下限（10 GB）を割っています。新しいジョブを受けません");
    await queueHubNotice(
      hub.env,
      { id: `upb-disk-${new Date(now).toISOString().slice(0, 10)}`, summary: "Upbeater：Mac のディスクの空きが 10 GB を割りました", detail: "新しいジョブを受け取らずに止めています（今のジョブは続けます）。空きを作ると、次の 5 分の区切りで受け取りを再開します" },
      now,
    ).catch(() => false);
  }
  await pruneHistory(hub.db, hub.blobs, now).catch((e) => console.error("履歴を片付けられませんでした", e instanceof Error ? e.message : typeof e));
  return low;
}

/** GitHub App として GitHub API を呼ぶ（起動時の再配達だけに使う） */
function appApi(env: { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string }) {
  return async (path: string, method = "GET"): Promise<unknown> => {
    const jwt = await createAppJwt(env.GITHUB_APP_ID ?? "", env.GITHUB_APP_PRIVATE_KEY ?? "", Date.now());
    const r = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": "upbeater-hub", "x-github-api-version": "2022-11-28" },
    });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    if (r.status === 204) return null;
    return parseGitHubJson(await r.text());
  };
}

/**
 * GitHub の JSON を読む。2^53 を超える整数（Webhook の配達の ID など）は、数にすると丸まって別の ID になるため、元の文字列のまま返す
 */
export function parseGitHubJson(text: string): unknown {
  try {
    // 第 3 引数（元の文字列）は Node 21 以降の JSON.parse にある
    return JSON.parse(text, ((_k: string, v: unknown, ctx?: { source?: string }) =>
      typeof v === "number" && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? ctx.source : v) as (k: string, v: unknown) => unknown);
  } catch {
    return null;
  }
}

export function startServer(o: ServerOptions) {
  const hub = openHub(o);
  let diskLow = false;
  const healthy = () => {
    try {
      return (hub.db.sqlite.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined)?.ok === 1;
    } catch {
      return false;
    }
  };
  const handler = nodeHandler((req) => worker.fetch(req, hub.env), healthy);
  const server = createServer((req, res) => {
    if (diskLow && req.method === "POST" && isClaim(req.url)) return void res.writeHead(204).end();
    handler(req, res);
  });
  server.listen(o.port, o.host ?? "127.0.0.1");

  let cronTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const nextCron = () => {
    if (stopped || o.cron === false) return;
    const now = Date.now();
    cronTimer = setTimeout(async () => {
      diskLow = await maintain(hub, o.dataDir);
      await runCron(hub.env).catch((e) => console.error("定期処理に失敗しました", e instanceof Error ? e.name : typeof e));
      nextCron();
    }, CRON_INTERVAL_MS - (now % CRON_INTERVAL_MS));
  };
  nextCron();
  void maintain(hub, o.dataDir).then((low) => (diskLow = low));
  if (hub.restored)
    void queueHubNotice(hub.env, {
      id: `upb-restore-${Date.now()}`,
      summary: "Upbeater：Mac の Hub のデータベースが壊れていたため、写しに戻しました",
      detail: `最新の写し（${hub.restored.split("/").pop()}）に戻して起動しました。写しの後の変更は失われています`,
    }).catch(() => false);
  // 止まっていた間に届かなかった Webhook を、起動時に 1 回だけ再配達してもらう（切り替えの後だけ。UPBEATER_HUB_REDELIVER=1）
  if (o.redeliver && hub.env.GITHUB_APP_PRIVATE_KEY)
    void redeliverMissed(hub.db, appApi(hub.env))
      .then((n) => n && console.log(`届かなかった Webhook の再配達を ${n} 件頼みました`))
      .catch((e) => console.error("再配達を頼めませんでした", e instanceof Error ? e.message : typeof e));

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
  const s = startServer({ dataDir: process.env.UPBEATER_HUB_DATA ?? defaultDataDir(), assetsDir, port: Number(process.env.UPBEATER_HUB_PORT ?? 8790), redeliver: process.env.UPBEATER_HUB_REDELIVER === "1" });
  s.server.once("listening", () =>
    console.log(`Upbeater の Hub を起動しました（127.0.0.1:${(s.server.address() as { port: number } | null)?.port ?? "?"}・migrations ${s.hub.applied.length} 件を当てました）`),
  );
  const bye = () => void s.stop().then(() => process.exit(0));
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}

if (process.env.UPBEATER_HUB_MAIN === "1") main();
