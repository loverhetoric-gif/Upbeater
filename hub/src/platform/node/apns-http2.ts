/**
 * APNs へ HTTP/2 で送る（Mac のローカルの Hub 用）。APNs は HTTP/2 だけを受け付け、Node.js の fetch は HTTP/2 で送れないため
 * - 送り先（APNs の住所）ごとに 1 本の接続を使い回す。切れたら次の送信で張り直す
 * - 答えは標準の Response に直して返す（apns.ts は Workers と同じ形のまま扱える）
 */
import { connect, constants, type ClientHttp2Session } from "node:http2";

const sessions = new Map<string, ClientHttp2Session>();
const TIMEOUT_MS = 15_000;

function session(origin: string): ClientHttp2Session {
  const s = sessions.get(origin);
  if (s && !s.closed && !s.destroyed) return s;
  const n = connect(origin);
  n.on("error", () => sessions.delete(origin));
  n.on("close", () => sessions.delete(origin));
  n.on("goaway", () => sessions.delete(origin));
  n.unref();
  sessions.set(origin, n);
  return n;
}

export async function apnsSendHttp2(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  const headers: Record<string, string> = {
    [constants.HTTP2_HEADER_METHOD]: init.method ?? "POST",
    [constants.HTTP2_HEADER_PATH]: u.pathname + u.search,
  };
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  const body = typeof init.body === "string" ? init.body : init.body ? Buffer.from(await new Response(init.body).arrayBuffer()) : undefined;
  return new Promise<Response>((resolve, reject) => {
    const req = session(u.origin).request(headers);
    req.setTimeout(TIMEOUT_MS, () => req.close(constants.NGHTTP2_CANCEL));
    let status = 0;
    const chunks: Buffer[] = [];
    req.on("response", (h) => (status = Number(h[constants.HTTP2_HEADER_STATUS] ?? 0)));
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: status || 502 })));
    req.on("error", reject);
    req.on("close", () => {
      if (!status) reject(new Error("APNs への送信が途中で切れました"));
    });
    req.end(body);
  });
}
