// node --test runner/scripts/upbeater-testflight.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { main, nextBuildNumber } from "./upbeater-testflight.mjs";

test("ビルド番号：日時の番号と最新＋1 の大きい方", () => {
  const now = Date.UTC(2026, 11, 17, 3, 4);
  assert.equal(nextBuildNumber(now, null), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170000), "202612170304");
  assert.equal(nextBuildNumber(now, 202612170500), "202612170501"); // App Store Connect の番号が先に進んでいた時
});

test("廃止した送り判定・記録・待ち時間の設定の呼び方は、使い方を出して 2 で終わる", async () => {
  for (const c of ["decide", "mark-sent", "settings", "status"]) assert.equal(await main([c], {}, 0), 2);
});
