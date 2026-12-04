/**
 * LOVE connect HUB. の共通部品（hub/src/vendor）へ寄せた署名が、寄せる前の自前の署名と同じであること。
 * hub_outbox には寄せる前に署名した封筒が残り、同じ文面のまま送り直すため、署名が 1 文字でも変わると届かなくなる。
 * 期待値は、寄せる前の hubout.ts（自前の canonicalJson・HMAC-SHA256）で同じ入力から作った値。
 */
import { describe, expect, it } from "vitest";
import { canonicalJson, signEnvelope } from "../src/hubout";
import { checkEnvelope } from "../src/vendor/love-connect-hub.mjs";

const KEY = "AwoRGB8mLTQ7QklQV15lbHN6gYiPlp2kq7K5wMfO1dw"; // 試験だけの固定の値（0x03 から 7 ずつ増やした 32 バイト）
const ENVELOPE = {
  v: 1,
  l: "event",
  f: "event.upbeater.run.failed",
  id: "upb-r1-1700000000000",
  co: "loverhetoric",
  by: "upbeater",
  at: 1700000000000,
  c: 1,
  b: { repo: "o/r", workflow: "check.yml", run: 3, reason: "検査：失敗", at: 1700000000000, z: undefined, arr: [1, "あ", null] },
};
const OLD_CANONICAL =
  '{"at":1700000000000,"b":{"arr":[1,"あ",null],"at":1700000000000,"reason":"検査：失敗","repo":"o/r","run":3,"workflow":"check.yml"},"by":"upbeater","c":1,"co":"loverhetoric","f":"event.upbeater.run.failed","id":"upb-r1-1700000000000","l":"event","v":1}';
const OLD_SIG = "6rr-NrFAyAvPwD4kQOzebPke2yGNc06FDsdJQ2SrtFE";

describe("HUB. の共通部品へ寄せた署名", () => {
  it("項目名を並べ替えた JSON が、寄せる前と同じ", () => {
    expect(canonicalJson(ENVELOPE)).toBe(OLD_CANONICAL);
  });

  it("署名が、寄せる前の自前の署名と同じ（送り直しの封筒が届く）", async () => {
    const sig = await signEnvelope(KEY, ENVELOPE);
    expect(sig).toBe(OLD_SIG);
  });

  it("鍵が無い・短い・形が違う時は null（これまでどおり何もしない）", async () => {
    expect(await signEnvelope(undefined, ENVELOPE)).toBeNull();
    expect(await signEnvelope("", ENVELOPE)).toBeNull();
    expect(await signEnvelope("AAAA", ENVELOPE)).toBeNull();
    expect(await signEnvelope("***", ENVELOPE)).toBeNull();
  });

  it("送る封筒の id（upb-<実行>-<時刻>）が HUB. の封筒の検査を通る", async () => {
    const sig = await signEnvelope(KEY, ENVELOPE);
    const { z: _z, ...b } = ENVELOPE.b;
    const r = checkEnvelope({ ...ENVELOPE, b, sig });
    expect(r.ok).toBe(true);
  });
});
