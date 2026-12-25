import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ATTACHED, HISTORY_ONLY } from "../src/registrations";
import { admin, ORIGIN, OWNER, registerRepo } from "./helpers";

const list = async () => (await (await admin("GET", `/v1/admin/repos?owner_id=${OWNER}`)).json()) as { repos: any[]; shared_secret_names: string[] };
const remove = (id: string, repo: string) => admin("DELETE", `/v1/admin/repos/${id}?owner_id=${OWNER}&repo=${repo}`);
const columns = async (table: string) => (await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string; type: string; notnull: number; dflt_value: unknown }>()).results;

/** 外部キーは実在の親を作り、他の必須の列は仮の値で 1 行を入れる */
async function insertAttached(table: string, id: string, full: string) {
  const workflowId = `wf-${id}`;
  const fill = async (t: string, set: Record<string, unknown>) => {
    const row: Record<string, unknown> = { ...set };
    for (const c of await columns(t)) {
      if (c.name in row || !c.notnull || c.dflt_value !== null) continue;
      row[c.name] = c.type.toUpperCase().includes("INT") ? 1 : `x-${t}-${c.name}`;
    }
    const sql = (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(t).first<{ sql: string }>())!.sql;
    // CHECK (col IN ('a', ...)) の列は、許される最初の値にする
    for (const m of sql.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(\s*'([^']*)'/g)) if (m[1]! in row) row[m[1]!] = m[2];
    const keys = Object.keys(row);
    await env.DB.prepare(`INSERT INTO ${t} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...keys.map((k) => row[k])).run();
  };
  if (table === "workflows") return fill("workflows", { id: workflowId, repo_id: id });
  if (table === "schedules") {
    await fill("workflows", { id: workflowId, repo_id: id });
    return fill("schedules", { workflow_id: workflowId });
  }
  if (table === "jobs") {
    await fill("runs", { id: `run-${id}`, repo_id: id });
    return fill("jobs", { repo_id: id, run_id: `run-${id}` });
  }
  const cols = (await columns(table)).map((c) => c.name);
  return fill(table, cols.includes("repo_id") ? { repo_id: id } : { repo_full_name: full });
}

describe("管理 API の登録の一覧と解除", () => {
  it("認証が無い・誤った認証では、読めも外せもしない", async () => {
    const id = await registerRepo({ repo: "acme/empty" });
    for (const headers of [{}, { authorization: "Bearer wrong" }] as Record<string, string>[]) {
      expect((await SELF.fetch(`${ORIGIN}/v1/admin/repos?owner_id=${OWNER}`, { headers })).status).toBe(401);
      expect((await SELF.fetch(`${ORIGIN}/v1/admin/repos/${id}?owner_id=${OWNER}&repo=acme/empty`, { method: "DELETE", headers })).status).toBe(401);
    }
    expect((await list()).repos.map((r) => r.full_name)).toContain("acme/empty");
  });

  it("何も付いていない登録だけが外れ、末尾に「.」の付く登録は残る", async () => {
    const wrong = await registerRepo({ repo: "acme/app" });
    const right = await registerRepo({ repo: "acme/app." });
    await env.DB.prepare("INSERT INTO secrets (owner_id, repo_id, name, ciphertext, iv, created_at, updated_at) VALUES (?, '', 'SHARED', 'cipher-text', 'iv-text', 1, 1)").bind(OWNER).run();
    const before = await list();
    expect(before.shared_secret_names).toEqual(["SHARED"]);
    expect(before.repos.find((r) => r.id === wrong)).toMatchObject({ empty: true, secret_names: [] });
    expect(JSON.stringify(before)).not.toContain("cipher-text");

    expect((await remove(right, "acme/app")).status).toBe(409);
    expect((await remove(wrong, "acme/app")).status).toBe(200);
    expect((await list()).repos.map((r) => r.id)).toEqual([right]);
    const op = await env.DB.prepare("SELECT detail FROM operations WHERE repo_id = ? AND stage = 'unregister'").bind(wrong).first<{ detail: string }>();
    expect(op?.detail).toContain("acme/app");
  });

  it.each(Object.keys(ATTACHED))("%s に何かあれば外さず、行も登録も残る", async (table) => {
    const id = await registerRepo({ repo: "acme/used" });
    await insertAttached(table, id, "acme/used");
    const r = await remove(id, "acme/used");
    expect(r.status).toBe(409);
    const body = (await r.json()) as { error: string; counts: Record<string, number> };
    expect(body.error).toBe("repo_not_empty");
    expect(body.counts[table]).toBe(1);
    expect((await list()).repos.find((x) => x.id === id)).toMatchObject({ empty: false, counts: { [table]: 1 } });
  });

  it("操作の記録だけなら外せる", async () => {
    const id = await registerRepo({ repo: "acme/logged" });
    await insertAttached("operations", id, "acme/logged");
    expect((await list()).repos.find((r) => r.id === id)).toMatchObject({ empty: true, counts: { operations: 1 } });
    expect((await remove(id, "acme/logged")).status).toBe(200);
  });

  it("リポジトリを指す列を持つ表は、すべて数えている", async () => {
    const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'").all<{ name: string }>()).results;
    const found: string[] = [];
    for (const { name } of tables) {
      if (name === "repos") continue;
      if ((await columns(name)).some((c) => /^repo(_|$)|^repository|^workflow_id$/.test(c.name))) found.push(name);
    }
    expect(found.sort()).toEqual(Object.keys({ ...ATTACHED, ...HISTORY_ONLY }).sort());
  });
});
