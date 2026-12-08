import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { testBindings } from "./test/node/test-bindings";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const bindings = await testBindings();
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ...bindings,
          },
          // WORLD ruler. の中継（world-rulers-relay）の代わり：承認の依頼に決まった ID を返すだけ（Service binding で届くことの確かめに使う）
          serviceBindings: { GITHUB_API: "github-mock", GCP_API: "github-mock", WORLDRULERS_RELAY: "world-rulers-relay" },
          workers: [
            {
              name: "world-rulers-relay",
              modules: true,
              script: `export default { async fetch(req) { const e = await req.json().catch(() => ({})); const b = e.f === "api.worldrulers.approval.request" ? { id: "via-binding" } : { state: "pending" }; return Response.json({ ok: true, id: "x", b, host: new URL(req.url).host }); } };`,
              compatibilityDate: "2026-08-01",
            },
            {
              name: "github-mock",
              modules: true,
              script: readFileSync("./test/github-mock.js", "utf8"),
              compatibilityDate: "2026-08-01",
            },
          ],
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // test/node は Mac のローカルの Hub の部品の試験（Node.js の上だけで動かす。vitest.node.config.ts）
      exclude: ["test/node/**", "**/node_modules/**"],
    },
  };
});
