import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { appKey, effectiveWait, planPatch, validateWait, WAIT_DEFAULTS, type WaitSettings } from "../src/testflight-settings";
import { connect, mockCall, tool } from "./mcp-helpers";

const empty: WaitSettings = { default: { ...WAIT_DEFAULTS }, apps: {}, updated_at: null, applied_run: null };
const TF = `name: testflight
on:
  schedule: ["*/10 * * * *"]
  manual: {}
jobs:
  gate:
    runs-on: macos
    steps:
      - run: echo 判定
`;
const SETTINGS = `name: testflight-settings
on:
  manual:
    inputs:
      settings: {}
jobs:
  apply:
    runs-on: macos
    steps:
      - run: echo 反映
`;

describe("TestFlight の待ち時間の設定", () => {
  it("既定は実測から出した値（静けさ 20 分・最長 60 分）", () => {
    expect(WAIT_DEFAULTS).toEqual({ quiet_minutes: 20, max_wait_minutes: 60 });
  });

  it("範囲の検査（Mac の送り判定と同じ）", () => {
    expect(validateWait({ quiet_minutes: 0, max_wait_minutes: 10 })).toBeNull();
    expect(validateWait({ quiet_minutes: 240, max_wait_minutes: 1440 })).toBeNull();
    expect(validateWait({ quiet_minutes: 241, max_wait_minutes: 1440 })).toMatch(/静けさ/);
    expect(validateWait({ quiet_minutes: 0, max_wait_minutes: 9 })).toMatch(/最長/);
    expect(validateWait({ quiet_minutes: 0, max_wait_minutes: 1441 })).toMatch(/最長/);
    expect(validateWait({ quiet_minutes: 30, max_wait_minutes: 20 })).toMatch(/以上/);
    expect(validateWait({ quiet_minutes: 1.5, max_wait_minutes: 20 })).toMatch(/整数/);
  });

  it("アプリごとの上書きは登録名を小文字にそろえ、null で外す", () => {
    const p = planPatch(empty, { apps: { "WORLD-rulers.": { quiet_minutes: 0, max_wait_minutes: 30 } } });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.patch.apps).toEqual({ "world-rulers.": { quiet_minutes: 0, max_wait_minutes: 30 } });
    expect(effectiveWait(p.next, "World-Rulers.")).toEqual({ quiet_minutes: 0, max_wait_minutes: 30, source: "app" });
    expect(effectiveWait(p.next, "upbeater").source).toBe("default");
    const off = planPatch(p.next, { apps: { "world-rulers.": null } });
    expect(off.ok && off.next.apps).toEqual({});
    expect(planPatch(empty, {}).ok).toBe(false);
    expect(planPatch(empty, { apps: { "../x": { quiet_minutes: 1, max_wait_minutes: 10 } } }).ok).toBe(false);
    expect(appKey(" A. ")).toBe("a.");
  });

  it("MCP：範囲外は保存せず理由、正しい値は Mac へ渡す実行を起こして控える", async () => {
    const c = await connect();
    await mockCall("seed", { repo: "loverhetoric-gif/upbeater", branch: "main", files: { ".upbeater/testflight-settings.yml": SETTINGS }, default: true });
    const bad = await tool(c.access, "set_testflight_settings", { default: { quiet_minutes: 50, max_wait_minutes: 30 } });
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });
    expect(String(bad.reason ?? bad.message ?? JSON.stringify(bad))).toMatch(/最長の待ちは静けさの待ち以上/);
    expect(await tool(c.access, "get_testflight_settings", {})).toMatchObject({ ok: true, default: { quiet_minutes: 20, max_wait_minutes: 60 }, apps: {} });

    const ok = await tool(c.access, "set_testflight_settings", { apps: { "WORLD-rulers.": { quiet_minutes: 10, max_wait_minutes: 30 } } });
    expect(ok).toMatchObject({ ok: true, apps: { "world-rulers.": { quiet_minutes: 10, max_wait_minutes: 30 } } });
    expect(typeof ok.applied_run).toBe("number");
    const run = await env.DB.prepare("SELECT inputs FROM runs WHERE workflow_file = '.upbeater/testflight-settings.yml' ORDER BY created_at DESC LIMIT 1").first<{ inputs: string }>();
    expect(JSON.parse(JSON.parse(run!.inputs).settings)).toEqual({ apps: { "world-rulers.": { quiet_minutes: 10, max_wait_minutes: 30 } } });
    expect(await tool(c.access, "get_testflight_settings", { repo: "loverhetoric-gif/world-rulers." })).toMatchObject({ effective: { quiet_minutes: 10, max_wait_minutes: 30, source: "app" } });
    expect(["queued", "running"]).toContain((await tool(c.access, "get_testflight_settings", {})).apply_status);
    const off = await tool(c.access, "set_testflight_settings", { remove_apps: ["World-Rulers."] });
    expect(off).toMatchObject({ ok: true, apps: {} });
  });

  it("MCP：今すぐ送る。待ち・実行中なら 2 本目を起こさない", async () => {
    const c = await connect();
    await mockCall("seed", { repo: "acme/phone", branch: "main", files: { ".upbeater/testflight.yml": TF }, default: true });
    const a = await tool(c.access, "send_testflight_now", { repo: "acme/phone" });
    expect(a).toMatchObject({ ok: true, already: false, same_as_last: false, message: "Mac がオフラインです。つながり次第、順番に送ります" });
    const b = await tool(c.access, "send_testflight_now", { repo: "acme/phone" });
    expect(b).toMatchObject({ ok: true, already: true, run: a.run });
  });
});
