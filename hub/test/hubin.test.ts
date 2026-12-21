import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptedHost, allowedRun, handleHubIn, RUN_FORMAT, type RunAllow } from "../src/hubin";
import worker from "../src/index";
import { signEnvelope, verifyEnvelopeSig } from "../src/hubout";
import type { Env } from "../src/env";
import { mock, registerRepo, REPO, runs } from "./helpers";

// テスト専用の使い捨ての署名鍵（32 バイトの base64url）
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const wired = (): Env => ({ ...env, HUB_KEY_LOVERHETORIC: KEY }) as Env;
const MANUAL = `on: { manual: { inputs: { mode: { default: status } } } }\njobs:\n  u:\n    runs-on: linux\n    steps: [{ run: echo hi }]\n`;
const ALLOW: RunAllow[] = [{ by: "worldrulers", repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: ["update"] } }];
let n = 0;

async function envelope(b: Record<string, unknown>, over: Record<string, unknown> = {}, key = KEY) {
  const e: Record<string, unknown> = { v: 1, l: "api", f: RUN_FORMAT, id: `test-${Date.now()}-${n++}`, co: "loverhetoric", by: "worldrulers", at: Date.now(), c: 1, b, ...over };
  return { ...e, sig: await signEnvelope(key, e) };
}
const post = (body: unknown, host = "upbeater.internal") =>
  new Request(`https://${host}/hub`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("LOVE connect HUB の受け口（api.upbeater.run.request）", () => {
  it("許可リストの組み合わせだけを通す（呼び手・リポジトリ・workflow・inputs の値）", () => {
    const b = { repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "update" } };
    expect(allowedRun("worldrulers", b, ALLOW)).not.toBeNull();
    expect(allowedRun("worldrulers", { ...b, repo: REPO.split("/")[1] }, ALLOW)).not.toBeNull();
    expect(allowedRun("heavyworker", b, ALLOW)).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { mode: "rollback" } }, ALLOW)).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { mode: "update", extra: "x" } }, ALLOW)).toBeNull();
    expect(allowedRun("worldrulers", { ...b, workflow: ".upbeater/deploy.yml" }, ALLOW)).toBeNull();
    expect(allowedRun("worldrulers", { ...b, repo: "other/widget" }, ALLOW)).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { mode: "update", constructor: "x" } }, ALLOW)).toBeNull();
  });

  it("本番の許可リストは WORLD ruler. の部品の入れ替え（mode: update）だけ", () => {
    const b = { repo: "WORLD-rulers.", workflow: ".upbeater/commons-component-update.yml", inputs: { mode: "update" } };
    expect(allowedRun("worldrulers", b)).not.toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { mode: "rollback" } })).toBeNull();
  });

  it("本番の許可リストの常駐の再起動は、WORLD ruler. 本体（target: worldrulers）と force の true／false だけ", () => {
    const b = { repo: "WORLD-rulers.", workflow: ".upbeater/resident-restart.yml", inputs: { target: "worldrulers", force: "false" } };
    expect(allowedRun("worldrulers", b)).not.toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "worldrulers", force: "true" } })).not.toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "jp.heavyworker.agent", force: "false" } })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "com.upbeater.runner", force: "true" } })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "worldrulers", force: "yes" } })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "worldrulers", force: "false", mode: "update" } })).toBeNull();
    expect(allowedRun("heavyworker", b)).toBeNull();
  });

  it("本番の許可リストの Mac アプリの入れ直しは、install の target: mac だけ（target を省いた・iPhone を含む頼みは断る）", () => {
    const b = { repo: "WORLD-rulers.", workflow: ".upbeater/install.yml", inputs: { target: "mac" } };
    expect(allowedRun("worldrulers", b)).not.toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: {} })).toBeNull();
    expect(allowedRun("worldrulers", { repo: b.repo, workflow: b.workflow })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "iphone" } })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "" } })).toBeNull();
    expect(allowedRun("worldrulers", { ...b, inputs: { target: "mac", mode: "update" } })).toBeNull();
    expect(allowedRun("heavyworker", b)).toBeNull();
  });

  it("MCP の共通アドレス（mcp.loverhetoric.com の /upbeater/〜 の転送）では受けない", async () => {
    const r = await handleHubIn(post(await envelope({}), "mcp.loverhetoric.com"), wired(), ALLOW);
    expect(r.status).toBe(404);
    // 入口（index.ts）を通しても、共通アドレスの /hub は MCP と OAuth の道に無いので 404
    const via = await worker.fetch(post(await envelope({}), "mcp.loverhetoric.com"), wired());
    expect(via.status).toBe(404);
  });

  it("Mac の Hub の Tunnel の公開のホスト名でも、署名の合う許可された依頼を受ける（入口 index.ts から）", async () => {
    await registerRepo();
    await mock("seed", { repo: REPO, branch: "main", files: { ".upbeater/update.yml": MANUAL } });
    // 本番の許可リストは world-rulers. 宛てなので、入口の試験では署名と許可リストの断りまでを確かめる
    const refused = await worker.fetch(post(await envelope({ repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "update" } }), "upbeater-local.loverhetoric.com"), wired());
    expect(refused.status).toBe(403);
    const unsigned = await worker.fetch(post({ v: 1 }, "upbeater-local.loverhetoric.com"), wired());
    expect(unsigned.status).toBe(400);
    const ok = await handleHubIn(post(await envelope({ repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "update" } }), "upbeater-local.loverhetoric.com"), wired(), ALLOW);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).env.b.code).toBe("started");
  });

  it("HUB_IN_HOSTS に無いホスト名（旧アドレス・workers.dev）では受けない", async () => {
    expect(acceptedHost("upbeater.internal", undefined)).toBe(true);
    expect(acceptedHost("upbeater-local.loverhetoric.com", "a.example, Upbeater-Local.loverhetoric.com")).toBe(true);
    expect(acceptedHost("upbeater-local.loverhetoric.com", undefined)).toBe(false);
    expect(acceptedHost("", ",")).toBe(false);
    for (const host of ["upbeater.loverhetoric.com", "upbeater-hub.example.workers.dev"]) {
      const r = await worker.fetch(post(await envelope({}), host), wired());
      expect(r.status).toBe(404);
    }
  });

  it("大きさの申告が無い（chunked）大きな本文も、読みながら数えて断る", async () => {
    const big = new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(8 * 1024) }));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(big.slice(0, 3000));
        c.enqueue(big.slice(3000));
        c.close();
      },
    });
    const req = new Request("https://upbeater.internal/hub", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    const r = await handleHubIn(req, wired(), ALLOW);
    expect(r.status).toBe(413);
  });

  it("署名が無い・違う封筒を断る", async () => {
    const e = await envelope({ repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "update" } });
    const { sig: _s, ...unsigned } = e;
    expect((await handleHubIn(post(unsigned), wired(), ALLOW)).status).toBe(401);
    const other = btoa(String.fromCharCode(...new Uint8Array(32).fill(3))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await handleHubIn(post(await envelope({}, {}, other)), wired(), ALLOW)).status).toBe(401);
  });

  it("許可リストの外は 403 で断り、実行を作らない", async () => {
    await registerRepo();
    const r = await handleHubIn(post(await envelope({ repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "rollback" } })), wired(), ALLOW);
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe("NOT_ALLOWED");
    expect(await runs()).toHaveLength(0);
  });

  it("許可された依頼で手動実行を起こし、署名した返事を返す。同じ番号は 2 回起こさない", async () => {
    await registerRepo();
    await mock("seed", { repo: REPO, branch: "main", files: { ".upbeater/update.yml": MANUAL } });
    const e = await envelope({ repo: REPO, workflow: ".upbeater/update.yml", inputs: { mode: "update" } });
    const r = await handleHubIn(post(e), wired(), ALLOW);
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.ok).toBe(true);
    expect(j.env).toMatchObject({ by: "upbeater", f: RUN_FORMAT, co: "loverhetoric", b: { code: "started" } });
    expect(await verifyEnvelopeSig(KEY, j.env)).toBe(true);
    expect(await runs()).toHaveLength(1);
    const again = await handleHubIn(post(e), wired(), ALLOW);
    expect(again.status).toBe(409);
    expect(await runs()).toHaveLength(1);
  });
});
