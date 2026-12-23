/**
 * 試験の使い捨ての値（Workers の試験と Node.js の試験で共有する。実際の秘密情報はリポジトリに置かない）
 */
import { generateKeyPairSync, webcrypto } from "node:crypto";

/** テストのたびに使い捨ての Ed25519 署名鍵を作る（実際の秘密鍵はリポジトリに置かない） */
async function testKey(gen: number) {
  const pair = (await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  return { gen, jwk: await webcrypto.subtle.exportKey("jwk", pair.privateKey) };
}

export async function testBindings(): Promise<Record<string, string>> {
  const keys = [await testKey(1), await testKey(2), await testKey(3)];
  // GitHub App の秘密鍵も使い捨て。GitHub が配る形式（PKCS#1）で渡し、変換も確かめる
  const app = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "jwk" as never },
  }) as unknown as { privateKey: string; publicKey: JsonWebKey };
  // クラウド Runner 用のサービスアカウントキーも使い捨て
  const sa = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  return {
    // 以下はテスト専用の使い捨ての値
    WEBHOOK_SECRET: "test-webhook-secret",
    SECRETS_KEY: Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    ADMIN_TOKEN: "test-admin-token",
    GITHUB_API_BASE: "https://github-mock.test",
    MANIFEST_SIGNING_KEYS: JSON.stringify({ active: 2, keys: keys.slice(0, 2) }),
    TEST_ALL_SIGNING_KEYS: JSON.stringify(keys),
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: app.privateKey,
    TEST_APP_PUBLIC_JWK: JSON.stringify(app.publicKey),
    GITHUB_WEB_BASE: "https://github-mock.test",
    GITHUB_APP_CLIENT_ID: "Iv1.test-client",
    GITHUB_APP_CLIENT_SECRET: "test-github-client-secret",
    ALLOWED_GITHUB_USERS: "allowed-user,424242",
    GITHUB_POLL_MS: "5",
    // 完了通知（APNs）のテスト用：使い捨ての認証キー。送り先は実在しない
    APNS_KEY_P8: generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey,
    APNS_KEY_ID: "TESTKEY123",
    APNS_TEAM_ID: "TESTTEAM12",
    APNS_HOST_OVERRIDE: "https://apns.test",
    GCP_PROJECT: "test-project",
    GCP_REGION: "asia-northeast1",
    CLOUD_RUN_JOB: "upbeater-runner",
    GCP_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: "runner@test-project.iam.gserviceaccount.com", private_key: sa.privateKey }),
    GCP_TOKEN_URL: "https://github-mock.test/__gcp/token",
    GCP_RUN_BASE: "https://github-mock.test/__gcp/run",
    // LIFElive へは渡さない（受け渡しは test/lifelive.test.ts で確かめる）
    LIFELIVE_EVENTS_URL: "",
    // 既存の試験は今まで通りの動き（検査を Upbeater で動かす）で確かめる。オンの動きは test/local-checks.test.ts で確かめる
    LOCAL_CHECKS: "0",
    // マージの口はどれも断らない状態で確かめる。断る動きは test/merge-gate.test.ts で確かめる
    MERGE_GATE_REPOS: "",
    MERGE_GATE_ENTRIES: "",
    MERGE_GATE_BY: "WORLD ruler.",
    MERGE_GATE_GUIDE: "下書きの PR を report.pr に渡してください",
  };
}
