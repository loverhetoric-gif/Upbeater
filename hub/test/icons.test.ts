import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { handleConsoleIcon, IconSource, parseRegistrySpec, pickIconPath, registryIcons, repoKey } from "../src/icons";
import { errorResponse } from "../src/http";
import { OWNER, ORIGIN, REPO, registerRepo } from "./helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Cache API の代わり（Map） */
function memCache() {
  const m = new Map<string, Response>();
  return {
    m,
    cache: {
      async match(k: string) {
        const r = m.get(k);
        return r ? r.clone() : undefined;
      },
      async put(k: string, r: Response) {
        m.set(k, r.clone());
      },
    } as unknown as Cache,
  };
}

/** 模擬 GitHub：path → 応答。呼ばれた回数も数える */
function fakeGitHub(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetch = async (url: string) => {
    const p = url.replace("https://api.test", "");
    calls.push(p);
    const r = routes[p];
    return r ? r() : new Response("not found", { status: 404 });
  };
  return { calls, fetch };
}

const tree = (paths: string[]) => () => new Response(JSON.stringify({ tree: paths.map((path) => ({ path, type: "blob" })) }), { headers: { "content-type": "application/json" } });
const png = () => new Response(PNG.slice(0));

function source(routes: Record<string, () => Response>, registry = "") {
  const gh = fakeGitHub(routes);
  const c = memCache();
  const s = new IconSource({ fetch: gh.fetch, apiBase: "https://api.test", tokens: { getToken: async () => "t" }, registry: parseRegistrySpec(registry), cache: c.cache });
  return { s, gh, c };
}

describe("アプリのアイコンの選び方", () => {
  it("AppIcon の 1024px を選び、iOS を Mac より先にする", () => {
    expect(
      pickIconPath([
        "app/macos/Runner/Assets.xcassets/AppIcon.appiconset/app_icon_1024.png",
        "app/ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-App-20x20@1x.png",
        "app/ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-App-1024x1024@1x.png",
        "app/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
      ]),
    ).toBe("app/ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-App-1024x1024@1x.png");
  });
  it(".upbeater/icon.png があれば最優先", () => {
    expect(pickIconPath(["ios/AppIcon.appiconset/icon-1024.png", ".upbeater/icon.png"])).toBe(".upbeater/icon.png");
  });
  it("Android だけなら最大の密度の ic_launcher", () => {
    expect(pickIconPath(["android/app/src/main/res/mipmap-hdpi/ic_launcher.png", "android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png"])).toBe("android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png");
  });
  it("アイコンらしい物が無ければ null", () => {
    expect(pickIconPath(["README.md", "docs/screen.png"])).toBeNull();
  });
  it("台帳から repo → パスを作る（大文字小文字を区別しない）", () => {
    const m = registryIcons({ apps: [{ repo: "Acme/Widget", icon: "/ios/icon.png" }, { repo: "x", icon: "y" }, { repo: "a/b" }] });
    expect([...m.entries()]).toEqual([["acme/widget", "ios/icon.png"]]);
  });
  it("末尾のピリオドの違いも同じリポジトリとみなす", () => {
    const m = registryIcons({ apps: [{ repo: "acme/ChottoMatte", icon: "icon.png" }] });
    expect(m.get(repoKey("acme/chottomatte."))).toBe("icon.png");
  });
});

describe("アイコンの取得と置き場所", () => {
  it("台帳のパスを使い、2 回目は GitHub に問い合わせない", async () => {
    const { s, gh } = source(
      {
        "/repos/reg/studio/contents/registry/apps.json": () => new Response(JSON.stringify({ apps: [{ repo: "acme/widget", icon: "ios/icon.png" }] })),
        "/repos/acme/widget/contents/ios/icon.png": png,
      },
      "reg/studio:registry/apps.json",
    );
    const a = await s.icon("acme/widget");
    expect(a?.type).toBe("image/png");
    expect(new Uint8Array(a!.bytes)).toEqual(PNG);
    const n = gh.calls.length;
    const b = await s.icon("Acme/Widget");
    expect(b?.type).toBe("image/png");
    expect(gh.calls.length).toBe(n);
  });

  it("台帳に無ければリポジトリの中を探す", async () => {
    const { s, gh } = source({
      "/repos/acme/widget/git/trees/HEAD?recursive=1": tree(["app/ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-App-1024x1024@1x.png"]),
      "/repos/acme/widget/contents/app/ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-App-1024x1024%401x.png": png,
    });
    const a = await s.icon("acme/widget");
    expect(a?.type).toBe("image/png");
    expect(gh.calls.some((c) => c.includes("git/trees"))).toBe(true);
  });

  it("見つからない時は null を覚え、すぐには問い合わせ直さない", async () => {
    const { s, gh } = source({ "/repos/acme/widget/git/trees/HEAD?recursive=1": tree(["README.md"]) });
    expect(await s.icon("acme/widget")).toBeNull();
    const n = gh.calls.length;
    expect(await s.icon("acme/widget")).toBeNull();
    expect(gh.calls.length).toBe(n);
  });

  it("画像でない中身は受け取らない", async () => {
    const { s } = source({
      "/repos/acme/widget/git/trees/HEAD?recursive=1": tree([".upbeater/icon.png"]),
      "/repos/acme/widget/contents/.upbeater/icon.png": () => new Response("<html>"),
    });
    expect(await s.icon("acme/widget")).toBeNull();
  });
});

describe("GET /v1/console/icon", () => {
  async function consoleToken() {
    const token = "upb_m_icontest" + Math.random().toString(36).slice(2);
    await env.DB.prepare("INSERT INTO mcp_tokens (token_hash, owner_id, name, created_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(token), OWNER, "console-app", Date.now()).run();
    return token;
  }
  const fixed = { icon: async () => ({ type: "image/png", bytes: PNG.slice(0).buffer }) } as unknown as IconSource;
  const call = async (token: string | null, repo: string, src: IconSource = fixed) => {
    const req = new Request(`${ORIGIN}/v1/console/icon?repo=${encodeURIComponent(repo)}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    try {
      return await handleConsoleIcon(req, env, src);
    } catch (e) {
      return errorResponse(e);
    }
  };

  it("登録済みのリポジトリのアイコンを返す", async () => {
    await registerRepo();
    const r = await call(await consoleToken(), REPO);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
  });

  it("認証が無いと断る", async () => {
    expect((await call(null, REPO)).status).toBe(401);
  });

  it("登録されていないリポジトリは返さない", async () => {
    expect((await call(await consoleToken(), "other/repo")).status).toBe(404);
  });

  it("アイコンが無ければ 204", async () => {
    await registerRepo();
    const none = { icon: async () => null } as unknown as IconSource;
    expect((await call(await consoleToken(), REPO, none)).status).toBe(204);
  });
});
