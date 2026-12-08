/**
 * cloudflare:test の代わり（Node.js の上で、今の試験をそのまま動かす。vitest.node.config.ts で差し替える）
 * - env：D1 は node:sqlite（メモリー）、R2 は一時フォルダ、Durable Object は同じプロセスの中の実体
 * - 模擬 GitHub と WORLD ruler. の中継は、Workers の試験と同じ物を同じプロセスで呼ぶ
 * - reset()：各試験の後に、データ・ファイル・実体を作り直す（Workers の試験の分離と同じ）
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";
import worker, { RepoCoordinator } from "../../src/index";
import { applyMigrationFiles, LocalD1Database } from "../../src/platform/node/d1";
import { LocalDurableNamespace, type LocalDurableStub } from "../../src/platform/node/durable";
import { LocalR2Bucket } from "../../src/platform/node/r2";
import { wranglerVars } from "../../src/platform/node/wrangler-vars";
import githubMock from "../github-mock.js";

const HUB = join(import.meta.dirname, "..", "..");
const migrations = readdirSync(join(HUB, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(join(HUB, "migrations", name), "utf8") }));
const vars = wranglerVars(readFileSync(join(HUB, "wrangler.jsonc"), "utf8"));
const bindings = (inject as (k: string) => unknown)("bindings") as Record<string, string>;

const fetcher = (impl: { fetch(req: Request): Promise<Response> | Response }) => ({
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(impl.fetch(input instanceof Request && !init ? input : new Request(input as RequestInfo, init))),
});

/** WORLD ruler. の中継の代わり（vitest.config.ts の world-rulers-relay と同じ動き） */
const relay = {
  async fetch(req: Request): Promise<Response> {
    const e = (await req.json().catch(() => ({}))) as { f?: string };
    const b = e.f === "api.worldrulers.approval.request" ? { id: "via-binding" } : { state: "pending" };
    return Response.json({ ok: true, id: "x", b, host: new URL(req.url).host });
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const env: any = {};
let blobDir = "";
let ns: LocalDurableNamespace<unknown>;

function fresh(): void {
  env.DB?.close?.();
  if (blobDir) rmSync(blobDir, { recursive: true, force: true });
  ns?.stop();
  blobDir = mkdtempSync(join(tmpdir(), "upbeater-blobs-"));
  const db = new LocalD1Database(":memory:");
  ns = new LocalDurableNamespace(db, "RepoCoordinator", RepoCoordinator as never, () => env, false);
  for (const k of Object.keys(env)) delete env[k];
  Object.assign(env, vars, bindings, {
    TEST_MIGRATIONS: migrations,
    DB: db,
    BLOBS: new LocalR2Bucket(blobDir),
    REPO_COORDINATOR: ns,
    GITHUB_API: fetcher(githubMock),
    GCP_API: fetcher(githubMock),
    WORLDRULERS_RELAY: fetcher(relay),
  });
}
fresh();

export async function applyD1Migrations(db: LocalD1Database, list: { name: string; sql: string }[]): Promise<void> {
  applyMigrationFiles(db, list);
}

export async function reset(): Promise<void> {
  fresh();
}

interface Ctx {
  waitUntil(p: Promise<unknown>): void;
  passThroughOnException(): void;
  promises: Promise<unknown>[];
}

export function createExecutionContext(): Ctx {
  const promises: Promise<unknown>[] = [];
  return { promises, waitUntil: (p) => void promises.push(p), passThroughOnException: () => undefined };
}

export async function waitOnExecutionContext(ctx: Ctx): Promise<void> {
  await Promise.all(ctx.promises);
}

export function createScheduledController(opts: { scheduledTime?: number | Date; cron?: string } = {}) {
  const t = opts.scheduledTime instanceof Date ? opts.scheduledTime.getTime() : (opts.scheduledTime ?? Date.now());
  return { scheduledTime: t, cron: opts.cron ?? "", noRetry: () => undefined };
}

export const SELF = {
  fetch: (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    worker.fetch(input instanceof Request && !init ? input : new Request(input as RequestInfo, init), env),
};

export async function runInDurableObject<R>(stub: LocalDurableStub, fn: (obj: unknown, state: unknown) => R | Promise<R>): Promise<R> {
  const { obj, state } = ns.peek(stub.name);
  return fn(obj, state);
}

export async function runDurableObjectAlarm(stub: LocalDurableStub): Promise<boolean> {
  return ns.runAlarm(stub.name);
}
