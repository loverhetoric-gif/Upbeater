/**
 * Mac のローカルの Hub の常駐と入れ替え（scripts/local-service.mjs）の試験。launchd は動かさず、版の置き方と戻し方・設定の中身を確かめる
 */
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cutoverReadiness, hubPlist, KEEP_VERSIONS, KEYCHAIN_NAMES, paths, REQUIRED_FOR_CUTOVER, restart, revert, stage, tunnelPlist, waitHealthy } from "../../scripts/local-service.mjs";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "upbeater-svc-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeDist(tag: string) {
  const d = join(tmp(), tag);
  mkdirSync(join(d, "bin"), { recursive: true });
  mkdirSync(join(d, "migrations"));
  writeFileSync(join(d, "bin", "hub-node.mjs"), `// ${tag}`);
  return d;
}

describe("Hub の版の入れ替えと戻し", () => {
  it("新しい版を current に、今までの版を previous にし、古い版は 2 つを超えて残さない", () => {
    const p = paths(tmp());
    const a = stage(p, fakeDist("a"), "1");
    expect(a.before).toBeUndefined();
    stage(p, fakeDist("b"), "2");
    stage(p, fakeDist("c"), "3");
    expect(readlinkSync(p.current)).toBe(join(p.versions, "3"));
    expect(readlinkSync(p.previous)).toBe(join(p.versions, "2"));
    expect(readdirSync(p.versions).sort()).toEqual(["2", "3"]);
    expect(KEEP_VERSIONS).toBe(2);
  });

  it("答えない版は直前の版に戻せる。直前の版が無ければ戻さない", () => {
    const p = paths(tmp());
    stage(p, fakeDist("a"), "1");
    expect(revert(p)).toBe(false);
    stage(p, fakeDist("b"), "2");
    expect(revert(p)).toBe(true);
    expect(readlinkSync(p.current)).toBe(join(p.versions, "1"));
  });

  it("組み立てていない場所からは入れない", () => {
    const p = paths(tmp());
    expect(() => stage(p, tmp(), "1")).toThrow(/組み立てた Hub がありません/);
    expect(existsSync(p.current)).toBe(false);
  });

  it("launchd の設定に秘密情報を書かず、Tunnel のトークンはキーチェーンから起動時に読む", () => {
    const p = paths("/Users/x");
    const hub = hubPlist(p, { node: "/usr/local/bin/node", port: 8790 });
    expect(hub).toContain("<key>KeepAlive</key><true/>");
    expect(hub).toContain("UPBEATER_HUB_MAIN");
    expect(hub).toContain("Application Support/Upbeater/hub-app/current/bin/hub-node.mjs");
    expect(hub).not.toMatch(/SECRET|TOKEN|PRIVATE_KEY/);
    // 再配達は切り替えの後（--redeliver on）だけ
    expect(hub).not.toContain("UPBEATER_HUB_REDELIVER");
    expect(hubPlist(p, { redeliver: true })).toContain("<key>UPBEATER_HUB_REDELIVER</key><string>1</string>");
    const tunnel = tunnelPlist(p);
    expect(tunnel).toContain("find-generic-password -s upbeater-hub -a TUNNEL_TOKEN -w");
    expect(tunnel).toContain("tunnel --no-autoupdate run");
  });

  it("決めた時間の内に /healthz に答えなければ false", async () => {
    expect(await waitHealthy(1, 1500, async () => new Response("", { status: 503 }))).toBe(false);
    expect(await waitHealthy(1, 1500, async () => new Response("{}", { status: 200 }))).toBe(true);
  });
});

describe("切り替えの前の確かめ（check）", () => {
  const all = { localOk: true, publicOk: true, hubLoaded: true, tunnelLoaded: true };

  it("Hub が読む秘密情報の名前は server.ts の SECRET_NAMES と同じ（と Tunnel のトークン）", async () => {
    const { SECRET_NAMES } = await import("../../src/platform/node/server");
    expect(KEYCHAIN_NAMES).toEqual([...SECRET_NAMES, "TUNNEL_TOKEN"]);
    for (const n of REQUIRED_FOR_CUTOVER) expect(KEYCHAIN_NAMES).toContain(n);
  });

  it("すべてそろえば準備ができている", () => {
    const r = cutoverReadiness({ ...all, has: () => true });
    expect(r).toMatchObject({ ready: true, missing: [], problems: [], notices: [] });
  });

  it("GitHub App の秘密鍵が無ければ準備がまだ（名前だけを出す）", () => {
    const r = cutoverReadiness({ ...all, has: (n: string) => n !== "GITHUB_APP_PRIVATE_KEY" });
    expect(r.ready).toBe(false);
    expect(r.problems.join("")).toContain("GITHUB_APP_PRIVATE_KEY");
  });

  it("APNs・GCP が無いだけなら準備はできていて、注意として知らせる", () => {
    const optional = new Set(["APNS_KEY_P8", "APNS_KEY_ID", "APNS_TEAM_ID", "GCP_SERVICE_ACCOUNT_KEY"]);
    const r = cutoverReadiness({ ...all, has: (n: string) => !optional.has(n) });
    expect(r.ready).toBe(true);
    expect(r.notices).toHaveLength(4);
  });

  it("Tunnel 越しの /healthz が答えない・確かめていない・常駐していない時は準備がまだ", () => {
    expect(cutoverReadiness({ ...all, has: () => true, publicOk: false }).ready).toBe(false);
    expect(cutoverReadiness({ ...all, has: () => true, tunnelLoaded: false }).ready).toBe(false);
    expect(cutoverReadiness({ ...all, has: () => true, localOk: false }).ready).toBe(false);
    expect(cutoverReadiness({ ...all, has: () => true, publicOk: undefined }).ready).toBe(false);
  });
});

describe("常駐の起動し直し", () => {
  it("plist を変えた時は外して登録し直す（kickstart では環境変数が読み直されない）", () => {
    const calls: string[] = [];
    restart("com.upbeater.hub", "/x.plist", true, (...a: string[]) => (calls.push(a[0] ?? ""), ""));
    expect(calls).toEqual(["bootout", "bootstrap"]);
  });

  it("plist が同じ時は kickstart で起動し直し、未登録なら登録する", () => {
    const calls: string[] = [];
    restart("com.upbeater.hub", "/x.plist", false, (...a: string[]) => (calls.push(a[0] ?? ""), ""));
    expect(calls).toEqual(["kickstart"]);
    const calls2: string[] = [];
    restart("com.upbeater.hub", "/x.plist", false, (...a: string[]) => {
      calls2.push(a[0] ?? "");
      if (a[0] === "kickstart") throw new Error("未登録");
      return "";
    });
    expect(calls2).toEqual(["kickstart", "bootstrap"]);
  });
});
