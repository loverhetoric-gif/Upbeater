/**
 * Mac のローカルの Hub の HTTP の入口（node:http と標準の Request・Response の受け渡し）と、APNs への HTTP/2 の送信の試験。
 * Node.js の上だけで動かす（vitest.node.config.ts）
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createH2Server } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { apnsSendHttp2 } from "../../src/platform/node/apns-http2";
import { LocalR2Bucket } from "../../src/platform/node/r2";
import { nodeHandler } from "../../src/platform/node/server";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const listen = async (handle: (req: Request) => Promise<Response>) => {
  const server = createServer(nodeHandler(handle, () => true));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
};

describe("HTTP の入口", () => {
  it("大きな本文を流しながら受け取り・返し（中身が変わらない）、Set-Cookie 2 つ・HEAD・公開のホスト名を正しく扱う", async () => {
    const dir = mkdtempSync(join(tmpdir(), "upbeater-http-"));
    dirs.push(dir);
    const b = new LocalR2Bucket(dir);
    const { server, base } = await listen(async (req) => {
      const url = new URL(req.url);
      if (req.method === "PUT") {
        await b.put("big", req.body, { sha256: req.headers.get("x-upbeater-sha256") ?? undefined });
        return new Response(null, { status: 201 });
      }
      const h = new Headers({ "x-host": url.host, "x-proto": url.protocol });
      h.append("set-cookie", "a=1; Path=/");
      h.append("set-cookie", "b=2; Path=/");
      const o = await b.get("big");
      return new Response(o?.body ?? "none", { headers: h });
    });
    try {
      const data = randomBytes(8 * 1024 * 1024);
      const sha = createHash("sha256").update(data).digest("hex");
      // SHA-256 が合わなければ保存しない
      expect((await fetch(`${base}/x`, { method: "PUT", body: data, headers: { "x-upbeater-sha256": "0".repeat(64) } })).status).toBe(500);
      expect(await b.head("big")).toBeNull();
      expect((await fetch(`${base}/x`, { method: "PUT", body: data, headers: { "x-upbeater-sha256": sha } })).status).toBe(201);
      const got = await fetch(`${base}/x`);
      expect(got.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(got.headers.get("x-proto")).toBe("http:");
      expect(createHash("sha256").update(Buffer.from(await got.arrayBuffer())).digest("hex")).toBe(sha);
      const head = await fetch(`${base}/x`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      // Tunnel を通った要求（公開のホスト名）は https として扱う（fetch は Host を書き換えられないため node:http で送る）
      const port = Number(new URL(base).port);
      const viaTunnel = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const r = httpRequest({ host: "127.0.0.1", port, path: "/x", method: "HEAD", headers: { host: "upbeater.loverhetoric.com" } }, (res) => {
          res.resume();
          resolve(res.headers);
        });
        r.on("error", reject);
        r.end();
      });
      expect(viaTunnel["x-proto"]).toBe("https:");
      expect(viaTunnel["x-host"]).toBe("upbeater.loverhetoric.com");
    } finally {
      server.close();
    }
  });

  it("処理が失敗したら 500 を返し、入口は止まらない", async () => {
    let n = 0;
    const { server, base } = await listen(async () => {
      if (n++ === 0) throw new Error("boom");
      return new Response("ok");
    });
    try {
      expect((await fetch(`${base}/a`)).status).toBe(500);
      expect(await (await fetch(`${base}/a`)).text()).toBe("ok");
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe("APNs への HTTP/2 の送信", () => {
  it("HTTP/2 で見出しと本文を送り、200 と 410（理由つき）をそのまま返す", async () => {
    const seen: { path: string; topic: string; body: string }[] = [];
    const server = createH2Server((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ path: req.url, topic: String(req.headers["apns-topic"]), body });
        if (req.url.endsWith("/gone")) {
          res.writeHead(410, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ reason: "Unregistered" }));
        }
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const init = { method: "POST", headers: { "apns-topic": "com.upbeater.upbeater", "content-type": "application/json" }, body: '{"aps":{}}' };
      expect((await apnsSendHttp2(`${base}/3/device/ok`, init)).status).toBe(200);
      const gone = await apnsSendHttp2(`${base}/3/device/gone`, init);
      expect(gone.status).toBe(410);
      expect(await gone.json()).toEqual({ reason: "Unregistered" });
      expect(seen).toEqual([
        { path: "/3/device/ok", topic: "com.upbeater.upbeater", body: '{"aps":{}}' },
        { path: "/3/device/gone", topic: "com.upbeater.upbeater", body: '{"aps":{}}' },
      ]);
    } finally {
      server.close();
    }
  });

  it("送り先に届かない時は誤りにする（apns.ts は送り直しとして扱う）", async () => {
    await expect(apnsSendHttp2("http://127.0.0.1:1/3/device/x", { method: "POST", body: "{}" })).rejects.toThrow();
  });
});
