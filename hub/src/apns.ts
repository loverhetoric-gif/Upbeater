/**
 * Apple のプッシュ通知（APNs）への送信。iPhone と Mac の Upbeater アプリへ、Hub から直接送る（新しい外部サービスは足さない）。
 *
 * - 認証は APNs のトークン認証：認証キー（.p8。PKCS#8 の PEM）を使い、ES256 の JWT を作る（Web Crypto だけ。外部ライブラリなし）
 * - 秘密情報（Worker の Secret）：APNS_KEY_P8（.p8 の中身）。ID は秘密ではないが、まとめて設定する：APNS_KEY_ID・APNS_TEAM_ID
 * - 値はログ・応答・記録に出さない。デバイストークンも出さない
 * - JWT は 20〜60 分の間で使い回す（Apple は 20 分より短い間隔での作り直しを断る）
 */
import type { Env } from "./env";

export const APNS_HOST = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" } as const;
export type ApnsEnvironment = keyof typeof APNS_HOST;
/** JWT を使い回す時間（Apple は 20 分以上 60 分以内で更新することを求める） */
const JWT_TTL_MS = 40 * 60_000;

const enc = new TextEncoder();

function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PEM（-----BEGIN PRIVATE KEY-----）から PKCS#8 の中身を取り出す。読めなければ null */
export function pemToDer(pem: string): Uint8Array | null {
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!body || !/^[A-Za-z0-9+/=]+$/.test(body)) return null;
  try {
    return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** APNs の設定がそろっているか（そろっていなければ送らない） */
export function apnsConfigured(env: Env): boolean {
  return !!(env.APNS_KEY_P8 && env.APNS_KEY_ID && env.APNS_TEAM_ID);
}

let cached: { jwt: string; at: number; fingerprint: string } | null = null;

/**
 * ES256 の JWT（認証キーの ID を kid、チーム ID を iss に入れる）。署名は Web Crypto の P-256 / SHA-256（形式は JWT が求める r‖s）。
 * Apple は 20 分より短い間隔での作り直しを断る（429 TooManyProviderTokenUpdates）。Worker は起動のたびに新しくなるので、
 * 作った JWT は D1 の 1 行（apns_token）にも置き、約 40 分は使い回す
 */
export async function apnsJwt(env: Env, now = Date.now()): Promise<string | null> {
  if (!apnsConfigured(env)) return null;
  const fingerprint = `${env.APNS_KEY_ID}:${env.APNS_TEAM_ID}:${env.APNS_KEY_P8!.length}`;
  if (cached && cached.fingerprint === fingerprint && now - cached.at < JWT_TTL_MS) return cached.jwt;
  try {
    const row = await env.DB.prepare("SELECT jwt, iat, fingerprint FROM apns_token WHERE id = 1").first<{ jwt: string; iat: number; fingerprint: string }>();
    if (row && row.fingerprint === fingerprint && now - row.iat < JWT_TTL_MS && now >= row.iat) {
      cached = { jwt: row.jwt, at: row.iat, fingerprint };
      return row.jwt;
    }
  } catch {
    // 読めなければ作り直す
  }
  const der = pemToDer(env.APNS_KEY_P8!);
  if (!der) return null;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  } catch {
    return null;
  }
  const head = b64u(enc.encode(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID })));
  const claims = b64u(enc.encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${claims}`)));
  const jwt = `${head}.${claims}.${b64u(sig)}`;
  cached = { jwt, at: now, fingerprint };
  try {
    await env.DB.prepare("INSERT INTO apns_token (id, jwt, iat, fingerprint) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET jwt = excluded.jwt, iat = excluded.iat, fingerprint = excluded.fingerprint")
      .bind(jwt, now, fingerprint)
      .run();
  } catch {
    // 置けなくても、この呼び出しでは使える
  }
  return jwt;
}

export interface ApnsMessage {
  title: string;
  body: string;
  /** 同じ値の通知は端末で 1 つにまとまる（再送で二重に鳴らさない） */
  collapseId: string;
  /** 通知の分類（アプリが二重の通知を避けるために読む） */
  data: Record<string, string>;
}

export type ApnsResult = "sent" | "invalid" | "retry";
export type ApnsSend = (url: string, init: RequestInit) => Promise<Response>;

/** 1 台へ送る。届いた（sent）・この端末にはもう送れない（invalid：削除済みなど）・また送る（retry） */
export async function sendApns(env: Env, device: { token: string; bundle_id: string; environment: string }, msg: ApnsMessage, opts: { now?: number; send?: ApnsSend } = {}): Promise<ApnsResult> {
  const jwt = await apnsJwt(env, opts.now);
  if (!jwt) return "retry"; // 設定が足りない・鍵が読めない：設定が直ったら送り直す
  // Mac のローカルの Hub は、HTTP/2 で送る関数を env.APNS_SEND に入れる（Node.js の fetch は HTTP/2 で送れないため。platform/node/apns-http2.ts）
  const send: ApnsSend = opts.send ?? env.APNS_SEND ?? ((u, i) => fetch(u, i));
  const base = env.APNS_HOST_OVERRIDE ?? APNS_HOST[device.environment === "sandbox" ? "sandbox" : "production"];
  const payload = { aps: { alert: { title: msg.title, body: msg.body }, sound: "default", "thread-id": msg.data.repo ?? "upbeater" }, upb: msg.data };
  let res: Response;
  try {
    res = await send(`${base}/3/device/${device.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": device.bundle_id,
        "apns-push-type": "alert",
        "apns-priority": "10",
        // 64 バイトまで。出来事を決める末尾（PR 番号・実行の ID）を残す
        "apns-collapse-id": msg.collapseId.slice(-64),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return "retry";
  }
  if (res.status === 200) return "sent";
  const reason = String(((await res.json().catch(() => null)) as { reason?: unknown } | null)?.reason ?? "");
  // 410 Unregistered（アプリの削除）・400 BadDeviceToken・DeviceTokenNotForTopic：この端末への送り直しは通らない
  if (res.status === 410 || (res.status === 400 && /^(BadDeviceToken|DeviceTokenNotForTopic)$/.test(reason))) return "invalid";
  // 403 の認証の誤り（ExpiredProviderToken など）は鍵を作り直して次に送る。429・5xx も送り直す
  if (res.status === 403) {
    cached = null;
    await env.DB.prepare("DELETE FROM apns_token WHERE id = 1").run().catch(() => undefined);
  }
  return "retry";
}
