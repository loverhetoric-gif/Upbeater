import { describe, expect, it } from "vitest";
import { admin, mock, OWNER } from "./helpers";

const register = (repo: string) => admin("POST", "/v1/admin/repos", { owner_id: OWNER, repo });

describe("管理 API のリポジトリ登録", () => {
  it("GitHub の正式な名前と違う名前は登録しない", async () => {
    await mock("rename", { repo: "acme/dotted", to: "acme/Dotted." });
    const r = await register("acme/dotted");
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "repo_name_mismatch" });
    await mock("rename", { repo: "acme/dotted.", to: "acme/Dotted." });
    expect((await register("acme/Dotted.")).status).toBe(201);
  });

  it("GitHub App が読めないリポジトリは登録しない", async () => {
    await mock("uninstall", { repo: "acme/nowhere" });
    const r = await register("acme/nowhere");
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "repo_unreachable" });
  });
});
