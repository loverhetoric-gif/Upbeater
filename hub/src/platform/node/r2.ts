/**
 * R2 と同じ形の部品（Mac のローカルの Hub 用）。中身はファイルに置く
 * - キーの並びは R2 と同じ（<置き場所>/<キー>）。付けた情報（customMetadata）は <キー> の隣の .meta.json に置く
 * - 書き込みは一時ファイルに書いてから名前を変える（途中で落ちても半端なファイルを残さない）
 * - put の sha256 を照合し、合わなければ保存せずに誤りにする（R2 と同じ）
 * - Hub のコードが使う put・get（range）・head・delete・list（prefix・cursor・limit）だけを持つ
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";

const META = ".meta.json";

interface StoredMeta {
  customMetadata?: Record<string, string>;
  uploaded: string;
  etag: string;
}

export interface LocalR2Object {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  customMetadata: Record<string, string>;
}

export interface LocalR2ObjectBody extends LocalR2Object {
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

type PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null;

async function toBytes(v: PutValue): Promise<Uint8Array> {
  if (v === null) return new Uint8Array();
  if (typeof v === "string") return new TextEncoder().encode(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof Blob) return new Uint8Array(await v.arrayBuffer());
  return new Uint8Array(await new Response(v).arrayBuffer());
}

export class LocalR2Bucket {
  constructor(readonly root: string) {}

  /** キーからファイルの場所。置き場所の外を指すキー（.. など）は断る */
  private path(key: string): string {
    if (!key || key.includes("\0") || key.split("/").some((p) => p === ".." || p === ".") || key.startsWith("/")) throw new Error(`使えないキーです：${key}`);
    if (key.endsWith(META)) throw new Error(`使えないキーです：${key}`);
    return join(this.root, ...key.split("/"));
  }

  async put(key: string, value: PutValue, opts: { sha256?: string; customMetadata?: Record<string, string> } = {}): Promise<LocalR2Object> {
    const file = this.path(key);
    const bytes = await toBytes(value);
    const hex = createHash("sha256").update(bytes).digest("hex");
    if (opts.sha256 && opts.sha256.toLowerCase() !== hex) throw new Error("put: The SHA-256 checksum you specified did not match what we received.");
    const etag = createHash("md5").update(bytes).digest("hex");
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    const meta: StoredMeta = { customMetadata: opts.customMetadata, uploaded: new Date().toISOString(), etag };
    await writeFile(tmp, bytes);
    await writeFile(`${tmp}${META}`, JSON.stringify(meta));
    await rename(`${tmp}${META}`, `${file}${META}`);
    await rename(tmp, file);
    return this.describe(key, bytes.byteLength, meta);
  }

  private describe(key: string, size: number, m: StoredMeta): LocalR2Object {
    return { key, size, etag: m.etag, httpEtag: `"${m.etag}"`, uploaded: new Date(m.uploaded), customMetadata: m.customMetadata ?? {} };
  }

  private async readMeta(file: string): Promise<StoredMeta> {
    try {
      return JSON.parse(await readFile(`${file}${META}`, "utf8")) as StoredMeta;
    } catch {
      return { uploaded: new Date(0).toISOString(), etag: "" };
    }
  }

  async head(key: string): Promise<LocalR2Object | null> {
    const file = this.path(key);
    const s = await stat(file).catch(() => null);
    if (!s?.isFile()) return null;
    return this.describe(key, s.size, await this.readMeta(file));
  }

  async get(key: string, opts?: { range?: { offset?: number; length?: number; suffix?: number } }): Promise<LocalR2ObjectBody | null> {
    const file = this.path(key);
    const s = await stat(file).catch(() => null);
    if (!s?.isFile()) return null;
    const base = this.describe(key, s.size, await this.readMeta(file));
    let start = 0;
    let end = s.size - 1;
    const r = opts?.range;
    if (r) {
      if (r.suffix !== undefined) start = Math.max(0, s.size - r.suffix);
      else {
        start = r.offset ?? 0;
        if (r.length !== undefined) end = Math.min(end, start + r.length - 1);
      }
    }
    const read = () => (s.size === 0 || end < start ? Readable.from([]) : createReadStream(file, { start, end }));
    const stream = () => Readable.toWeb(read()) as unknown as ReadableStream<Uint8Array>;
    return {
      ...base,
      body: stream(),
      text: async () => new Response(stream()).text(),
      arrayBuffer: async () => new Response(stream()).arrayBuffer(),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      const file = this.path(k);
      await rm(file, { force: true });
      await rm(`${file}${META}`, { force: true });
    }
  }

  /** 前置きに合うキーを名前の順に返す（cursor は前のページの最後のキー） */
  async list(opts: { prefix?: string; cursor?: string; limit?: number } = {}): Promise<{ objects: LocalR2Object[]; truncated: boolean; cursor?: string; delimitedPrefixes: string[] }> {
    const prefix = opts.prefix ?? "";
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 1000);
    // 前置きの最後の「/」までのフォルダから探す（全体をなめない）
    const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    const keys: string[] = [];
    const walk = async (d: string): Promise<void> => {
      const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile() && !e.name.endsWith(META) && !e.name.endsWith(".tmp")) {
          const key = relative(this.root, p).split(sep).join("/");
          if (key.startsWith(prefix)) keys.push(key);
        }
      }
    };
    await walk(dir ? join(this.root, ...dir.split("/")) : this.root);
    keys.sort();
    const from = opts.cursor ? keys.findIndex((k) => k > opts.cursor!) : 0;
    const page = from < 0 ? [] : keys.slice(from, from + limit);
    const objects: LocalR2Object[] = [];
    for (const k of page) {
      const h = await this.head(k);
      if (h) objects.push(h);
    }
    const truncated = from >= 0 && from + limit < keys.length;
    return { objects, truncated, cursor: truncated ? page[page.length - 1] : undefined, delimitedPrefixes: [] };
  }
}
