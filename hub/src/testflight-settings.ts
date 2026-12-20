/**
 * TestFlight のまとめ送りの待ち時間の設定と、手動の送信（DESIGN.md「TestFlight のまとめ送り」の「待ち時間の設定と手動の送信」）。
 *
 * - 設定の正は Runner の Mac の ~/.upbeater/testflight/config.json（送り判定 upbeater-testflight が読む）。
 *   Hub は最後に頼まれた値を R2（BLOBS）に控え、Mac へは Upbeater の定義 .upbeater/testflight-settings.yml の手動実行で渡す
 *   （ジョブの inputs で運ぶだけ。新しい受け口は作らない）。定義を置くリポジトリは wrangler の vars TESTFLIGHT_SETTINGS_REPO
 * - 範囲の検査は runner/scripts/upbeater-testflight.mjs の validateWait と同じ（両方で確かめる。Mac の側でも範囲外は書かない）
 * - 特定のアプリに依存しない：アプリは登録名（リポジトリの名前）で持ち、大文字小文字の違いは同じアプリ
 */
import type { Env } from "./env";

export const WAIT_LIMITS = { quiet_min: 0, quiet_max: 240, max_min: 10, max_max: 1440 } as const;
/** 既定（2026-12-19 実測から。判定の間隔 10 分・静けさ 20 分・最長 60 分） */
export const WAIT_DEFAULTS = { quiet_minutes: 20, max_wait_minutes: 60 } as const;
export const SETTINGS_WORKFLOW = ".upbeater/testflight-settings.yml";
export const TESTFLIGHT_WORKFLOW = ".upbeater/testflight.yml";

export interface Wait {
  quiet_minutes: number;
  max_wait_minutes: number;
}
export interface WaitSettings {
  default: Wait;
  apps: Record<string, Wait>;
  updated_at: number | null;
  /** Mac へ渡した実行の番号（Upbeater の定義のリポジトリの中の番号） */
  applied_run: number | null;
}
export interface WaitPatch {
  default?: Wait;
  apps?: Record<string, Wait | null>;
}

/** 登録名を比べる形にする（world-rulers. と WORLD-rulers. は同じアプリ） */
export function appKey(name: string): string {
  return String(name ?? "").trim().toLowerCase();
}

/** 正しければ null、外れていれば理由（日本語） */
export function validateWait(w: Partial<Wait> | null | undefined): string | null {
  const q = w?.quiet_minutes;
  const m = w?.max_wait_minutes;
  const L = WAIT_LIMITS;
  if (!Number.isInteger(q) || (q as number) < L.quiet_min || (q as number) > L.quiet_max) return `静けさの待ちは ${L.quiet_min}〜${L.quiet_max} 分の整数で指定してください`;
  if (!Number.isInteger(m) || (m as number) < L.max_min || (m as number) > L.max_max) return `最長の待ちは ${L.max_min}〜${L.max_max} 分の整数で指定してください`;
  if ((m as number) < (q as number)) return "最長の待ちは静けさの待ち以上にしてください";
  return null;
}

/** 頼まれた変更を確かめ、Mac へ渡す形（upbeater-testflight settings set の JSON）と、控えの新しい値を作る */
export function planPatch(cur: WaitSettings, raw: unknown): { ok: true; patch: WaitPatch; next: WaitSettings } | { ok: false; error: string } {
  const p = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if (p.default === undefined && p.apps === undefined) return { ok: false, error: "default か apps のどちらかを指定してください" };
  const patch: WaitPatch = {};
  const next: WaitSettings = { ...cur, default: { ...cur.default }, apps: { ...cur.apps } };
  if (p.default !== undefined) {
    const d = p.default as Partial<Wait>;
    const w = { quiet_minutes: d?.quiet_minutes, max_wait_minutes: d?.max_wait_minutes } as Wait;
    const e = validateWait(w);
    if (e) return { ok: false, error: `全体の設定：${e}` };
    patch.default = w;
    next.default = w;
  }
  if (p.apps !== undefined) {
    if (!p.apps || typeof p.apps !== "object" || Array.isArray(p.apps)) return { ok: false, error: "apps は { 登録名: { quiet_minutes, max_wait_minutes } | null } の形で指定してください" };
    const entries = Object.entries(p.apps as Record<string, unknown>);
    if (entries.length > 20) return { ok: false, error: "一度に変えられるアプリは 20 件までです" };
    patch.apps = {};
    for (const [name, v] of entries) {
      const k = appKey(name);
      if (!/^[a-z0-9._-]{1,100}$/.test(k)) return { ok: false, error: `アプリの名前が正しくありません：${name}` };
      if (v === null) {
        patch.apps[k] = null;
        delete next.apps[k];
        continue;
      }
      const o = v as Partial<Wait>;
      const w = { quiet_minutes: o?.quiet_minutes, max_wait_minutes: o?.max_wait_minutes } as Wait;
      const e = validateWait(w);
      if (e) return { ok: false, error: `${name}：${e}` };
      patch.apps[k] = w;
      next.apps[k] = w;
    }
  }
  return { ok: true, patch, next };
}

/** このアプリに効く値 */
export function effectiveWait(s: WaitSettings, app: string): Wait & { source: "app" | "default" } {
  const o = s.apps[appKey(app)];
  return o ? { ...o, source: "app" } : { ...s.default, source: "default" };
}

const key = (owner: string) => `settings/testflight-wait/${owner}.json`;

export async function loadWaitSettings(env: Env, owner: string): Promise<WaitSettings> {
  const empty: WaitSettings = { default: { ...WAIT_DEFAULTS }, apps: {}, updated_at: null, applied_run: null };
  try {
    const o = await env.BLOBS.get(key(owner));
    if (!o) return empty;
    const j = JSON.parse(await o.text()) as Partial<WaitSettings>;
    const d = j.default && !validateWait(j.default) ? j.default : empty.default;
    const apps: Record<string, Wait> = {};
    for (const [k, v] of Object.entries(j.apps ?? {})) if (!validateWait(v)) apps[appKey(k)] = v;
    return { default: d, apps, updated_at: typeof j.updated_at === "number" ? j.updated_at : null, applied_run: typeof j.applied_run === "number" ? j.applied_run : null };
  } catch {
    return empty; // 控えが壊れていても既定を返す（Mac の側は自分の config.json で動く）
  }
}

export async function saveWaitSettings(env: Env, owner: string, s: WaitSettings): Promise<void> {
  await env.BLOBS.put(key(owner), JSON.stringify(s), { httpMetadata: { contentType: "application/json" } });
}

/** 同じアプリの TestFlight の実行（手動）が待ち・実行中か（2 本目を起こさない）。10 分ごとの定期の判定だけの実行は送る実行ではないので数えない */
export async function activeTestflightRun(env: Env, repoId: string): Promise<{ number: number; status: string } | null> {
  return (
    (await env.DB.prepare("SELECT number, status FROM runs WHERE repo_id = ? AND workflow_file = ? AND status != 'completed' AND event != 'schedule' ORDER BY number DESC LIMIT 1")
      .bind(repoId, TESTFLIGHT_WORKFLOW)
      .first<{ number: number; status: string }>()) ?? null
  );
}

/**
 * 前回 TestFlight へ送れた版（送るジョブが成功した最後の実行の版）。見送りだけの実行は数えない。無ければ null
 */
export async function lastSentSha(env: Env, repoId: string): Promise<string | null> {
  const r = await env.DB.prepare(
    "SELECT r.sha FROM runs r WHERE r.repo_id = ? AND r.workflow_file = ? AND r.status = 'completed' AND r.conclusion = 'success' AND EXISTS (SELECT 1 FROM jobs j WHERE j.run_id = r.id AND j.status = 'succeeded') ORDER BY r.number DESC LIMIT 1",
  )
    .bind(repoId, TESTFLIGHT_WORKFLOW)
    .first<{ sha: string }>();
  return r?.sha ?? null;
}
