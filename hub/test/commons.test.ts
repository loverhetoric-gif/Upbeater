/** LOVE connect COMMONS.：新アドレス（https://mcp.loverhetoric.com/upbeater）と、Rhetoric アカウントの認可（Google → 本人照合 → Face ID） */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { CALLS, commonsHub, commonsReady, handleCommonsAuthorize, handleCommonsStart, handleCommonsWait, handleGoogleCallback, hubCall, ownerHash, resolveOwnerId, type CommonsHub } from "../src/commons";
import type { Env } from "../src/env";
import { canonicalJson, signEnvelope } from "../src/hubout";
import { isMounted, MOUNT_BASE, mountResponse, publicBase, resourceMetadataUrl } from "../src/mount";
import { b64url } from "../src/crypto";
import { ORIGIN } from "./helpers";
import { connectWithRepo, pkce, REDIRECT, registerClient, rpc, token } from "./mcp-helpers";

const NEW = "https://mcp.loverhetoric.com";
const OLD = "https://upbeater.loverhetoric.com";
const PERSON = "d63f576c-f7ae-41f6-b9b7-1b0dfbf36b69";
const CLIENT_ID = "123-abc.apps.googleusercontent.com";
const HUBKEY = b64url(crypto.getRandomValues(new Uint8Array(32)));
const SUB = "google-sub-owner-1";

/** COMMONS. の入口がそろった環境（Secret は使い捨ての値） */
const ready = (): Env => ({ ...env, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "test-secret", HUB_KEY_LOVERHETORIC: HUBKEY, UPBEATER_OWNER_PERSON: PERSON }) as Env;

// ---- Google の模擬（RS256 の ID トークン・証明書の一覧・認可コードの交換） ----
const kp = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
const pubJwk = { ...((await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey), kid: "k1" };
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
async function idToken(claims: Record<string, unknown>): Promise<string> {
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: SUB, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

/** 認可の始まり（Google へ送るところ）まで進め、Google に渡った state・nonce と、ブラウザの Cookie を返す */
async function begin(e: Env) {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-9", scope: "upbeater", resource: MOUNT_BASE });
  const page = await handleCommonsAuthorize(new Request(`${NEW}/oauth/authorize?${q}`), e, MOUNT_BASE);
  const start = await handleCommonsStart(
    new Request(`${NEW}/oauth/commons/start`, { method: "POST", headers: { origin: NEW, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(Object.fromEntries(q)) }),
    e,
    MOUNT_BASE,
  );
  const loc = start.status === 302 ? new URL(start.headers.get("location")!) : null;
  const cookie = start.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { clientId, verifier, challenge, q, page, start, loc, cookie, state: loc?.searchParams.get("state") ?? "", nonce: loc?.searchParams.get("nonce") ?? "" };
}

interface Calls {
  hub: string[];
}
/** 模擬の fetch：Google と、COMMONS. の 2 つのハブ（account・WORLD ruler.） */
function fake(opts: { claims?: Record<string, unknown>; nonce: string; person?: string; exchangeOk?: boolean; accountDown?: boolean; approval?: string; removed?: boolean }) {
  const calls: Calls = { hub: [] };
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") return opts.exchangeOk === false ? new Response("{}", { status: 400 }) : Response.json({ id_token: await idToken({ nonce: opts.nonce, ...opts.claims }) });
    if (u === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [pubJwk] });
    const e = JSON.parse(String(init!.body)) as Record<string, any>;
    calls.hub.push(e.f);
    // 署名の確かめ：自分が出した封筒の署名が合っていること
    const { sig, ...rest } = e;
    expect(sig).toBe(await signEnvelope(HUBKEY, rest));
    if (u === env.ACCOUNT_HUB_URL) {
      if (opts.accountDown) return new Response("x", { status: 500 });
      const r = { v: 1, l: "record", f: "record.account.person.find", id: "r1", co: "loverhetoric", by: "account", at: Date.now(), c: 1, b: e.b.auth_sha === (await ownerHash(SUB)) && !opts.removed ? { code: "ok", id: opts.person ?? PERSON } : { code: "no_person" } }; // 台帳に無い Google の本物の返事は no_person（HUB. 規格書 第19章・ac_lookup）
      return Response.json({ ok: true, env: { ...r, sig: await signEnvelope(HUBKEY, r) } });
    }
    if (u === "https://world-rulers.loverhetoric.com/hub") {
      if (e.f === "api.worldrulers.approval.request") return Response.json({ ok: true, id: "x", b: { id: opts.approval ?? "ap-1" } });
      return Response.json({ ok: true, id: "x", b: { state: "pending" } });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { f, calls };
}

function hubOf(state: () => "pending" | "approved" | "denied" | "gone", extra: Partial<CommonsHub> = {}): CommonsHub & { requested: string[] } {
  const requested: string[] = [];
  return { requested, match: async () => "owner", request: async (p) => (requested.push(p.summary), "ap-1"), state: async () => state(), ...extra };
}

async function callback(e: Env, b: Awaited<ReturnType<typeof begin>>, f: typeof fetch, hub?: CommonsHub, cookie = b.cookie) {
  return handleGoogleCallback(new Request(`${NEW}/oauth/google/callback?code=gcode&state=${b.state}`, { headers: { cookie } }), e, MOUNT_BASE, { fetcher: f, ...(hub ? { hub } : {}) });
}
const waitUrl = async (res: Response) => /url=([^"]+)"/.exec(await res.text())?.[1]?.replace(/&amp;/g, "&");

describe("新アドレスの見分けと外向きの URL", () => {
  it("mcp.loverhetoric.com だけが /upbeater の頭を持つ。旧アドレスは今までどおり", () => {
    expect(isMounted(`${NEW}/mcp`)).toBe(true);
    expect(isMounted(`${OLD}/mcp`)).toBe(false);
    expect(publicBase(`${NEW}/oauth/authorize`)).toBe(`${NEW}/upbeater`);
    expect(publicBase(`${OLD}/oauth/authorize`)).toBe(OLD);
    expect(resourceMetadataUrl(`${NEW}/mcp`)).toBe(`${NEW}/.well-known/oauth-protected-resource/upbeater`);
    expect(resourceMetadataUrl(`${OLD}/mcp`)).toBe(`${OLD}/.well-known/oauth-protected-resource/mcp`);
  });

  it("新アドレスの答え：転送先・画面のリンクと送信先・自動の移動に /upbeater を付ける。外のアドレスは変えない", async () => {
    const res = await mountResponse(
      new Response('<form action="/oauth/commons/start"></form><a href="/x">a</a><a href="https://account.loverhetoric.com/?x=1">b</a><a href="//evil">c</a><meta http-equiv="refresh" content="2;url=/oauth/wait?s=1">', {
        status: 302,
        headers: { "content-type": "text/html; charset=utf-8", location: "/login?next=x" },
      }),
    );
    expect(res.headers.get("location")).toBe("/upbeater/login?next=x");
    const html = await res.text();
    expect(html).toContain('action="/upbeater/oauth/commons/start"');
    expect(html).toContain('href="/upbeater/x"');
    expect(html).toContain('href="https://account.loverhetoric.com/?x=1"');
    expect(html).toContain('href="//evil"');
    expect(html).toContain("url=/upbeater/oauth/wait?s=1");
    expect((await mountResponse(new Response(null, { status: 302, headers: { location: "https://claude.ai/api/mcp/auth_callback?code=1" } }))).headers.get("location")).toBe("https://claude.ai/api/mcp/auth_callback?code=1");
  });
});

describe("新アドレスの道（MCP・OAuth の案内）", () => {
  it("案内：資源は /upbeater、発行元・各エンドポイントも /upbeater の下。401 は新アドレスの案内を指す", async () => {
    const pr = (await (await SELF.fetch(`${NEW}/.well-known/oauth-protected-resource`)).json()) as any;
    expect(pr).toMatchObject({ resource: MOUNT_BASE, authorization_servers: [MOUNT_BASE] });
    const as = (await (await SELF.fetch(`${NEW}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as).toMatchObject({ issuer: MOUNT_BASE, authorization_endpoint: `${MOUNT_BASE}/oauth/authorize`, token_endpoint: `${MOUNT_BASE}/oauth/token`, registration_endpoint: `${MOUNT_BASE}/oauth/register` });
    const r = await SELF.fetch(`${NEW}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${NEW}/.well-known/oauth-protected-resource/upbeater"`);
  });

  it("旧アドレスの案内・401 の場所は変わらない", async () => {
    const r = await rpc(null, "initialize", {});
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const pr = (await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource`)).json()) as any;
    expect(pr).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
  });

  it("新アドレスでは MCP と OAuth 以外の道（Runner・Webhook・配布・GitHub のログインの戻り）は開かない", async () => {
    for (const [method, path] of [["POST", "/webhook/github"], ["POST", "/v1/runners/claim"], ["POST", "/v1/release-merge"], ["GET", "/oauth/github/callback"], ["POST", "/oauth/consent"], ["GET", "/health"]] as const) {
      expect((await SELF.fetch(`${NEW}${path}`, { method })).status, `${method} ${path}`).toBe(404);
    }
  });

  it("COMMONS. の設定がそろわない間（休眠）は、新アドレスの認可は準備中。事前の許可は使わない（旧アドレスの道）", async () => {
    expect(commonsReady(env)).toBe(false);
    const clientId = await registerClient();
    const { challenge } = await pkce();
    await env.DB.prepare("INSERT INTO oauth_preapprovals (id, owner_id, expires_at, created_at) VALUES ('pre1', 'gh:1001', ?, ?)").bind(Date.now() + 60_000, Date.now()).run();
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: MOUNT_BASE });
    const r = await SELF.fetch(`${NEW}/oauth/authorize?${q}`, { redirect: "manual" });
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("準備中");
    expect((await env.DB.prepare("SELECT used_at FROM oauth_preapprovals WHERE id = 'pre1'").first<{ used_at: number | null }>())!.used_at).toBeNull();
  });

  it("旧アドレスの事前の許可は今までどおり使える（ログインなしで認可コードが出る）", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    await env.DB.prepare("INSERT INTO oauth_preapprovals (id, owner_id, expires_at, created_at) VALUES ('pre2', 'gh:1001', ?, ?)").bind(Date.now() + 60_000, Date.now()).run();
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
    const r = await SELF.fetch(`${ORIGIN}/oauth/authorize?${q}`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).searchParams.get("code")).toMatch(/^upb_ac_/);
  });
});

describe("認可画面（Rhetoric アカウント）", () => {
  it("見出しは Rhetoric アカウント、ボタンは「Googleでログイン」「Googleで新規登録」。新規登録はアカウントセンターへ移り return_to で戻る。スマホ・タブレット・PC の作り", async () => {
    const e = ready();
    const b = await begin(e);
    expect(b.page.status).toBe(200);
    const html = await (await mountResponse(b.page)).text();
    expect(html).toContain("Rhetoric アカウント");
    expect(html).toContain("Googleでログイン");
    expect(html).toContain("Googleで新規登録");
    expect(html).toContain('action="/upbeater/oauth/commons/start"');
    const m = /href="(https:\/\/account\.loverhetoric\.com\/\?return_to=[^"]+)"/.exec(html);
    expect(m).toBeTruthy();
    const back = new URL(new URL(m![1]!.replace(/&amp;/g, "&")).searchParams.get("return_to")!);
    expect(back.href.startsWith(`${NEW}/upbeater/oauth/authorize?`)).toBe(true);
    expect(back.searchParams.get("client_id")).toBe(b.clientId);
    expect(back.searchParams.get("code_challenge")).toBe(b.challenge);
    expect(html).toContain("width=device-width");
    expect(html).toContain("max-width:460px");
    expect(html).toContain("@media (max-width:360px)");
    expect(html).toContain("min-height:48px"); // 押しやすい大きさ
    expect(b.page.headers.get("content-security-policy")).toContain("form-action 'self' https://accounts.google.com");
    expect(html).not.toContain("GitHub");
  });

  it("Google へ送る：PKCE・state・nonce つき。Cookie は __Secure- で Path=/upbeater/oauth（Path=/ は使わない）。戻り先は新アドレス", async () => {
    const b = await begin(ready());
    expect(b.start.status).toBe(302);
    expect(b.loc!.origin + b.loc!.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(b.loc!.searchParams.get("redirect_uri")).toBe(`${MOUNT_BASE}/oauth/google/callback`);
    expect(b.loc!.searchParams.get("code_challenge_method")).toBe("S256");
    const sc = b.start.headers.get("set-cookie")!;
    expect(sc).toMatch(/^__Secure-upb_cx=[A-Za-z0-9_-]{43}; Path=\/upbeater\/oauth;/);
    expect(sc).toContain("HttpOnly");
    expect(sc).toContain("Secure");
    expect(sc).not.toContain("Path=/;");
    // mountResponse を通しても Cookie は変わらない
    expect((await mountResponse(b.start)).headers.get("set-cookie")).toBe(sc);
  });

  it("ほかのサイトからの送信・登録と合わない戻り先は断る", async () => {
    const e = ready();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const body = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" });
    const evil = await handleCommonsStart(new Request(`${NEW}/oauth/commons/start`, { method: "POST", headers: { origin: "https://evil.example" }, body }), e, MOUNT_BASE);
    expect(evil.status).toBe(403);
    body.set("redirect_uri", "https://claude.ai/other");
    const other = await handleCommonsStart(new Request(`${NEW}/oauth/commons/start`, { method: "POST", headers: { origin: NEW }, body }), e, MOUNT_BASE);
    expect(other.status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM commons_logins").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("認可の流れ（Google → 本人照合 → Face ID → 認可コード）", () => {
  it("最後まで通ると、旧アドレスと同じ持ち主のトークンが出て、同じリポジトリが見える（接続済みになる）", async () => {
    const old = await connectWithRepo("acme/widget"); // 旧アドレスの流れ（持ち主 gh:1001 を作る）
    const e = ready();
    const b = await begin(e);
    const { f, calls } = fake({ nonce: b.nonce });
    let st: "pending" | "approved" = "pending";
    const hub = hubOf(() => st);
    const cb = await callback(e, b, f, hub);
    expect(cb.status).toBe(200);
    expect(hub.requested).toEqual(["Claude の Upbeater への接続を許可する"]);
    const w = (await waitUrl(cb))!;
    expect(w).toMatch(/^\/oauth\/wait\?s=[A-Za-z0-9_-]{43}$/);
    // 承認の前：待つだけ（コードは出ない）
    const wait = () => handleCommonsWait(new Request(`${NEW}${w}`), e, MOUNT_BASE, { hub });
    const waiting = await wait();
    expect(waiting.status).toBe(200);
    expect(waiting.headers.get("location")).toBeNull();
    // 承認（Face ID）の後：認可コードを出して claude.ai へ戻す
    st = "approved";
    const done = await wait();
    expect(done.status).toBe(302);
    const back = new URL(done.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-9");
    expect(back.searchParams.get("iss")).toBe(MOUNT_BASE);
    const t = await token({ grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: b.clientId, redirect_uri: REDIRECT, code_verifier: b.verifier });
    expect(t.status).toBe(200);
    const row = await env.DB.prepare("SELECT owner_id FROM oauth_tokens WHERE token_hash = ?").bind(await sha(t.body.access_token)).first<{ owner_id: string }>();
    expect(row!.owner_id).toBe(old.owner);
    // 旧アドレスの接続と同じリポジトリの一覧が、新アドレスの接続から見える
    const list = async (access: string, host: string) => {
      const r = await SELF.fetch(`${host}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${access}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_repos", arguments: {} } }) });
      return ((await r.json()) as any).result.structuredContent;
    };
    const viaNew = await list(t.body.access_token, NEW);
    const viaOld = await list(old.access, ORIGIN);
    expect(JSON.stringify(viaNew.repos)).toBe(JSON.stringify(viaOld.repos));
    expect(JSON.stringify(viaNew.repos)).toContain("acme/widget");
    // COMMONS. の口：本人照合（account）だけを呼び、承認は injected hub
    expect(calls.hub).toEqual([]);
    // 使い終わった途中経過は残らない。もう一度同じ待ちの画面を開いても通らない
    expect((await wait()).status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM commons_waits").first<{ n: number }>())!.n).toBe(0);
  });

  it("COMMONS. の本物の口（封筒・署名・許可表の形式）：本人照合は account、承認の依頼と結果は WORLD ruler.", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    const b = await begin(e);
    const { f, calls } = fake({ nonce: b.nonce });
    const cb = await callback(e, b, f); // hub を渡さない＝本物の口を、模擬の fetch で通す
    expect(cb.status).toBe(200);
    expect(calls.hub).toEqual(["record.account.person.find", "api.worldrulers.approval.request"]);
    const w = (await waitUrl(cb))!;
    const waiting = await handleCommonsWait(new Request(`${NEW}${w}`), e, MOUNT_BASE, { hub: undefined });
    expect(waiting.status).toBe(200); // 模擬の WORLD ruler. は pending を返す
  });

  it("持ち主ではない Google アカウント（登録が無い・別の人）は、承認の依頼の前に断る（持ち主の iPhone に何も出ない）", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    for (const claims of [{ sub: "someone-else" }]) {
      const b = await begin(e);
      const { f, calls } = fake({ nonce: b.nonce, claims });
      const cb = await callback(e, b, f);
      expect(cb.status).toBe(403);
      expect(calls.hub).toEqual(["record.account.person.find"]);
    }
    const b = await begin(e);
    const { f, calls } = fake({ nonce: b.nonce, person: "00000000-0000-4000-8000-000000000000" }); // 登録済みだが別の人
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const cb = await callback(e, b, f);
    expect(cb.status).toBe(403);
    expect(calls.hub).toEqual(["record.account.person.find"]);
    // 照合の答えはログに残る（別の人の時は台帳の人の ID を添える。Google の SHA-256 は出さない）
    const lines = log.mock.calls.map((c) => String(c[0])).filter((s) => s.includes("commons-person-find"));
    log.mockRestore();
    expect(lines.map((s) => JSON.parse(s))).toEqual([{ ev: "commons-person-find", code: "ok", matched: false, found: "00000000-0000-4000-8000-000000000000" }]);
    expect(lines.join("")).not.toContain(await ownerHash(SUB));
  });

  it("台帳に無い Google（no_person）は、断るだけでなく新規登録（アカウントセンター）へ案内し、済んだら同じ接続の認可画面へ戻る（§14 項 12-2）", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    const b = await begin(e);
    const { f, calls } = fake({ nonce: b.nonce, claims: { sub: "not-registered-yet" } });
    const cb = await callback(e, b, f);
    expect(cb.status).toBe(403);
    expect(calls.hub).toEqual(["record.account.person.find"]); // 承認は依頼しない・人は作らない
    const html = await cb.text();
    expect(html).toContain("この Google アカウントは登録されていません");
    const href = /<a class="btn" href="([^"]+)">Googleで新規登録<\/a>/.exec(html)?.[1]?.replace(/&amp;/g, "&");
    expect(href).toBeTruthy();
    const signup = new URL(href!);
    expect(signup.origin).toBe("https://account.loverhetoric.com");
    expect(signup.pathname).toBe("/");
    const back = new URL(signup.searchParams.get("return_to")!);
    expect(back.origin + back.pathname).toBe(`${MOUNT_BASE}/oauth/authorize`); // 項 11-4 の一覧（/upbeater/〜）だけ
    expect(back.searchParams.get("code_challenge_method")).toBe("S256");
    expect(back.searchParams.get("client_id")).toBe(b.clientId);
    expect(back.searchParams.get("state")).toBe("st-9");
    // 戻った先の認可画面がそのまま開ける（保存していない code_challenge_method も足してある）
    const again = await handleCommonsAuthorize(new Request(back.toString().replace(MOUNT_BASE, NEW)), e, MOUNT_BASE);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain("Googleでログイン");
  });

  it("登録済みだが別の人には新規登録を案内しない。アカウントセンターの設定が無い時もボタンを出さない", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    const b = await begin(e);
    const other = await callback(e, b, fake({ nonce: b.nonce, person: "00000000-0000-4000-8000-000000000000" }).f);
    expect(other.status).toBe(403);
    expect(await other.text()).not.toContain("Googleで新規登録");
    const e2 = { ...e, ACCOUNT_CENTER_URL: undefined } as Env;
    const b2 = await begin(e2);
    const none = await callback(e2, b2, fake({ nonce: b2.nonce, claims: { sub: "not-registered-yet" } }).f);
    expect(none.status).toBe(403);
    expect(await none.text()).not.toContain("Googleで新規登録");
  });

  it("照合の結果は貯めない：同じ Google でも、台帳から外された後の接続は通らない（§14 項 8-5）", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    const b1 = await begin(e);
    const first = fake({ nonce: b1.nonce });
    expect((await callback(e, b1, first.f)).status).toBe(200); // ひもづいている間は通る（承認の待ちへ）
    const b2 = await begin(e);
    const second = fake({ nonce: b2.nonce, removed: true }); // 同じ Google が台帳から外された
    const cb = await callback(e, b2, second.f);
    expect(cb.status).toBe(403);
    expect(second.calls.hub).toEqual(["record.account.person.find"]); // 接続のたびに台帳を読み、承認は依頼しない
  });

  it("確かめられない時（account ハブが落ちている）は 503。承認は依頼しない", async () => {
    const e = ready();
    const b = await begin(e);
    const { f, calls } = fake({ nonce: b.nonce, accountDown: true });
    expect((await callback(e, b, f)).status).toBe(503);
    expect(calls.hub).toEqual(["record.account.person.find"]);
  });

  it("Google の確認に失敗（nonce・宛先・署名・期限・メール未確認）、始めたブラウザと違う、途中経過の再使用は断る", async () => {
    const e = ready();
    const cases: Record<string, Record<string, unknown>> = {
      nonce: { nonce: "other" },
      aud: { aud: "other-client" },
      iss: { iss: "https://evil.example" },
      exp: { exp: Math.floor(Date.now() / 1000) - 3600 },
      email: { email: "a@example.com", email_verified: false },
    };
    for (const [name, claims] of Object.entries(cases)) {
      const b = await begin(e);
      const { f } = fake({ nonce: b.nonce, claims });
      expect((await callback(e, b, f)).status, name).toBe(400);
    }
    // 別のブラウザ（Cookie が違う・無い）
    const b2 = await begin(e);
    expect((await callback(e, b2, fake({ nonce: b2.nonce }).f, hubOf(() => "pending"), "__Secure-upb_cx=" + "A".repeat(43))).status).toBe(400);
    const b3 = await begin(e);
    expect((await callback(e, b3, fake({ nonce: b3.nonce }).f, hubOf(() => "pending"), "")).status).toBe(400);
    // 交換の失敗
    const b4 = await begin(e);
    expect((await callback(e, b4, fake({ nonce: b4.nonce, exchangeOk: false }).f)).status).toBe(400);
    // 再使用：1 回目で消える
    const b5 = await begin(e);
    const f5 = fake({ nonce: b5.nonce }).f;
    expect((await callback(e, b5, f5, hubOf(() => "pending"))).status).toBe(200);
    expect((await callback(e, b5, f5, hubOf(() => "pending"))).status).toBe(400);
  });

  it("iPhone で拒否された・5 分を過ぎた承認では、コードを出さない", async () => {
    await connectWithRepo("acme/widget");
    const e = ready();
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n;
    const run = async (state: "denied" | "approved", now?: number) => {
      const b = await begin(e);
      const hub = hubOf(() => state);
      const cb = await callback(e, b, fake({ nonce: b.nonce }).f, hub);
      const w = (await waitUrl(cb))!;
      return handleCommonsWait(new Request(`${NEW}${w}`), e, MOUNT_BASE, { hub, ...(now ? { now } : {}) });
    };
    const denied = await run("denied");
    expect(denied.status).toBe(403);
    expect(denied.headers.get("location")).toBeNull();
    const late = await run("approved", Date.now() + 6 * 60_000);
    expect(late.status).toBe(403);
    expect(late.headers.get("location")).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(before);
  });

  it("owners の行が無い時は、ALLOWED_GITHUB_USERS の数字の GitHub ID の gh:<ID> を持ち主にする（行は作らない）", async () => {
    const e = ready(); // ALLOWED_GITHUB_USERS は "allowed-user,424242"（vitest.config.ts）
    expect(await resolveOwnerId(e)).toBe("gh:424242");
    const b = await begin(e);
    const hub = hubOf(() => "approved");
    const cb = await callback(e, b, fake({ nonce: b.nonce }).f, hub);
    const done = await handleCommonsWait(new Request(`${NEW}${(await waitUrl(cb))!}`), e, MOUNT_BASE, { hub });
    expect(done.status).toBe(302);
    expect((await env.DB.prepare("SELECT owner_id FROM oauth_codes ORDER BY rowid DESC LIMIT 1").first<{ owner_id: string }>())!.owner_id).toBe("gh:424242");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM owners").first<{ n: number }>())!.n).toBe(0);
  });

  it("持ち主（owners の行）も数字の GitHub ID も無い間は、承認が出てもコードを出さない（新しい持ち主を作らない）", async () => {
    const e = { ...ready(), ALLOWED_GITHUB_USERS: "allowed-user" } as Env;
    expect(await resolveOwnerId(e)).toBeNull();
    const b = await begin(e);
    const hub = hubOf(() => "approved");
    const cb = await callback(e, b, fake({ nonce: b.nonce }).f, hub);
    const done = await handleCommonsWait(new Request(`${NEW}${(await waitUrl(cb))!}`), e, MOUNT_BASE, { hub });
    expect(done.status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM owners").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("COMMONS. との口（封筒）", () => {
  it("許可表の形式だけを頼む。封筒は by=upbeater・会社 loverhetoric・署名つき。返事の署名が違えば信じない", async () => {
    expect(Object.keys(CALLS).sort()).toEqual(["api.worldrulers.approval.request", "api.worldrulers.approval.state", "api.worldrulers.test.state", "record.account.person.find"]);
    const e = ready();
    let sent: Record<string, any> | null = null;
    const ok = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      const r = { v: 1, l: "record", f: "record.account.person.find", id: "r", co: "loverhetoric", by: "account", at: 1, c: 1, b: { code: "ok", id: PERSON } };
      return Response.json({ ok: true, env: { ...r, sig: await signEnvelope(HUBKEY, r) } });
    }) as unknown as typeof fetch;
    expect(await hubCall(e, "record.account.person.find", { auth_sha: "a".repeat(64) }, ok)).toEqual({ code: "ok", id: PERSON });
    expect(sent).toMatchObject({ v: 1, l: "record", f: "record.account.person.find", co: "loverhetoric", by: "upbeater", c: 1 });
    expect(sent!.sig).toBe(await signEnvelope(HUBKEY, (({ sig: _s, ...r }) => r)(sent!)));
    expect(canonicalJson(sent!.b)).toBe(canonicalJson({ auth_sha: "a".repeat(64) }));
    const forged = (async () => Response.json({ ok: true, env: { v: 1, l: "record", f: "record.account.person.find", id: "r", co: "loverhetoric", by: "account", at: 1, c: 1, b: { code: "ok", id: PERSON }, sig: "bad" } })) as unknown as typeof fetch;
    expect(await hubCall(e, "record.account.person.find", { auth_sha: "a".repeat(64) }, forged)).toBeNull();
    expect(await hubCall(e, "api.upbeater.anything", {}, ok)).toBeNull();
    expect(await hubCall({ ...e, HUB_KEY_LOVERHETORIC: undefined }, "record.account.person.find", {}, ok)).toBeNull();
  });

  it("中継あての依頼は Service binding（WORLDRULERS_RELAY）で送る（中継の独自ドメインへの fetch は 522 になるため）", async () => {
    const e = ready();
    // fetch を渡さない＝本番と同じ。中継の代わり（vitest.config.ts）が決まった ID を返す
    expect(await hubCall(e, "api.worldrulers.approval.request", { kind: "permission", summary: "接続を許可する" })).toEqual({ id: "via-binding" });
    expect(await commonsHub(e).request({ summary: "接続を許可する" })).toBe("via-binding");
    expect(await commonsHub(e).state("via-binding")).toBe("pending");
    // Google ログインの後の処理（handleGoogleCallback）は、本番では fetcher を渡さない（undefined）。その時も binding で送る（包んだ fetch を渡して 522 になった不具合の再発防止）
    expect(await commonsHub(e, undefined).request({ summary: "接続を許可する" })).toBe("via-binding");
    // binding が無い時は今までどおり HUB_WORLDRULERS_URL へ送る（渡した fetch が呼ばれる）
    let called = "";
    const plain = (async (u: string) => ((called = u), Response.json({ ok: true, id: "x", b: { id: "via-fetch" } }))) as unknown as typeof fetch;
    expect(await hubCall({ ...e, WORLDRULERS_RELAY: undefined }, "api.worldrulers.approval.request", { kind: "permission", summary: "s" }, plain)).toEqual({ id: "via-fetch" });
    expect(called).toBe("https://world-rulers.loverhetoric.com/hub");
  });

  it("断られた時は、返事の状態・符号・項目名だけをログに残す（本文・署名は出さない）", async () => {
    const e = ready();
    const refused = (async () => Response.json({ ok: false, code: "FORMAT_NOT_ALLOWED", field: "f", message: "許可されていない形式です" }, { status: 403 })) as unknown as typeof fetch;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await hubCall(e, "api.worldrulers.approval.request", { kind: "permission", summary: "ひみつの要約" }, refused)).toBeNull();
    const lines = log.mock.calls.map((c) => String(c[0])).filter((s) => s.includes("commons-hub-call-failed"));
    log.mockRestore();
    expect(lines.map((s) => JSON.parse(s))).toEqual([{ ev: "commons-hub-call-failed", f: "api.worldrulers.approval.request", why: "reply", status: 403, code: "FORMAT_NOT_ALLOWED", field: "f" }]);
    expect(lines.join("")).not.toContain("ひみつの要約");
  });
});

describe("新アドレスのツール", () => {
  it("ツールの答えに出す URL（接続コードの Hub の URL）は、新アドレスでも旧アドレスのまま（中継の先へ行かない）", async () => {
    const c = await connectWithRepo("acme/widget");
    const r = await SELF.fetch(`${NEW}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${c.access}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_console_code", arguments: {} } }) });
    const out = ((await r.json()) as any).result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.hub_url).toBe(env.HUB_URL);
    expect(out.hub_url).not.toContain("mcp.loverhetoric.com");
  });
});

async function sha(text: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
