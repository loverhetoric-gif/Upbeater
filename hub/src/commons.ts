/**
 * LOVE connect COMMONS.：新アドレス（https://mcp.loverhetoric.com/upbeater）の認可
 *   Google ログイン → 本人照合（登録済みの rhetoric アカウントで、持ち主の人と一致するか）→ COMMONS. で Face ID の承認 → 認可コード → claude.ai へ戻る
 *
 * - 認証・承認は COMMONS.（LOVE connect HUB の封筒・署名・許可表）に任せる。独自のエンドポイント・トークンは作らない。
 *   本人照合：record.account.person.find（account ハブ）／承認の依頼：api.worldrulers.approval.request（kind: permission）／結果：api.worldrulers.approval.state
 * - Google の部分は HeavyWorker・WORLD ruler. の relay/src/googleauth.ts と同じ（認可コード＋PKCE・ID トークンの検査・sub は SHA-256 だけを使う）
 * - 休眠：Google のクライアント・署名鍵・account ハブの住所・持ち主の人の ID がそろうまで、この入口は「準備中」を返すだけ（旧アドレスには影響しない）
 * - 新アドレスでは、GitHub のログインも事前の許可（oauth_preapprovals）も使わない（Google → 本人照合 → Face ID を飛ばさないため）
 * - 認可コードは、ALLOWED_GITHUB_USERS に載った既存の持ち主（owners）の owner_id で出す。新しい持ち主は作らない
 * - 保存先は D1 の commons_logins・commons_waits だけ（1 回限り・失効あり）。保存するのは sub の SHA-256 だけ（メール・名前は保存しない）
 */
import { b64url, fromB64url, randomToken, sha256Hex, timingSafeEqual } from "./crypto";
import type { Env } from "./env";
import { COMPANY, oneLine, signEnvelope, verifyEnvelopeSig } from "./hubout";
import { MOUNT_PATH } from "./mount";
import { issueAuthCode, redirectWith, SCOPE, validateAuthorize } from "./oauth";
import { rhetoricPage, statusPage } from "./pages";

export const HUB_ID = "upbeater";
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
/** 承認の待ちの寿命（利用者が決めた 5 分） */
export const WAIT_TTL_MS = 5 * 60_000;
/** Google ログインの途中経過の寿命 */
export const LOGIN_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 30_000;
const CALL_TIMEOUT_MS = 8000;
const COOKIE = "__Secure-upb_cx";
const COOKIE_PATH = `${MOUNT_PATH}/oauth`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** COMMONS. の入口を使える設定がそろっているか（そろわない間は休眠） */
export function commonsReady(env: Env): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.HUB_KEY_LOVERHETORIC && env.ACCOUNT_HUB_URL && UUID_RE.test((env.UPBEATER_OWNER_PERSON ?? "").trim()));
}

// ---- Google（認可コード＋PKCE・ID トークンの検査） ----

async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

export function googleAuthUrl(clientId: string, redirectUri: string, p: { state: string; nonce: string; challenge: string }): string {
  const u = new URL(GOOGLE_AUTH_URL);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid");
  u.searchParams.set("state", p.state);
  u.searchParams.set("nonce", p.nonce);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("prompt", "select_account");
  return u.toString();
}

function decodeJson(seg: string | undefined): Record<string, unknown> | null {
  if (!seg || !/^[A-Za-z0-9_-]*$/.test(seg)) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(fromB64url(seg)));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
}

/** ID トークンを確かめる。alg は RS256 だけ。署名・iss・aud・exp・nonce・email_verified を見て、sub を返す */
export async function verifyIdToken(token: string, jwks: Jwk[], expect: { clientId: string; nonce: string; now: number }): Promise<{ ok: true; sub: string } | { ok: false; reason: string }> {
  if (typeof token !== "string" || token.length > 8192) return { ok: false, reason: "too-large" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "format" };
  const header = decodeJson(parts[0]);
  const claims = decodeJson(parts[1]);
  if (!header || !claims || !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) return { ok: false, reason: "format" };
  if (header.alg !== "RS256") return { ok: false, reason: "alg" };
  const key = jwks.find((k) => k.kid && k.kid === header.kid && k.kty === "RSA" && typeof k.n === "string" && typeof k.e === "string");
  if (!key) return { ok: false, reason: "kid" };
  if (fromB64url(key.n!).length < 256) return { ok: false, reason: "weak-key" };
  let pub: CryptoKey;
  try {
    pub = await crypto.subtle.importKey("jwk", { kty: "RSA", n: key.n, e: key.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch {
    return { ok: false, reason: "key" };
  }
  const sigOk = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, fromB64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!sigOk) return { ok: false, reason: "signature" };
  if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.includes(claims.iss)) return { ok: false, reason: "iss" };
  const aud = claims.aud;
  if (!(aud === expect.clientId || (Array.isArray(aud) && aud.includes(expect.clientId)))) return { ok: false, reason: "aud" };
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= expect.now - CLOCK_SKEW_MS) return { ok: false, reason: "exp" };
  if (typeof claims.iat === "number" && claims.iat * 1000 > expect.now + CLOCK_SKEW_MS) return { ok: false, reason: "iat" };
  if (claims.nonce !== expect.nonce) return { ok: false, reason: "nonce" };
  if (typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > 255) return { ok: false, reason: "sub" };
  if ("email" in claims && claims.email_verified !== true && claims.email_verified !== "true") return { ok: false, reason: "email-unverified" };
  return { ok: true, sub: claims.sub };
}

/** 登録・照合に使う sub のハッシュ（WORLD ruler. の中継・アカウントセンターと同じ規則。メール・名前は保存しない） */
export function ownerHash(sub: string): Promise<string> {
  return sha256Hex(`google-sub-v1\n${sub}`);
}

async function exchangeCode(env: Env, f: typeof fetch, p: { code: string; redirectUri: string; verifier: string }): Promise<string | null> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: p.code,
    client_id: env.GOOGLE_CLIENT_ID!,
    client_secret: env.GOOGLE_CLIENT_SECRET!,
    redirect_uri: p.redirectUri,
    code_verifier: p.verifier,
  });
  try {
    const res = await f(GOOGLE_TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
    if (!res.ok) return null;
    const j = (await res.json()) as { id_token?: unknown };
    return typeof j.id_token === "string" ? j.id_token : null;
  } catch {
    return null;
  }
}

const jwksCache: { keys: Jwk[]; at: number } = { keys: [], at: 0 };
async function googleKeys(kid: unknown, f: typeof fetch, now: number): Promise<Jwk[]> {
  if (jwksCache.keys.some((k) => k.kid === kid) || now - jwksCache.at < 60_000) return jwksCache.keys;
  try {
    const res = await f(GOOGLE_JWKS_URL);
    const j = res.ok ? ((await res.json()) as { keys?: Jwk[] }) : {};
    jwksCache.keys = Array.isArray(j.keys) ? j.keys : [];
  } catch {
    jwksCache.keys = [];
  }
  jwksCache.at = now;
  return jwksCache.keys;
}

// ---- COMMONS. との口（LOVE connect HUB の封筒・署名・許可表） ----

const newId = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

interface CallDef {
  lane: string;
  to: "account" | "worldrulers";
  c: number;
  max: number;
  ap?: boolean;
}
/** ほかのハブに頼む形式（その形式を出す側の serves・許可表に載っているもの。HUB. 規格書 第19章） */
export const CALLS: Record<string, CallDef> = {
  "record.account.person.find": { lane: "record", to: "account", c: 1, max: 1024 },
  "api.worldrulers.approval.request": { lane: "api", to: "worldrulers", c: 2, max: 4 * 1024, ap: true },
  "api.worldrulers.approval.state": { lane: "api", to: "worldrulers", c: 1, max: 1024 },
  // コミットの試験の合格の記録（公開の時に、同じ試験をくり返さないため。tested.ts）
  "api.worldrulers.test.state": { lane: "api", to: "worldrulers", c: 1, max: 1024 },
};

/** ほかのハブに頼んで、返事の本文を受け取る。失敗（鍵が無い・届かない・返事の署名や形が違う）は null */
/** f を渡した時（試験）はそれで送る。渡さない時（本番）は、中継あてなら Service binding、それ以外は fetch で送る */
export async function hubCall(env: Env, format: string, body: Record<string, unknown>, f?: typeof fetch): Promise<Record<string, unknown> | null> {
  // 失敗した理由を Worker のログに 1 行残す（wrangler tail で見る）。返事の符号・項目名・HTTP の状態だけで、封筒の本文・署名・鍵は出さない
  const miss = (why: string, extra: Record<string, string | number> = {}): null => {
    console.log(JSON.stringify({ ev: "commons-hub-call-failed", f: format, why, ...extra }));
    return null;
  };
  const d = CALLS[format];
  if (!d) return miss("unknown-format");
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > d.max) return miss("too-large");
  const e: Record<string, unknown> = { v: 1, l: d.lane, f: format, id: newId(), co: COMPANY, by: HUB_ID, at: Date.now(), c: d.c, ...(d.ap ? { ap: true } : {}), b: body };
  const sig = await signEnvelope(env.HUB_KEY_LOVERHETORIC, e);
  if (!sig) return miss("no-key");
  const url = d.to === "account" ? (env.ACCOUNT_HUB_URL ?? "").replace(/\/+$/, "") : `${(env.HUB_WORLDRULERS_URL ?? "").replace(/\/+$/, "")}/hub`;
  if (!url || url === "/hub") return miss("no-url");
  let res: Response;
  try {
    // 中継あての依頼は、Service binding があればそれで送る（新アドレスの要求は中継から届くため、中継の独自ドメインへの fetch は 522 になる。env.ts）
    const relay = d.to === "worldrulers" && !f ? env.WORLDRULERS_RELAY : undefined;
    const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...e, sig }), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) };
    res = relay ? await relay.fetch(url, init) : await (f ?? fetch)(url, init);
  } catch (err) {
    return miss("fetch", { error: err instanceof Error ? err.name.slice(0, 40) : "unknown" });
  }
  const j = (await res.json().catch(() => null)) as { ok?: unknown; code?: unknown; field?: unknown; env?: Record<string, unknown>; b?: unknown } | null;
  if (res.status !== 200 || !j || j.ok !== true) {
    const code = typeof j?.code === "string" && /^[A-Za-z_]{1,40}$/.test(j.code) ? j.code : "none";
    const field = typeof j?.field === "string" && /^[a-z]{1,10}$/.test(j.field) ? j.field : "none";
    return miss("reply", { status: res.status, code, field });
  }
  let b: unknown;
  if (d.to === "account") {
    const r = j.env;
    if (!r || r.by !== "account" || r.f !== format || r.co !== COMPANY || !(await verifyEnvelopeSig(env.HUB_KEY_LOVERHETORIC, r))) return miss("reply-envelope");
    b = r.b;
  } else {
    b = j.b;
  }
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : miss("reply-body");
}

/** 本人の照合の結果：持ち主の人／登録済みだが別の人／台帳に無い（新規登録へ案内する。COMMONS.md §14 項 12-2） */
export type PersonMatch = "owner" | "other" | "unregistered";

export interface CommonsHub {
  match(subHash: string): Promise<PersonMatch>;
  request(p: { summary: string; detail?: string }): Promise<string | null>;
  state(approvalId: string): Promise<"pending" | "approved" | "denied" | "gone">;
}

const STATES = new Set(["pending", "approved", "denied", "gone"]);

/** 登録済みの rhetoric アカウントで、かつ持ち主の人（UPBEATER_OWNER_PERSON）と一致する時だけ通す。ほかの人は承認の依頼の前に断る（持ち主の iPhone に何も出さない）
 *  台帳に無い Google（person.find の返事 no_person。HUB. 規格書 第19章）だけを「未登録」とし、画面が新規登録へ案内する。人は作らない
 *  結果は貯めない：接続のたびに台帳を読む（外した Google は、外した後の接続から通らない。COMMONS.md §14 項 8-5） */
/** f は試験用（渡さない時は、中継あてを Service binding で送る。hubCall） */
export function commonsHub(env: Env, f?: typeof fetch): CommonsHub {
  const person = (env.UPBEATER_OWNER_PERSON ?? "").trim();
  return {
    async match(subHash) {
      if (!HEX64_RE.test(subHash)) return "other";
      const b = await hubCall(env, "record.account.person.find", { auth_sha: subHash }, f);
      if (!b) throw new Error("unreachable"); // 確かめられない時は例外（「確かめられませんでした」を出す）
      const matched = b.code === "ok" && b.id === person;
      // 照合の答えを Worker のログに残す（wrangler tail で見る。WORLD ruler. の pc-person-find と同じ形）。
      // Google の SHA-256・sub・メールは出さない。登録済みだが持ち主と違う時だけ、台帳の人の ID（秘密ではない）を添えて、設定の食い違いを突き止められるようにする
      console.log(JSON.stringify({ ev: "commons-person-find", code: typeof b.code === "string" ? b.code.slice(0, 40) : "none", matched, ...(b.code === "ok" && !matched && typeof b.id === "string" && UUID_RE.test(b.id) ? { found: b.id } : {}) }));
      if (matched) return "owner";
      return b.code === "no_person" ? "unregistered" : "other";
    },
    async request({ summary, detail }) {
      const b = await hubCall(env, "api.worldrulers.approval.request", { kind: "permission", summary: String(summary).slice(0, 140), ...(detail ? { detail: String(detail).slice(0, 1000) } : {}) }, f);
      return b && typeof b.id === "string" && b.id ? b.id : null;
    },
    async state(approvalId) {
      const b = await hubCall(env, "api.worldrulers.approval.state", { id: String(approvalId) }, f);
      if (!b) throw new Error("unreachable"); // 確かめられない間は待つ
      return typeof b.state === "string" && STATES.has(b.state) ? (b.state as "pending" | "approved" | "denied" | "gone") : "gone";
    },
  };
}

// ---- 持ち主（既存の owners の行）の対応 ----

/** COMMONS. で承認した接続の持ち主：ALLOWED_GITHUB_USERS に載った既存の owners の行（古い順の先頭）。行が無ければ、載っている数字の GitHub ID の gh:<ID>。どちらも無ければ null */
export async function resolveOwnerId(env: Env): Promise<string | null> {
  const list = (env.ALLOWED_GITHUB_USERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  let best: { id: string; created_at: number } | null = null;
  for (const item of list) {
    const row = /^\d+$/.test(item)
      ? await env.DB.prepare("SELECT id, created_at FROM owners WHERE github_user_id = ?").bind(Number(item)).first<{ id: string; created_at: number }>()
      : await env.DB.prepare("SELECT id, created_at FROM owners WHERE lower(github_login) = ?").bind(item).first<{ id: string; created_at: number }>();
    if (row && (!best || row.created_at < best.created_at)) best = row;
  }
  if (best) return best.id;
  // owners の行がまだ無い時（GitHub ログインを使わず、事前の許可だけで接続してきた場合）：数字の GitHub ID が載っていれば、
  // GitHub ログインと同じ規則（gh:<ID>。oauth.ts）の持ち主を使う。既存のデータ（repos など）はこの owner_id で持っている
  const numeric = list.find((item) => /^\d+$/.test(item));
  return numeric ? `gh:${numeric}` : null;
}

// ---- 画面と流れ ----

const cookieValue = (req: Request) => {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})`).exec(req.headers.get("cookie") ?? "");
  return m ? m[1]! : "";
};
const setCookie = (v: string, maxAge: number) => `${COOKIE}=${v}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/** 認可の問いを、フォームに載せる項目だけにする */
const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"] as const;

function sameSite(req: Request): boolean {
  const o = req.headers.get("origin");
  const sfs = req.headers.get("sec-fetch-site");
  if (o && o !== "null") return o === new URL(req.url).origin;
  return !sfs || sfs === "same-origin" || sfs === "none";
}

/** この接続の認可画面の URL（新規登録の後に return_to で戻る先） */
function authorizeUrl(base: string, fields: Record<string, string>): string {
  const back = new URL(`${base}/oauth/authorize`);
  for (const [k, val] of Object.entries(fields)) if (val) back.searchParams.set(k, val);
  return back.toString();
}

/** アカウントセンターの新規登録（<ACCOUNT_CENTER_URL>/?return_to=<戻り先>）。設定が無い時は空（ボタンを出さない） */
function accountCenterSignup(env: Env, back: string): string {
  return env.ACCOUNT_CENTER_URL ? `${env.ACCOUNT_CENTER_URL.replace(/\/+$/, "")}/?return_to=${encodeURIComponent(back)}` : "";
}

/** 保存した認可の問いから、新規登録の後に戻る認可画面を作り直す（保存していない code_challenge_method は S256 だけなので足す） */
function signupUrl(env: Env, base: string, q: KeptQuery): string {
  return accountCenterSignup(
    env,
    authorizeUrl(base, {
      response_type: "code",
      client_id: q.client_id,
      redirect_uri: q.redirect_uri,
      state: q.state,
      code_challenge: q.code_challenge,
      code_challenge_method: "S256",
      scope: q.scope,
      resource: q.resource,
    }),
  );
}

/** GET /oauth/authorize（新アドレス）：Rhetoric アカウントの入口を出す。設定がそろわない間は準備中 */
export async function handleCommonsAuthorize(req: Request, env: Env, base: string): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const v = await validateAuthorize(q, env, base);
  if (v instanceof Response) return v;
  if (!commonsReady(env)) return statusPage(503, "この接続先は準備中です", "従来のアドレスからつないでください。準備ができたらこの画面から接続できます。");
  const fields: Record<string, string> = {};
  for (const k of FIELDS) {
    const val = q.get(k);
    if (val) fields[k] = val;
  }
  const signup = accountCenterSignup(env, authorizeUrl(base, fields));
  return rhetoricPage({ clientName: v.client.client_name, redirectHost: new URL(v.redirectUri).host, fields, signup });
}

/** POST /oauth/commons/start：認可の問いを 10 分だけ保存して Google へ送る */
export async function handleCommonsStart(req: Request, env: Env, base: string, now = Date.now()): Promise<Response> {
  if (!sameSite(req)) return statusPage(403, "ご利用いただけません", "このページからの送信だけを受け付けます。");
  if (!commonsReady(env)) return statusPage(503, "この接続先は準備中です", "従来のアドレスからつないでください。");
  const form = await req.formData();
  const q = new URLSearchParams();
  for (const k of FIELDS) {
    const val = form.get(k);
    if (typeof val === "string") q.set(k, val);
  }
  const v = await validateAuthorize(q, env, base);
  if (v instanceof Response) return v;
  const verifier = randomToken("", 32);
  const nonce = randomToken("", 32);
  const state = randomToken("", 32);
  const browser = randomToken("", 32);
  const keep = { response_type: "code", client_id: v.clientId, redirect_uri: v.redirectUri, state: v.state ?? "", code_challenge: v.challenge, scope: v.scope, resource: v.resource ?? "" };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM commons_logins WHERE created_at < ?").bind(now - LOGIN_TTL_MS),
    env.DB.prepare("INSERT INTO commons_logins (state_hash, browser_hash, verifier, nonce, q, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
      await sha256Hex(state),
      await sha256Hex(browser),
      verifier,
      nonce,
      JSON.stringify(keep),
      now,
    ),
  ]);
  const url = googleAuthUrl(env.GOOGLE_CLIENT_ID!, `${base}/oauth/google/callback`, { state, nonce, challenge: await pkceChallenge(verifier) });
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "set-cookie": setCookie(browser, LOGIN_TTL_MS / 1000) } });
}

interface KeptQuery {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  scope: string;
  resource: string;
}

/** GET /oauth/google/callback：Google の答えを確かめ、持ち主の rhetoric アカウントと一致したら COMMONS. に承認を依頼して待ちの画面を返す */
export async function handleGoogleCallback(
  req: Request,
  env: Env,
  base: string,
  opts: { now?: number; fetcher?: typeof fetch; hub?: CommonsHub } = {},
): Promise<Response> {
  const now = opts.now ?? Date.now();
  const f = opts.fetcher ?? ((u: RequestInfo | URL, i?: RequestInit) => fetch(u, i));
  const clear = { "set-cookie": setCookie("", 0) };
  const bad = (title = "ログインの確認ができませんでした") => statusPage(400, title, "接続の最初からやり直してください。", clear);
  if (!commonsReady(env)) return statusPage(503, "この接続先は準備中です", "従来のアドレスからつないでください。", clear);
  const url = new URL(req.url);
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!code || !/^[A-Za-z0-9_-]{43}$/.test(state)) return bad();
  // 1 回限り：取り出すと同時に消す
  const row = await env.DB.prepare("DELETE FROM commons_logins WHERE state_hash = ? RETURNING browser_hash, verifier, nonce, q, created_at")
    .bind(await sha256Hex(state))
    .first<{ browser_hash: string; verifier: string; nonce: string; q: string; created_at: number }>();
  const cv = cookieValue(req);
  if (!row || now - row.created_at > LOGIN_TTL_MS || !cv || !timingSafeEqual(await sha256Hex(cv), row.browser_hash)) return bad(); // 始めたブラウザと同じことも確かめる
  const idToken = await exchangeCode(env, f, { code, redirectUri: `${base}/oauth/google/callback`, verifier: row.verifier });
  if (!idToken) return bad("Google の確認に失敗しました");
  const kid = decodeJson(idToken.split(".")[0])?.kid;
  const v = await verifyIdToken(idToken, await googleKeys(kid, f, now), { clientId: env.GOOGLE_CLIENT_ID!, nonce: row.nonce, now });
  if (!v.ok) return bad("Google の確認に失敗しました");

  // 照合・承認の依頼には、包んだ fetch（f）ではなく渡された fetcher だけを渡す（本番は undefined → 中継あてを Service binding で送る。包んだ関数を渡すと fetch で送られて 522 になる）
  const hub = opts.hub ?? commonsHub(env, opts.fetcher);
  let who: PersonMatch;
  try {
    who = await hub.match(await ownerHash(v.sub));
  } catch {
    return statusPage(503, "共通アカウントを確かめられませんでした", "しばらくしてから、接続の最初からやり直してください。", clear);
  }
  const q = JSON.parse(row.q) as KeptQuery;
  if (who === "unregistered") {
    // 台帳に無い Google：断るだけでなく、アカウントセンターの新規登録へ案内する。済んだら return_to でこの接続の認可画面へ戻る（§14 項 12-2）
    const signup = signupUrl(env, base, q);
    return statusPage(
      403,
      "この Google アカウントは登録されていません",
      signup ? "Rhetoric アカウントの新規登録へ進めます。登録が済むと、この接続の画面に戻ります。" : "Upbeater の持ち主の rhetoric アカウントでログインしてください。",
      clear,
      signup ? { link: { href: signup, label: "Googleで新規登録" } } : {},
    );
  }
  if (who !== "owner") return statusPage(403, "この Google アカウントは許可されていません", "Upbeater の持ち主の rhetoric アカウントでログインしてください。", clear);

  const client = await env.DB.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").bind(q.client_id).first<{ client_name: string }>();
  const name = oneLine(client?.client_name ?? "AI", 80) || "AI"; // AI の名前だけ。業務データは入れない
  let approvalId: string | null = null;
  try {
    approvalId = await hub.request({ summary: `${name} の Upbeater への接続を許可する`, detail: `AI の接続（Upbeater・範囲：${SCOPE}）` });
  } catch {
    /* 下で断る */
  }
  if (!approvalId) return statusPage(503, "承認を依頼できませんでした", "しばらくしてから、接続の最初からやり直してください。", clear);
  const wait = randomToken("", 32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM commons_waits WHERE created_at < ?").bind(now - 2 * WAIT_TTL_MS),
    env.DB.prepare("INSERT INTO commons_waits (wait_hash, approval_id, q, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").bind(await sha256Hex(wait), approvalId, row.q, now + WAIT_TTL_MS, now),
  ]);
  return waiting(wait, clear);
}

function waiting(wait: string, headers: Record<string, string> = {}): Response {
  return statusPage(200, "承認を待っています", "iPhone（COMMONS.）で Face ID を使って承認してください。5 分で失効します。", headers, { refreshTo: `/oauth/wait?s=${wait}`, busy: true });
}

/** GET /oauth/wait：承認が出たら認可コードを出して戻り先へ送る。5 分を過ぎたら承認が出ていても通さない */
export async function handleCommonsWait(req: Request, env: Env, base: string, opts: { now?: number; hub?: CommonsHub } = {}): Promise<Response> {
  const now = opts.now ?? Date.now();
  const s = new URL(req.url).searchParams.get("s") ?? "";
  const restart = "接続の最初からやり直してください。";
  if (!commonsReady(env) || !/^[A-Za-z0-9_-]{43}$/.test(s)) return statusPage(400, "接続の依頼が見つかりません", restart);
  const h = await sha256Hex(s);
  const rec = await env.DB.prepare("SELECT approval_id, q, expires_at FROM commons_waits WHERE wait_hash = ?").bind(h).first<{ approval_id: string; q: string; expires_at: number }>();
  if (!rec) return statusPage(400, "接続の依頼が見つかりません", `${restart}（5 分で失効します）`);
  if (rec.expires_at <= now) {
    await env.DB.prepare("DELETE FROM commons_waits WHERE wait_hash = ?").bind(h).run();
    return statusPage(403, "接続は許可されませんでした", `承認の期限（5 分）が切れました。${restart}`);
  }
  const hub = opts.hub ?? commonsHub(env);
  let st: "pending" | "approved" | "denied" | "gone" = "pending";
  try {
    st = await hub.state(rec.approval_id);
  } catch {
    /* 確かめられない間は待つ */
  }
  if (st === "pending") return waiting(s);
  // 決まった後は、どの結果でも 1 回限り（消せた 1 件だけが進める）
  const del = await env.DB.prepare("DELETE FROM commons_waits WHERE wait_hash = ?").bind(h).run();
  if ((del.meta.changes ?? 0) !== 1) return statusPage(400, "接続の依頼が見つかりません", restart);
  if (st !== "approved") return statusPage(403, "接続は許可されませんでした", "iPhone で拒否されました。");
  const q = JSON.parse(rec.q) as KeptQuery;
  const ownerId = await resolveOwnerId(env);
  if (!ownerId) return statusPage(403, "接続できません", "Upbeater の持ち主が見つかりません。管理者に知らせてください。");
  const code = await issueAuthCode(env, {
    ownerId,
    clientId: q.client_id,
    redirectUri: q.redirect_uri,
    challenge: q.code_challenge,
    scope: q.scope || SCOPE,
    resource: q.resource || base,
  });
  return redirectWith(q.redirect_uri, { code, state: q.state || undefined, iss: base }, { "set-cookie": setCookie("", 0) });
}
