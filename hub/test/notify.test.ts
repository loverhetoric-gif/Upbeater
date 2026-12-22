import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { apnsJwt, sendApns, type ApnsSend } from "../src/apns";
import { classifyWorkflow, enqueueDone, flushNotifyEvents, getNotifySettings, registerPushDevice, setNotifySettings, unregisterPushDevice } from "../src/notify";
import type { Env } from "../src/env";
import { claim, commit, finish, push, registerRepo, registerRunner, REPO, runCronAt, sha, webhook } from "./helpers";
import { connect, tool } from "./mcp-helpers";

const TOKEN = "ab".repeat(32);
const TOKEN2 = "cd".repeat(32);
const events = async () => (await env.DB.prepare("SELECT id, kind, repo_full_name, sent_at, attempts FROM notify_events ORDER BY created_at, id").all<{ id: string; kind: string; repo_full_name: string; sent_at: number | null; attempts: number }>()).results;
const merged = (n: number, repo = REPO) => ({ action: "closed", repository: { full_name: repo }, sender: { login: "bob" }, pull_request: { number: n, title: "機能を足す", merged: true, head: { sha: sha("h"), ref: "f" }, base: { ref: "main" } } });
const DEPLOY = `name: deploy-app\non: { push: { branches: [main] } }\njobs:\n  go:\n    runs-on: linux\n    steps: [{ run: make }]\n`;
const CI = `name: ci\non: { push: { branches: [main] } }\njobs:\n  go:\n    runs-on: linux\n    steps: [{ run: make }]\n`;
const ok = () => new Response("{}", { status: 200 });
const reply = (status: number, reason: string) => new Response(JSON.stringify({ reason }), { status });

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}
function recorder(respond: (c: Call) => Response = ok): { calls: Call[]; send: ApnsSend } {
  const calls: Call[] = [];
  return {
    calls,
    send: async (url, init) => {
      const c = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
      calls.push(c);
      return respond(c);
    },
  };
}
const device = (token = TOKEN, extra: Partial<Parameters<typeof registerPushDevice>[1]> = {}) =>
  registerPushDevice(env, { owner_id: "owner1", token, platform: "ios", bundle_id: "com.upbeater.upbeater", environment: "production", ...extra });

describe("完了通知（APNs）", () => {
  it("ワークフローの名前で公開と TestFlight を見分ける", () => {
    expect(classifyWorkflow(".upbeater/testflight.yml", "testflight")).toBe("testflight");
    expect(classifyWorkflow(".upbeater/Test-Flight.yml", "x")).toBe("testflight");
    expect(classifyWorkflow(".upbeater/testflight-settings.yml", "testflight-settings")).toBeNull(); // 設定の反映は送信ではない
    expect(classifyWorkflow(".upbeater/deploy-hub.yml", "deploy-hub")).toBe("deploy");
    expect(classifyWorkflow(".upbeater/ci.yml", "ci")).toBeNull();
  });

  it("設定が無いリポジトリは全部オン。変えた種類だけが変わる", async () => {
    expect(await getNotifySettings(env, "Acme/Widget")).toEqual({ merge: true, deploy: true, testflight: true });
    await setNotifySettings(env, "Acme/Widget", { deploy: false });
    expect(await getNotifySettings(env, "acme/widget")).toEqual({ merge: true, deploy: false, testflight: true });
  });

  it("認証キーから ES256 の JWT を作り、公開鍵で検証できる", async () => {
    const jwt = (await apnsJwt(env as Env))!;
    const [h, c, s] = jwt.split(".") as [string, string, string];
    const dec = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
    expect(JSON.parse(new TextDecoder().decode(dec(h)))).toEqual({ alg: "ES256", kid: "TESTKEY123" });
    expect(JSON.parse(new TextDecoder().decode(dec(c))).iss).toBe("TESTTEAM12");
    // 公開鍵を、同じ秘密鍵から取り出して検証する
    const der = Uint8Array.from(atob(env.APNS_KEY_P8!.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
    const priv = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const jwk = (await crypto.subtle.exportKey("jwk", priv)) as JsonWebKey;
    const pub = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, dec(s), new TextEncoder().encode(`${h}.${c}`))).toBe(true);
  });

  it("認証キーが無い・読めない時は JWT を作らず、何も送らない", async () => {
    expect(await apnsJwt({ ...env, APNS_KEY_P8: undefined } as Env)).toBeNull();
    expect(await apnsJwt({ ...env, APNS_KEY_P8: "これは鍵ではない" } as Env, 1)).toBeNull();
    const r = recorder();
    expect(await enqueueDone({ ...env, APNS_KEY_P8: undefined } as Env, { repo: REPO, kind: "merge", key: "pr1", title: "x" }, Date.now(), r.send)).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(await events()).toHaveLength(0);
  });

  it("登録した端末へ、APNs の形式で 1 回だけ送る（同じ出来事は増えない）", async () => {
    await device();
    const r = recorder();
    const now = Date.now();
    expect(await enqueueDone(env as Env, { repo: "Acme/Widget", kind: "merge", key: "pr7", title: "PR #7 機能を足す" }, now, r.send)).toBe(true);
    expect(await enqueueDone(env as Env, { repo: "acme/widget", kind: "merge", key: "pr7", title: "PR #7 機能を足す" }, now + 1, r.send)).toBe(false);
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0]!;
    expect(c.url).toBe(`https://apns.test/3/device/${TOKEN}`);
    expect(c.headers).toMatchObject({ "apns-topic": "com.upbeater.upbeater", "apns-push-type": "alert", "apns-priority": "10" });
    expect(c.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(c.headers["apns-collapse-id"]!.length).toBeLessThanOrEqual(64);
    expect(c.body.aps.alert).toEqual({ title: "マージが完了しました", body: "acme/widget・PR #7 機能を足す" });
    expect(c.body.upb).toEqual({ kind: "merge", repo: "acme/widget" });
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sent_at).toBe(now);
  });

  it("端末が複数でも全部に送る。Mac も同じ", async () => {
    await device();
    await device(TOKEN2, { platform: "macos", environment: "sandbox" });
    const r = recorder();
    await enqueueDone(env as Env, { repo: REPO, kind: "testflight", key: "r1", title: "testflight（実行 #1）" }, Date.now(), r.send);
    expect(r.calls.map((c) => c.url).sort()).toEqual([`https://apns.test/3/device/${TOKEN}`, `https://apns.test/3/device/${TOKEN2}`].sort());
  });

  it("オフにした種類・リポジトリは送らない（記録も作らない）", async () => {
    await device();
    await setNotifySettings(env, REPO, { merge: false });
    const r = recorder();
    expect(await enqueueDone(env as Env, { repo: REPO, kind: "merge", key: "pr9", title: "x" }, Date.now(), r.send)).toBe(false);
    expect(await enqueueDone(env as Env, { repo: REPO, kind: "deploy", key: "r2", title: "x" }, Date.now(), r.send)).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect((await events()).map((e) => e.kind)).toEqual(["deploy"]);
  });

  it("Apple が無効と返した端末は止め、次から送らない", async () => {
    await device();
    const r = recorder(() => reply(410, "Unregistered"));
    await enqueueDone(env as Env, { repo: REPO, kind: "merge", key: "pr1", title: "x" }, Date.now(), r.send);
    expect((await env.DB.prepare("SELECT disabled_at FROM push_devices WHERE token = ?").bind(TOKEN).first<{ disabled_at: number | null }>())!.disabled_at).not.toBeNull();
    await enqueueDone(env as Env, { repo: REPO, kind: "merge", key: "pr2", title: "x" }, Date.now(), r.send);
    expect(r.calls).toHaveLength(1);
    // 登録し直せば、また届く
    await device();
    await enqueueDone(env as Env, { repo: REPO, kind: "merge", key: "pr3", title: "x" }, Date.now(), r.send);
    expect(r.calls).toHaveLength(2);
  });

  it("送り損ねた通知は Cron で送り直し、届いたら止める。上限で諦める", async () => {
    await device();
    let up = false;
    const r = recorder(() => (up ? ok() : reply(503, "ServiceUnavailable")));
    const t0 = Date.now();
    await enqueueDone(env as Env, { repo: REPO, kind: "deploy", key: "r5", title: "x" }, t0, r.send);
    expect((await events())[0]).toMatchObject({ sent_at: null, attempts: 1 });
    expect(await flushNotifyEvents(env as Env, t0 + 60_000, r.send)).toBe(0); // 間隔が空くまで送らない
    up = true;
    expect(await flushNotifyEvents(env as Env, t0 + 6 * 60_000, r.send)).toBe(1);
    expect((await events())[0]!.sent_at).not.toBeNull();
    expect(await flushNotifyEvents(env as Env, t0 + 60 * 60_000, r.send)).toBe(0);
    // 上限
    up = false;
    await enqueueDone(env as Env, { repo: REPO, kind: "deploy", key: "r6", title: "y" }, t0, r.send);
    let t = t0;
    for (let i = 0; i < 8; i++) await flushNotifyEvents(env as Env, (t += 2 * 60 * 60_000), r.send);
    const last = (await events()).find((e) => e.id.endsWith("r6"))!;
    expect(last.sent_at).not.toBeNull();
    expect(last.attempts).toBe(6);
  });

  it("端末が無ければ何も送らず、記録だけして終える（登録前の出来事を後から送らない）", async () => {
    const r = recorder();
    await enqueueDone(env as Env, { repo: REPO, kind: "merge", key: "pr1", title: "x" }, Date.now(), r.send);
    expect(r.calls).toHaveLength(0);
    expect((await events())[0]!.sent_at).not.toBeNull();
  });

  it("端末の登録は同じトークンで増えない。解除できる", async () => {
    expect((await device()).changed).toBe(true);
    expect((await device()).changed).toBe(false);
    expect((await device(TOKEN, { environment: "sandbox" })).changed).toBe(true);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_devices").first<{ n: number }>())!.n).toBe(1);
    expect(await unregisterPushDevice(env, "someone-else", TOKEN)).toBe(false);
    expect(await unregisterPushDevice(env, "owner1", TOKEN)).toBe(true);
  });

  it("MCP の道具で端末を登録・解除し、設定を読み書きできる", async () => {
    const c = await connect();
    const bad = await tool(c.access, "register_push_device", { token: "xyz", platform: "ios", bundle_id: "com.upbeater.upbeater", environment: "production" });
    expect(bad).toMatchObject({ ok: false, code: "invalid_token" });
    const good = await tool(c.access, "register_push_device", { token: TOKEN, platform: "macos", bundle_id: "com.upbeater.upbeater", environment: "production" });
    expect(good).toMatchObject({ ok: true, registered: true, delivery_configured: true });
    expect(await tool(c.access, "unregister_push_device", { token: TOKEN })).toMatchObject({ ok: true, removed: true });
    expect(await tool(c.access, "get_notify_settings", { repo: "acme/new-one" })).toMatchObject({ ok: true, merge: true, deploy: true, testflight: true });
    expect(await tool(c.access, "set_notify_settings", { repo: "acme/new-one", testflight: false })).toMatchObject({ ok: true, merge: true, testflight: false });
  });

  it("マージの Webhook で 1 回だけ記録する（登録していないリポジトリも対象。再送でも増えない）", async () => {
    await webhook("pull_request", merged(7, "stranger/app"));
    await webhook("pull_request", merged(7, "stranger/app"), { delivery: "again" });
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "merge", repo_full_name: "stranger/app" });
  });

  it("マージされずに閉じた PR は通知しない。オフにした種類も通知しない", async () => {
    await webhook("pull_request", { ...merged(8), pull_request: { ...merged(8).pull_request, merged: false } });
    expect(await events()).toHaveLength(0);
    await setNotifySettings(env, REPO, { merge: false });
    await webhook("pull_request", merged(9));
    expect(await events()).toHaveLength(0);
  });

  it("公開のワークフローが成功した時だけ記録する（検査だけのワークフローは通知しない）", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await webhook("push", push(await commit("a", { ".upbeater/ci.yml": CI, ".upbeater/deploy-app.yml": DEPLOY })));
    for (let i = 0; i < 2; i++) await finish(t, (await claim(t)).body, "success");
    await runCronAt();
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("deploy");
  });

  it("失敗した公開は完了通知にせず、何で失敗したかを失敗の通知で知らせる", async () => {
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await webhook("push", push(await commit("b", { ".upbeater/deploy-app.yml": DEPLOY })));
    await finish(t, (await claim(t)).body, "failure");
    const rows = await events();
    expect(rows.map((r) => r.kind)).toEqual(["deploy_failed"]);
    const title = (await env.DB.prepare("SELECT title FROM notify_events").first<{ title: string }>())!.title;
    expect(title).toMatch(/原因を自動で特定できませんでした/);
  });

  it("見送りで終わった公開の実行（送り判定が「送らない」）は完了通知にしない。送った実行は通知する", async () => {
    const TF = `name: testflight\non: { push: { branches: [main] } }\njobs:\n  gate:\n    runs-on: linux\n    steps: [{ run: make }]\n  send:\n    needs: gate\n    if: needs.gate.result == 'success'\n    runs-on: linux\n    steps: [{ run: make }]\n`;
    await registerRepo();
    const t = await registerRunner(["linux"]);
    await webhook("push", push(await commit("c", { ".upbeater/testflight.yml": TF })));
    await finish(t, (await claim(t)).body, "skipped");
    await runCronAt();
    expect(await events()).toHaveLength(0);
    const runs = (await env.DB.prepare("SELECT status, conclusion FROM runs").all<{ status: string; conclusion: string }>()).results;
    expect(runs).toEqual([{ status: "completed", conclusion: "success" }]);
    await webhook("push", push(await commit("d", { ".upbeater/testflight.yml": TF })));
    await finish(t, (await claim(t)).body, "success");
    await finish(t, (await claim(t)).body, "success");
    await runCronAt();
    expect((await events()).map((e) => e.kind)).toEqual(["testflight"]);
  });

  it("sendApns：400 BadDeviceToken は無効、429・通信の失敗は送り直し", async () => {
    const d = { token: TOKEN, bundle_id: "com.upbeater.upbeater", environment: "production" };
    const m = { title: "t", body: "b", collapseId: "c", data: { kind: "merge", repo: "a/b" } };
    expect(await sendApns(env as Env, d, m, { send: async () => reply(400, "BadDeviceToken") })).toBe("invalid");
    expect(await sendApns(env as Env, d, m, { send: async () => reply(429, "TooManyRequests") })).toBe("retry");
    expect(await sendApns(env as Env, d, m, { send: async () => Promise.reject(new Error("net")) })).toBe("retry");
  });
});
