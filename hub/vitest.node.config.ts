/**
 * 試験を Node.js の上で動かす（Mac のローカルの Hub。docs/DESIGN.md「Hub を Mac のローカルで動かす」）
 * - 試験のファイルは Workers の試験（vitest.config.ts）と同じ物を使い、cloudflare:test・cloudflare:workers だけを差し替える
 * - D1 の行数を数える試験（read-rows・write-rows・cron-read-rows）は D1 の料金の確かめのため、Node.js の上では動かさない
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { testBindings } from "./test/node/test-bindings";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig(async () => ({
  resolve: {
    alias: {
      "cloudflare:test": here("./test/node/cloudflare-test.ts"),
      "cloudflare:workers": here("./src/platform/node/workers-shim.ts"),
    },
  },
  test: {
    environment: "node",
    // Mac が混んでいる時に、中身は正しい試験が既定の 5 秒で時間切れになり、Hub の入れ替えが止まった（2026-12-24）。上限だけを長くする
    setupFiles: ["./test/setup.ts"], testTimeout: 60_000, hookTimeout: 60_000,
    include: ["test/**/*.test.ts"],
    exclude: ["test/read-rows.test.ts", "test/write-rows.test.ts", "test/cron-read-rows.test.ts", "**/node_modules/**"],
    provide: { bindings: await testBindings() },
  },
}));
