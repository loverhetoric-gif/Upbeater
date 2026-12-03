/**
 * MCP の共通アドレス（LOVE connect COMMONS.。全アプリのホストは mcp.loverhetoric.com 1 つで、アプリはパスで分ける）。
 *   https://mcp.loverhetoric.com/upbeater … Upbeater の MCP の新アドレス（2026-12-03 利用者の決定）
 * mcp.loverhetoric.com の独自ドメインは WORLD ruler. の中継が持ち、/upbeater 以下をこの Hub へ渡す。渡すときにパスの頭（/upbeater）を外し、
 * ホスト名は mcp.loverhetoric.com のまま渡す（中継との取り決め）。
 *   /upbeater → /mcp、/upbeater/X → /X、/.well-known/oauth-* /upbeater → /.well-known/oauth-*
 * 外からこのホスト名で直接ここへ届くことは無いので、ホスト名だけで新アドレスの要求と見分ける。
 * 旧アドレス（upbeater.loverhetoric.com・workers.dev）はそのまま動かす（移行が終わるまで消さない）。
 */
export const MOUNT_HOST = "mcp.loverhetoric.com";
export const MOUNT_PATH = "/upbeater";
export const MOUNT_BASE = `https://${MOUNT_HOST}${MOUNT_PATH}`;

/** 中継を通って新アドレスで来た要求か */
export function isMounted(url: string): boolean {
  try {
    return new URL(url).host === MOUNT_HOST;
  } catch {
    return false;
  }
}

/** 外向きの URL の頭。新アドレスなら https://mcp.loverhetoric.com/upbeater、旧アドレスならその origin */
export function publicBase(url: string): string {
  const u = new URL(url);
  return u.host === MOUNT_HOST ? MOUNT_BASE : u.origin;
}

/** 外向きの URL の頭が新アドレスか（publicBase の結果で見分ける） */
export function isMountBase(base: string): boolean {
  return base === MOUNT_BASE;
}

/** 401 の時に知らせる、資源の案内の場所（RFC 9728。パスつきの資源は /.well-known/oauth-protected-resource/<パス>） */
export function resourceMetadataUrl(url: string): string {
  return isMounted(url) ? `https://${MOUNT_HOST}/.well-known/oauth-protected-resource${MOUNT_PATH}` : `${new URL(url).origin}/.well-known/oauth-protected-resource/mcp`;
}

const prefix = (p: string) => (p.startsWith("/") && !p.startsWith("//") && !p.startsWith(MOUNT_PATH + "/") && p !== MOUNT_PATH ? MOUNT_PATH + p : p);

/**
 * 新アドレスで返す答えの中の、頭が / の場所（転送先・画面のリンクと送信先・自動の移動）に /upbeater を付ける。
 * ブラウザから見たアドレスは /upbeater/〜 なので、付けないと中継の側（WORLD ruler.）へ行ってしまう。
 * Cookie の Path は、書く側（commons.ts）が /upbeater/oauth と書く（__Secure- の Cookie は Path を後から書き換えない）。
 */
export async function mountResponse(res: Response): Promise<Response> {
  const h = new Headers(res.headers);
  const loc = h.get("location");
  if (loc) h.set("location", prefix(loc));
  const type = h.get("content-type") ?? "";
  if (!type.includes("text/html") || res.status === 204 || res.status === 304) return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  const html = (await res.text())
    .replace(/\b(action|href|src)="\/(?!\/)/g, `$1="${MOUNT_PATH}/`)
    .replace(/(<meta http-equiv="refresh" content="\d+;url=)\/(?!\/)/gi, `$1${MOUNT_PATH}/`);
  h.delete("content-length");
  return new Response(html, { status: res.status, statusText: res.statusText, headers: h });
}
