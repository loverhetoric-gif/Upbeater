// Mac のローカルの Hub を 1 つのファイルに組み立てる（docs/DESIGN.md「Hub を Mac のローカルで動かす」）
// 出力：dist/node/hub-node.mjs と、隣に migrations・wrangler.jsonc の写し（起動時に読む）
// 起動：UPBEATER_HUB_MAIN=1 node dist/node/hub-node.mjs
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const hub = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(hub, "dist", "node");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(hub, "src/platform/node/server.ts")],
  outfile: join(out, "bin", "hub-node.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: { "cloudflare:workers": join(hub, "src/platform/node/workers-shim.ts") },
  // 中の CommonJS の部品（yaml など）が Node.js の標準の部品を require できるようにする
  banner: { js: 'import { createRequire as __upbCreateRequire } from "node:module"; const require = __upbCreateRequire(import.meta.url);' },
  logLevel: "warning",
});
cpSync(join(hub, "migrations"), join(out, "migrations"), { recursive: true });
cpSync(join(hub, "wrangler.jsonc"), join(out, "wrangler.jsonc"));
console.log(`組み立てました：${out}`);
