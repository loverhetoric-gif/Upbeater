/**
 * アプリ（リポジトリ）のアイコン：管理アプリの一覧で、頭文字の代わりに各アプリ自身のアイコンを出すため
 * - GET /v1/console/icon?repo=owner/name（接続用トークンで認証。利用者の登録済みリポジトリだけ）
 * - 探す順：
 *   1. 台帳（APP_ICON_REGISTRY に「owner/repo:path」で指定した JSON。apps[].repo と apps[].icon を読む）
 *   2. リポジトリの .upbeater/icon.png
 *   3. リポジトリの中のアプリアイコン（AppIcon.appiconset の 1024px、Android の ic_launcher など）を自動で探す
 * - GitHub への問い合わせは GitHub App のトークンで行い、結果は Cache API に置く
 *   （アイコン 7 日・見つからない 1 時間・台帳 6 時間）。定期的な問い合わせはしない
 * - 本体は特定のアプリに依存しない。台帳の場所は設定（wrangler の vars）で決める
 */
import type { Env } from "./env";
import { createGitHubTokenProvider, githubFetch, parseRepo, type GitHubTokenProvider, type RepoRef } from "./github";
import { HttpError } from "./http";
import { authenticateMcp } from "./oauth";

export const ICON_LIMITS = {
  /** アイコンを置いておく時間 */
  hitSeconds: 7 * 24 * 3600,
  /** 見つからなかった時に問い合わせ直さない時間 */
  missSeconds: 3600,
  /** 台帳を読み直す間隔 */
  registrySeconds: 6 * 3600,
  /** 受け付ける画像の大きさの上限 */
  maxBytes: 2 * 1024 * 1024,
} as const;

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const CACHE_BASE = "https://upbeater-icons.internal/";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** 台帳の指定「owner/repo:path」を読む。形が違えば null */
export function parseRegistrySpec(spec: string | undefined): { repo: RepoRef; path: string } | null {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(.+)$/.exec((spec ?? "").trim());
  if (!m) return null;
  return { repo: parseRepo(m[1]!), path: m[2]!.replace(/^\/+/, "") };
}

/** 照合用のリポジトリ名：大文字小文字と末尾のピリオドの違いを同じとみなす（改名で末尾にピリオドが付いたリポジトリがあるため） */
export function repoKey(fullName: string): string {
  return fullName.trim().toLowerCase().replace(/\.+$/, "");
}

/** アプリの正式な名前（リポジトリの照合用の名前 → 台帳の apps[].name） */
export type AppNames = Map<string, string>;

export function registryNames(doc: unknown): AppNames {
  const out: AppNames = new Map();
  const apps = (doc as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(apps)) return out;
  for (const a of apps as { repo?: unknown; name?: unknown }[]) {
    if (typeof a?.repo === "string" && typeof a.name === "string" && a.name.trim() && !out.has(repoKey(a.repo))) out.set(repoKey(a.repo), a.name.trim());
  }
  return out;
}

/** 台帳に無いリポジトリは、リポジトリの名前をそのまま使う */
export const appName = (names: AppNames, fullName: string): string => names.get(repoKey(fullName)) ?? fullName.split("/").pop() ?? fullName;

let namesMemo: { at: number; ttl: number; names: AppNames } | null = null;
/** 名前の台帳。読めた時は 6 時間、読めない時は 1 時間、問い合わせ直さない */
export async function loadAppNames(env: Env, now = Date.now()): Promise<AppNames> {
  if (!env.APP_ICON_REGISTRY) return new Map();
  if (namesMemo && now - namesMemo.at < namesMemo.ttl) return namesMemo.names;
  const doc = await createIconSource(env).registryDoc().catch(() => null);
  const names = registryNames(doc);
  // 一度読めた名前は、次に読めなくても残す
  const keep = names.size === 0 && namesMemo ? namesMemo.names : names;
  namesMemo = { at: now, ttl: (names.size ? ICON_LIMITS.registrySeconds : ICON_LIMITS.missSeconds) * 1000, names: keep };
  return keep;
}

/** 台帳の JSON から「リポジトリ（照合用の名前）→ アイコンのパス」を作る */
export function registryIcons(doc: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const apps = (doc as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(apps)) return out;
  for (const a of apps) {
    const repo = (a as { repo?: unknown })?.repo;
    const icon = (a as { icon?: unknown })?.icon;
    if (typeof repo === "string" && typeof icon === "string" && REPO_RE.test(repo) && icon.trim() && !out.has(repoKey(repo))) {
      out.set(repoKey(repo), icon.trim().replace(/^\/+/, ""));
    }
  }
  return out;
}

/**
 * リポジトリのファイル一覧からアプリアイコンらしい画像を選ぶ（無ければ null）。
 * 優先：.upbeater/icon.png → AppIcon.appiconset の 1024px → AppIcon.appiconset の最大 → Android の ic_launcher（最大の密度）→ 直下・assets の icon.png
 */
export function pickIconPath(paths: string[]): string | null {
  const png = paths.filter((p) => /\.(png|jpe?g)$/i.test(p) && !/(^|\/)(node_modules|build|\.dart_tool|Pods|DerivedData)\//.test(p));
  const exact = png.find((p) => p === ".upbeater/icon.png");
  if (exact) return exact;
  const appicon = png.filter((p) => /AppIcon[^/]*\.appiconset\//.test(p));
  const size = (p: string) => {
    const name = p.split("/").pop() ?? "";
    const nums = [...name.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const scale = /@(\d)x/.exec(name);
    const big = nums.filter((n) => n >= 16);
    const base = big.length ? Math.max(...big) : 0;
    return base * (scale ? Number(scale[1]) : 1);
  };
  // iOS（iPhone）の物を Mac の物より先に
  const rank = (p: string) => (/\bios\//i.test(p) ? 0 : /\bmacos\//i.test(p) ? 1 : 2);
  const sorted = [...appicon].sort((a, b) => size(b) - size(a) || rank(a) - rank(b) || a.length - b.length);
  if (sorted.length && size(sorted[0]!) >= 512) return sorted[0]!;
  const densities = ["xxxhdpi", "xxhdpi", "xhdpi", "hdpi", "mdpi"];
  for (const d of densities) {
    const hit = png.find((p) => new RegExp(`mipmap-${d}/ic_launcher\\.png$`).test(p));
    if (hit) return hit;
  }
  if (sorted.length) return sorted[0]!;
  const plain = png.find((p) => /^(assets\/|images\/|public\/)?(icon|app-icon|app_icon|logo)\.png$/i.test(p));
  return plain ?? null;
}

const enc = (s: string) => encodeURIComponent(s);
const segs = (p: string) => p.split("/").map(enc).join("/");

export interface IconSourceDeps {
  fetch: FetchLike;
  apiBase: string;
  tokens: GitHubTokenProvider;
  registry: { repo: RepoRef; path: string } | null;
  cache: Cache | null;
}

/** GitHub と Cache API からアイコンを取り出す */
export class IconSource {
  constructor(private readonly d: IconSourceDeps) {}

  private async gh(repo: RepoRef, path: string, accept: string): Promise<Response | null> {
    const token = await this.d.tokens.getToken(repo);
    const headers: Record<string, string> = { accept, "user-agent": "upbeater-hub", "x-github-api-version": "2022-11-28" };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await this.d.fetch(`${this.d.apiBase}${path}`, { headers });
    return res.ok ? res : null;
  }

  private async cached(key: string): Promise<Response | undefined> {
    return this.d.cache ? this.d.cache.match(CACHE_BASE + key) : undefined;
  }

  private async put(key: string, res: Response): Promise<void> {
    if (this.d.cache) await this.d.cache.put(CACHE_BASE + key, res);
  }

  /** 台帳（6 時間置く） */
  async registryMap(): Promise<Map<string, string>> {
    return registryIcons(await this.registryDoc());
  }

  async registryDoc(): Promise<unknown> {
    const reg = this.d.registry;
    if (!reg) return null;
    const key = "registry";
    const hit = await this.cached(key);
    if (hit) return hit.json().catch(() => null);
    let doc: unknown = null;
    try {
      const res = await this.gh(reg.repo, `/repos/${enc(reg.repo.owner)}/${enc(reg.repo.name)}/contents/${segs(reg.path)}`, "application/vnd.github.raw+json");
      if (res) doc = await res.json().catch(() => null);
    } catch {
      doc = null;
    }
    // 読めなかった時も短く置き、連続で問い合わせない
    const ttl = doc ? ICON_LIMITS.registrySeconds : ICON_LIMITS.missSeconds;
    await this.put(key, new Response(JSON.stringify(doc ?? {}), { headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` } }));
    return doc;
  }

  /** リポジトリのファイル一覧（既定ブランチ） */
  private async listPaths(repo: RepoRef): Promise<string[]> {
    const res = await this.gh(repo, `/repos/${enc(repo.owner)}/${enc(repo.name)}/git/trees/HEAD?recursive=1`, "application/vnd.github+json");
    if (!res) return [];
    const body = (await res.json().catch(() => null)) as { tree?: { path?: string; type?: string }[] } | null;
    return (body?.tree ?? []).filter((t) => t.type === "blob" && typeof t.path === "string").map((t) => t.path!);
  }

  private async raw(repo: RepoRef, path: string): Promise<{ type: string; bytes: ArrayBuffer } | null> {
    const res = await this.gh(repo, `/repos/${enc(repo.owner)}/${enc(repo.name)}/contents/${segs(path)}`, "application/vnd.github.raw+json");
    if (!res) return null;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > ICON_LIMITS.maxBytes) return null;
    const head = new Uint8Array(bytes.slice(0, 4));
    const type = head[0] === 0x89 && head[1] === 0x50 ? "image/png" : head[0] === 0xff && head[1] === 0xd8 ? "image/jpeg" : null;
    return type ? { type, bytes } : null;
  }

  /** アイコンの画像。無ければ null（どちらの結果も Cache API に置く） */
  async icon(fullName: string): Promise<{ type: string; bytes: ArrayBuffer } | null> {
    const lower = fullName.toLowerCase();
    const key = `icon/${lower}`;
    const hit = await this.cached(key);
    if (hit) {
      if (hit.status === 204) return null;
      return { type: hit.headers.get("content-type") ?? "image/png", bytes: await hit.arrayBuffer() };
    }
    const repo = parseRepo(fullName);
    let found: { type: string; bytes: ArrayBuffer } | null = null;
    try {
      const fromRegistry = (await this.registryMap()).get(repoKey(fullName));
      if (fromRegistry) found = await this.raw(repo, fromRegistry);
      if (!found) {
        const path = pickIconPath(await this.listPaths(repo));
        if (path) found = await this.raw(repo, path);
      }
    } catch {
      found = null;
    }
    if (found) {
      await this.put(key, new Response(found.bytes.slice(0), { headers: { "content-type": found.type, "cache-control": `max-age=${ICON_LIMITS.hitSeconds}` } }));
    } else {
      await this.put(key, new Response(null, { status: 204, headers: { "cache-control": `max-age=${ICON_LIMITS.missSeconds}` } }));
    }
    return found;
  }
}

function defaultCache(): Cache | null {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

export function createIconSource(env: Env): IconSource {
  return new IconSource({
    fetch: githubFetch(env),
    apiBase: env.GITHUB_API_BASE || "https://api.github.com",
    tokens: createGitHubTokenProvider(env),
    registry: parseRegistrySpec(env.APP_ICON_REGISTRY),
    cache: defaultCache(),
  });
}

/** GET /v1/console/icon?repo=owner/name */
export async function handleConsoleIcon(req: Request, env: Env, source: IconSource = createIconSource(env)): Promise<Response> {
  const owner = await authenticateMcp(req, env);
  const repo = new URL(req.url).searchParams.get("repo") ?? "";
  if (!REPO_RE.test(repo)) throw new HttpError(400, "invalid_repo", "repo は owner/name の形で指定してください");
  const row = await env.DB.prepare("SELECT 1 AS ok FROM repos WHERE owner_id = ? AND lower(full_name) = ?").bind(owner, repo.toLowerCase()).first<{ ok: number }>();
  if (!row) throw new HttpError(404, "repo_not_found", "登録されていないリポジトリです");
  const icon = await source.icon(repo);
  if (!icon) return new Response(null, { status: 204, headers: { "cache-control": "private, max-age=3600" } });
  return new Response(icon.bytes, { status: 200, headers: { "content-type": icon.type, "cache-control": "private, max-age=604800" } });
}
