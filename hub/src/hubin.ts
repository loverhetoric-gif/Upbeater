/**
 * LOVE connect HUB の受け口：WORLD ruler. からの手動実行の依頼（api.upbeater.run.request。HUB. 規格書 第19章）を受ける。
 *
 * - 受けるのは POST /hub だけ。届く道は 2 つ：Service binding の内部の住所（https://upbeater.internal/hub。Worker の時）と、
 *   Mac の Hub の Cloudflare Tunnel の公開のホスト名（vars の HUB_IN_HOSTS に書いた物だけ。中継が UPBEATER_RESOLVE のホスト名へ直接送る）。
 *   ほかのホスト名（旧アドレス・workers.dev・MCP の共通アドレス）は 404。守りは署名（必須）・固定の許可リスト・重複止め・本文の大きさ（読みながら数える）
 * - 封筒の形・時刻・署名・重複は、取り込んだ HUB. の共通部品 createReceiver で確かめる（自前で書かない）。署名は必須。鍵は会社ごとの 1 本（env:HUB_KEY_LOVERHETORIC）
 * - 受ける組み合わせは RUN_ALLOW の固定の許可リストだけ（呼び手・リポジトリ・workflow・inputs の値まで）。汎用の手動実行の口にしない（戻し・公開などは断る）
 * - 返事は同じ HTTP で、署名した封筒 { ok: true, env }。本文 b は { code, run? }。実行の結果は返さない
 */
import type { Env, RepoRow } from "./env";
import { coordinatorCall, type EventOutcome } from "./coordinator";
import * as hub from "./vendor/love-connect-hub.mjs";
import { COMPANY, HUB_ID, signEnvelope } from "./hubout";
import { isMounted } from "./mount";

export const RUN_FORMAT = "api.upbeater.run.request";
export const INTERNAL_HOST = "upbeater.internal";
const MAX_BODY = 4 * 1024;
const DEDUPE_MS = 24 * 3600_000;

export interface RunAllow {
  by: string;
  /** owner/name（小文字） */
  repo: string;
  workflow: string;
  /** inputs の名前ごとの受ける値。ここに無い名前は断る */
  inputs: Record<string, string[]>;
  /** 必ず付いていなければならない inputs の名前（省くと既定の動き（install なら Mac と iPhone の両方）になる物） */
  required?: string[];
}

/** 固定の許可リスト（HUB. 規格書 第19章 api.upbeater.run.request・WORLD ruler. 設計書 5.131） */
export const RUN_ALLOW: RunAllow[] = [
  { by: "worldrulers", repo: "loverhetoric-gif/world-rulers.", workflow: ".upbeater/commons-component-update.yml", inputs: { mode: ["update"] } },
  // 常駐の再起動の道 B（LOVE connect Commons. 0.3.19 §4-6・HUB. 規格書 第19章 版 2.5.22）。対象は WORLD ruler. 本体だけ
  { by: "worldrulers", repo: "loverhetoric-gif/world-rulers.", workflow: ".upbeater/resident-restart.yml", inputs: { target: ["worldrulers"], force: ["true", "false"] } },
  // Mac アプリ自身の入れ替え漏れの入れ直し（WORLD ruler. 設計書 5.131 の 4-3）。install の Mac のジョブだけ（target は mac だけ。iPhone のジョブは if で外れる）
  { by: "worldrulers", repo: "loverhetoric-gif/world-rulers.", workflow: ".upbeater/install.yml", inputs: { target: ["mac"] }, required: ["target"] },
];

type Json = Record<string, unknown>;

/** 許可リストに載った組み合わせか。repo は owner/name でも name だけでもよい（name だけの時は許可リストの name と比べる） */
export function allowedRun(by: string, b: Json, allow: RunAllow[] = RUN_ALLOW): RunAllow | null {
  const repo = typeof b.repo === "string" ? b.repo.toLowerCase() : "";
  const workflow = typeof b.workflow === "string" ? b.workflow : "";
  const inputs = b.inputs === undefined ? {} : b.inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return null;
  const entries = Object.entries(inputs as Json);
  return (
    allow.find(
      (a) =>
        a.by === by &&
        (a.repo === repo || a.repo.split("/")[1] === repo) &&
        a.workflow === workflow &&
        entries.every(([k, v]) => typeof v === "string" && Object.hasOwn(a.inputs, k) && a.inputs[k]!.includes(v)) &&
        (a.required ?? []).every((k) => entries.some(([n]) => n === k)),
    ) ?? null
  );
}

/** 重複止め：番号を D1 に 1 日だけ残す（Worker の実行・台数をまたいで、同じ依頼で 2 回起こさない） */
function d1Dedupe(env: Env) {
  return {
    async first(co: string, id: string, now: number): Promise<boolean> {
      await env.DB.prepare("DELETE FROM hub_inbox WHERE received_at < ?").bind(now - DEDUPE_MS).run();
      const r = await env.DB.prepare("INSERT OR IGNORE INTO hub_inbox (k, received_at) VALUES (?, ?)").bind(`${co}\u0000${id}`, now).run();
      return (r.meta.changes ?? 0) > 0;
    },
  };
}

const STATUS: Record<string, number> = { INTERNAL: 500, BAD_JSON: 400, BAD_FIELD: 400, FUTURE_TIME: 400, SIGNATURE_REQUIRED: 401, NO_KEY: 401, BAD_SIGNATURE: 401, FORMAT_NOT_ALLOWED: 403, NOT_ALLOWED: 403, DUPLICATE: 409, EXPIRED: 410, TOO_LARGE: 413 };
const HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const refuse = (code: string, field = "", message = "") => new Response(JSON.stringify({ ok: false, code, field, message }), { status: STATUS[code] ?? 400, headers: HEADERS });

/** 署名した返事の封筒 */
async function reply(env: Env, b: Json, now: number): Promise<Response> {
  const e: Json = { v: 1, l: "api", f: RUN_FORMAT, id: hub.toBase64Url(crypto.getRandomValues(new Uint8Array(16))), co: COMPANY, by: HUB_ID, at: now, c: 1, b };
  const sig = await signEnvelope(env.HUB_KEY_LOVERHETORIC, e);
  if (!sig) return refuse("NO_KEY", "sig");
  return new Response(JSON.stringify({ ok: true, env: { ...e, sig } }), { status: 200, headers: HEADERS });
}

/** 許可された実行を起こす（既定ブランチの最新のコミットで。run_workflow と同じ coordinator の /event） */
async function startRun(env: Env, a: RunAllow, inputs: Record<string, string>): Promise<Json> {
  const repo = await env.DB.prepare("SELECT * FROM repos WHERE lower(full_name) = ? ORDER BY created_at LIMIT 1").bind(a.repo).first<RepoRow>();
  if (!repo) return { code: "skipped", reason: "repo_not_found" };
  const r = await coordinatorCall<EventOutcome>(env, repo.id, "/event", {
    event: { kind: "manual", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha: null, actor: "hub:worldrulers", isFork: false, workflowFile: a.workflow, inputs },
    useDefaultBranch: true,
  });
  if (r.status === "created" && r.runs.length > 0) return { code: "started", run: r.runs[0]!.number };
  if (r.status === "created") return { code: "skipped", reason: "no_run" };
  if (r.status === "queued_retry") return { code: "started", queued: true };
  return { code: "skipped", reason: String(r.reason ?? "").slice(0, 120) };
}

/** 受けるホスト名か。内部の住所（Service binding）か、HUB_IN_HOSTS（カンマ区切り。Mac の Hub の Tunnel の公開のホスト名）に書いた物 */
export function acceptedHost(host: string, list: string | undefined): boolean {
  const h = host.toLowerCase();
  if (h === INTERNAL_HOST) return true;
  return (list ?? "").split(",").some((x) => x.trim().toLowerCase() === h && h !== "");
}

/** 本文を上限まで読む。超えたら読むのをやめて null */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function handleHubIn(req: Request, env: Env, allow: RunAllow[] = RUN_ALLOW, now: () => number = Date.now): Promise<Response> {
  // 受けるホスト名は、内部の住所と HUB_IN_HOSTS（wrangler.jsonc の vars）に書いた物だけ。ほか（旧アドレス・workers.dev・MCP の共通アドレス）は 404
  if (!acceptedHost(new URL(req.url).hostname, env.HUB_IN_HOSTS) || isMounted(req.url)) return new Response("not found\n", { status: 404 });
  if (req.method !== "POST") return refuse("METHOD", "", "POST だけを受けます");
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return refuse("TOO_LARGE");
  // 大きさの申告をうのみにしない（HUB. 規格書 第16章）。読みながら数え、上限を超えた所で読むのをやめる
  const text = await readCapped(req, MAX_BODY);
  if (text === null) return refuse("TOO_LARGE");
  const key = env.HUB_KEY_LOVERHETORIC;
  const raw = (() => {
    try {
      return key ? hub.fromBase64Url(key.trim()) : new Uint8Array();
    } catch {
      return new Uint8Array();
    }
  })();
  if (raw.byteLength < 32) return refuse("NO_KEY", "sig");
  const signing = await hub.importSigningKey(raw);
  const receiver = hub.createReceiver({
    formats: { api: new Set([RUN_FORMAT]) },
    requireSignature: true,
    signingKey: async (co: string) => (co === COMPANY ? signing : undefined),
    dedupe: d1Dedupe(env),
    now,
  });
  const r = (await receiver.receive(text)) as { ok: true; env: Json } | { ok: false; code: string; field: string; message: string };
  if (!r.ok) return refuse(r.code, r.field, r.message);
  const e = r.env;
  const b = (e.b && typeof e.b === "object" && !Array.isArray(e.b) ? e.b : {}) as Json;
  const a = allowedRun(String(e.by), b, allow);
  // 許可リストの外は、何を起こせるかを明かさずに断る（記録は符号だけ）
  if (!a) {
    console.log(JSON.stringify({ ev: "hub-run-refused", by: String(e.by).slice(0, 40) }));
    return refuse("NOT_ALLOWED", "b");
  }
  let out: Json;
  try {
    out = await startRun(env, a, (b.inputs ?? {}) as Record<string, string>);
  } catch {
    // 実行を起こせなかった時は重複止めの番号を消し、同じ封筒の送り直しを受けられるようにする（500 は送り直す決まり。HUB. 規格書 第16章）
    await env.DB.prepare("DELETE FROM hub_inbox WHERE k = ?").bind(`${String(e.co)}\u0000${String(e.id)}`).run().catch(() => undefined);
    return refuse("INTERNAL", "", "実行を起こせませんでした");
  }
  console.log(JSON.stringify({ ev: "hub-run", by: a.by, repo: a.repo, workflow: a.workflow, code: out.code }));
  return reply(env, out, now());
}
