/** 本番の設定（wrangler.jsonc）の書き間違いで、断る対象や口が黙って外れないことを確かめる */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gatedEntries, MERGE_ENTRIES } from "../../src/mergegate";
import { wranglerVars } from "../../src/platform/node/wrangler-vars";

const vars = wranglerVars(readFileSync(fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url)), "utf8"));

it("書いた口はすべて知っている名前で、持ち主のリポジトリに効く", () => {
  const written = vars.MERGE_GATE_ENTRIES!.split(",").filter(Boolean);
  expect(written.every((e) => (MERGE_ENTRIES as readonly string[]).includes(e))).toBe(true);
  expect(gatedEntries(vars, "loverhetoric-gif/WORLD-rulers.")).toEqual(written);
});
