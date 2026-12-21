/** Upbeater Hub の入口（GitHub Actions の代替） */
import { RepoCoordinator } from "./coordinator";
import type { Env } from "./env";
import { errorResponse, HttpError, json } from "./http";
import { parseRevoked, parseSigningKeys, publicKeys } from "./manifest";
import { handleAdmin } from "./routes/admin";
import { handleHubIn } from "./hubin";
import { handleBlob } from "./routes/blobs";
import { handleClaim, handleComplete, handleHeartbeat, handleLogs, handleRegisterRunner, handleStep } from "./routes/runner";
import { handleReleaseMerge } from "./routes/release-merge";
import { handleSecretForm } from "./routes/secret-form";
import { handleGitHubWebhook } from "./routes/webhook";
import { handleDevices } from "./distribute";
import { handleConsoleRedeem } from "./console";
import { handleConsoleIcon } from "./icons";
import { handleMcp } from "./mcp";
import { authorizationServerMetadata, cors, handleAuthorize, handleConsent, handleGitHubCallback, handleRegisterClient, handleRevoke, handleToken, protectedResourceMetadata } from "./oauth";
import { runCron } from "./scheduled";
import { handleCommonsAuthorize, handleCommonsStart, handleCommonsWait, handleGoogleCallback } from "./commons";
import { isMounted, mountResponse, publicBase } from "./mount";

export { RepoCoordinator };

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;
  const origin = url.origin;
  // 新アドレス（https://mcp.loverhetoric.com/upbeater。中継が頭を外して渡す）：MCP と OAuth の道だけ。ほかの道（Runner・Webhook など）は旧アドレスのまま
  if (isMounted(req.url)) return routeMounted(req, env, p, m, publicBase(req.url));
  // LOVE connect HUB の受け口（Service binding の内部の住所と、Mac の Hub の Tunnel の公開のホスト名。守りは署名と許可リスト。hubin.ts）
  if (p === "/hub") return handleHubIn(req, env);
  if (p === "/webhook/github" && m === "POST") return handleGitHubWebhook(req, env);
  // MCP（claude.ai のコネクタ）と OAuth
  if (p === "/mcp") return handleMcp(req, env, origin);
  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") return protectedResourceMetadata(origin);
  if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") return authorizationServerMetadata(origin);
  if (p.startsWith("/oauth/") && m === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (p === "/oauth/register" && m === "POST") return handleRegisterClient(req, env);
  if (p === "/oauth/authorize" && m === "GET") return handleAuthorize(req, env, origin);
  if (p === "/oauth/github/callback" && m === "GET") return handleGitHubCallback(req, env, origin);
  if (p === "/oauth/consent" && m === "POST") return handleConsent(req, env, origin);
  if (p === "/oauth/token" && m === "POST") return handleToken(req, env);
  if (p === "/oauth/revoke" && m === "POST") return handleRevoke(req, env);
  if (p === "/v1/runners/register" && m === "POST") return handleRegisterRunner(req, env);
  if (p === "/v1/runners/claim" && m === "POST") return handleClaim(req, env);
  const j = /^\/v1\/runners\/jobs\/([0-9a-f-]{36})\/(heartbeat|logs|steps|complete)$/.exec(p);
  if (j && m === "POST") {
    const id = j[1]!;
    if (j[2] === "heartbeat") return handleHeartbeat(req, env, id);
    if (j[2] === "logs") return handleLogs(req, env, id);
    if (j[2] === "steps") return handleStep(req, env, id);
    return handleComplete(req, env, id);
  }
  const b = /^\/v1\/runners\/jobs\/([0-9a-f-]{36})\/(artifacts|cache)\/([^/]+)$/.exec(p);
  if (b) return handleBlob(req, env, b[1]!, b[2] as "artifacts" | "cache", b[3]!);
  if (p === "/v1/release-merge") return handleReleaseMerge(req, env);
  if (p.startsWith("/v1/admin/")) return handleAdmin(req, env, p);
  // 管理アプリの接続コードの引き換え（認証なし。コード自体が資格）
  if (p === "/v1/console/redeem" && m === "POST") return handleConsoleRedeem(req, env);
  // 管理アプリの一覧に出す各アプリのアイコン（接続用トークンで認証）
  if (p === "/v1/console/icon" && m === "GET") return handleConsoleIcon(req, env);
  if (p.startsWith("/v1/devices/") || p.startsWith("/v1/artifacts/")) {
    const r = await handleDevices(req, env, p, origin);
    if (r) return r;
  }
  const sf = /^\/secret-form\/([^/]+)$/.exec(p);
  if (sf) return handleSecretForm(req, env, sf[1]!);
  if (p === "/v1/keys" && m === "GET") {
    const keys = parseSigningKeys(env.MANIFEST_SIGNING_KEYS);
    const revoked = parseRevoked(env.MANIFEST_REVOKED_GENERATIONS);
    return json({ active: keys.active, keys: publicKeys(keys, revoked) });
  }
  if (p === "/health") return json({ ok: true });
  throw new HttpError(404, "not_found");
}

/** 新アドレスの道（LOVE connect COMMONS.）。認可は Google ログイン → 本人照合 → Face ID（commons.ts）。GitHub のログイン・事前の許可は使わない */
async function routeMounted(req: Request, env: Env, p: string, m: string, base: string): Promise<Response> {
  if (p === "/mcp") return handleMcp(req, env, new URL(req.url).origin);
  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") return protectedResourceMetadata(base);
  if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") return authorizationServerMetadata(base);
  if (p.startsWith("/oauth/") && m === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (p === "/oauth/register" && m === "POST") return handleRegisterClient(req, env);
  if (p === "/oauth/authorize" && m === "GET") return handleCommonsAuthorize(req, env, base);
  if (p === "/oauth/commons/start" && m === "POST") return handleCommonsStart(req, env, base);
  if (p === "/oauth/google/callback" && m === "GET") return handleGoogleCallback(req, env, base);
  if (p === "/oauth/wait" && m === "GET") return handleCommonsWait(req, env, base);
  if (p === "/oauth/token" && m === "POST") return handleToken(req, env);
  if (p === "/oauth/revoke" && m === "POST") return handleRevoke(req, env);
  throw new HttpError(404, "not_found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const res = await route(req, env);
      // 新アドレスの答えは、転送先・画面のリンクと送信先に /upbeater を付け直す（mount.ts）
      return isMounted(req.url) ? await mountResponse(res) : res;
    } catch (e) {
      const res = errorResponse(e);
      return isMounted(req.url) ? await mountResponse(res) : res;
    }
  },
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<Env>;
