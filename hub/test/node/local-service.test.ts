/**
 * Mac のローカルの Hub の常駐と入れ替え（scripts/local-service.mjs）の試験。launchd は動かさず、版の置き方と戻し方・設定の中身を確かめる
 */
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubPlist, KEEP_VERSIONS, paths, revert, stage, tunnelPlist, waitHealthy } from "../../scripts/local-service.mjs";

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
