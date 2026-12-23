#!/usr/bin/env node
/**
 * TestFlight へ送るビルドの番号を決める（Runner の Mac に 1 つだけ置く共通の道具）
 *
 *   upbeater-testflight build-number  ビルド番号を表示する（日時の番号と、App Store Connect の最新＋1 の大きい方）
 *
 * 送るかどうかの判定は置かない。各アプリの .upbeater/testflight.yml は main へのマージですぐ送る（docs/DESIGN.md「TestFlight は main へのマージですぐ送る」）
 * 環境変数：UPBEATER_BUNDLE_ID（アプリのバンドル ID。無ければ日時の番号）
 */
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Mac で組み立てる時のビルド番号：日時の番号（UTC の yyyyMMddHHmm）と、App Store Connect にある最新のビルド番号＋1 の大きい方 */
export function nextBuildNumber(now, latest) {
  const d = new Date(now).toISOString().replace(/\D/g, "").slice(0, 12);
  const l = Number.isFinite(latest) ? latest + 1 : 0;
  return String(Math.max(Number(d), l));
}

// ---------------------------------------------------------------- App Store Connect（ビルド番号の読み取り）

const ASC = "https://api.appstoreconnect.apple.com";

export function ascToken(env = process.env, nowSec = Math.floor(Date.now() / 1000)) {
  const keyId = env.ASC_KEY_ID || "TGT37VBUY9";
  const issuer = env.ASC_ISSUER_ID || "bd737835-c327-48a7-a397-8e8993d4f593";
  const keyPath = env.ASC_KEY_PATH || join(homedir(), ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`);
  if (!existsSync(keyPath)) throw new Error("App Store Connect API の .p8 ファイルがこの Mac にありません");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b64({ alg: "ES256", kid: keyId, typ: "JWT" });
  const body = b64({ iss: issuer, iat: nowSec, exp: nowSec + 600, aud: "appstoreconnect-v1" });
  const sig = cryptoSign("sha256", Buffer.from(`${head}.${body}`), { key: createPrivateKey(readFileSync(keyPath)), dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${sig.toString("base64url")}`;
}

async function ascGet(url, token) {
  const res = await fetch(url.startsWith("http") ? url : ASC + url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`App Store Connect の応答 ${res.status}`);
  return res.json();
}

/** App Store Connect にある、このアプリの最新のビルド番号（無ければ null） */
export async function fetchLatestBuild(bundleId, token = ascToken()) {
  const app = await ascGet(`/v1/apps?filter%5BbundleId%5D=${encodeURIComponent(bundleId)}&limit=2`, token);
  const id = app.data?.[0]?.id;
  if (!id) return null;
  const b = await ascGet(`/v1/builds?filter%5Bapp%5D=${id}&sort=-version&limit=20`, token);
  const nums = (b.data || []).map((x) => Number(x.attributes?.version)).filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : null;
}

async function cmdBuildNumber(env, now) {
  let latest = null;
  try {
    const bid = env.UPBEATER_BUNDLE_ID;
    if (bid) latest = await fetchLatestBuild(bid, ascToken(env));
  } catch (e) {
    console.error(`最新のビルド番号を読めません（${e.message}）。日時の番号にします`);
  }
  console.log(nextBuildNumber(now, latest));
}

export async function main(argv, env = process.env, now = Date.now()) {
  if (argv[0] === "build-number") {
    await cmdBuildNumber(env, now);
    return 0;
  }
  console.error("使い方：upbeater-testflight build-number");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(`エラー：${e.message}`);
      process.exit(1);
    },
  );
}
