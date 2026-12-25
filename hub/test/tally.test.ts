// 自動処理の数の知らせ（LOVE connect HUB 規格書 第19章 event.upbeater.schedule.tally）
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { runHubOut, signEnvelope } from "../src/hubout";
import { buildTally, queueTally, TALLY_FORMAT } from "../src/tally";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const wired = (): Env => ({ ...env, HUB_KEY_LOVERHETORIC: KEY, HUB_WORLDRULERS_URL: "https://relay.test/" }) as Env;
const jst = (s: string) => Date.parse(`${s}:00+09:00`);
const NOW = jst("2026-12-25T10:05");

let n = 0;
async function run(at: number, conclusion: string | null, o: { event?: string; workflow?: string } = {}) {
  n++;
  await env.DB.prepare("INSERT INTO runs (id, owner_id, repo_id, number, workflow_file, workflow_name, event, sha, status, conclusion, created_at, updated_at) VALUES (?, 'o', 'r1', ?, ?, 'w', ?, 's', ?, ?, ?, ?)")
    .bind(`run${n}`, n, o.workflow ?? ".upbeater/backup.yml", o.event ?? "schedule", conclusion ? "completed" : "running", conclusion, at, at + 1000)
    .run();
}
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO repos (id, owner_id, full_name, created_at) VALUES ('r1', 'o', 'acme/widget', 1)"),
    env.DB.prepare("INSERT INTO workflows (id, owner_id, repo_id, file, commit_sha, definition, updated_at) VALUES ('w1', 'o', 'r1', '.upbeater/backup.yml', 'c', '{}', 1)"),
    env.DB.prepare("INSERT INTO schedules (owner_id, workflow_id, cron, last_due) VALUES ('o', 'w1', '30 19 * * *', 1)"),
  ]);
});

describe("自動処理の数の知らせ", () => {
  it("予定の一覧と、日本時間の日ごとの数を数える。予定以外で始まった実行と、4 日より前は入れない", async () => {
    await run(jst("2026-12-25T00:00"), "success");
    await run(jst("2026-12-24T23:59"), "failure");
    await run(jst("2026-12-24T01:00"), "definition_error");
    await run(jst("2026-12-24T02:00"), "cancelled");
    await run(jst("2026-12-25T10:00"), null);
    await run(jst("2026-12-25T09:00"), "success", { event: "push" });
    await run(jst("2026-12-22T23:59"), "success");
    const at = { repo: "acme/widget", workflow: ".upbeater/backup.yml" };
    expect(await buildTally(env as Env, NOW)).toEqual({
      at: NOW,
      from: "2026-12-23",
      schedules: [{ ...at, cron: "30 19 * * *" }],
      days: [
        { day: "2026-12-24", ...at, ok: 0, failed: 2, cancelled: 1, running: 0 },
        { day: "2026-12-25", ...at, ok: 1, failed: 0, cancelled: 0, running: 1 },
      ],
    });
  });

  it("一時停止中のリポジトリの予定は入れない（動かないのが正しい）。止めるまでの実行の数は残す", async () => {
    await run(jst("2026-12-25T04:30"), "success");
    await env.DB.prepare("UPDATE repos SET paused = 1 WHERE id = 'r1'").run();
    const t = await buildTally(env as Env, NOW);
    expect(t.schedules).toEqual([]);
    expect(t.days).toMatchObject([{ day: "2026-12-25", ok: 1 }]);
  });

  it("1 時間に 1 通だけ作り、署名した封筒で送る。送り損ねたら同じ封筒で送り直す", async () => {
    const e = wired();
    expect(await queueTally(e, NOW)).toBe(true);
    expect(await queueTally(e, NOW + 50 * 60_000)).toBe(false);
    const bodies: string[] = [];
    const send = (status: number) => async (_u: string, init: RequestInit) => (bodies.push(String(init.body)), new Response("{}", { status }));
    expect(await runHubOut(e, NOW, send(503))).toMatchObject({ retry: 1 });
    expect(await runHubOut(e, NOW + 6 * 60_000, send(200))).toMatchObject({ sent: 1 });
    expect(bodies[0]).toBe(bodies[1]);
    const { sig, ...rest } = JSON.parse(bodies[0]!);
    expect(rest).toMatchObject({ v: 1, l: "event", f: TALLY_FORMAT, by: "upbeater", at: NOW });
    expect(rest.id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(sig).toBe(await signEnvelope(KEY, rest));
    expect(await queueTally(e, NOW + 60 * 60_000)).toBe(true);
  });

  it("署名鍵が無い間は作らない", async () => {
    expect(await queueTally({ ...env, HUB_KEY_LOVERHETORIC: undefined } as Env, NOW)).toBe(false);
  });

  it("大きすぎる時は、古い日から外して上限に収める", async () => {
    for (let i = 0; i < 60; i++) for (const d of ["23", "24", "25"]) await run(jst(`2026-12-${d}T03:00`), "success", { workflow: `.upbeater/very-long-workflow-name-${i}.yml` });
    const t = await buildTally(env as Env, NOW);
    expect(t.from).toBe("2026-12-25");
    expect(t.days).toHaveLength(60);
    expect(JSON.stringify(t).length).toBeLessThan(14 * 1024);
  });
});
