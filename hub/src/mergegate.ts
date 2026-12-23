/**
 * マージをほかの仕組みに任せるリポジトリ（docs/DESIGN.md「マージを WORLD ruler. だけに任せるリポジトリ」）
 * 設定（wrangler.jsonc の vars）に書いたリポジトリでは、設定に書いた口からのマージを、理由と代わりの出し方を付けて断る。
 * - 設定を変えられるのは main に入る変更だけ。MCP・管理 API には切り替えを置かない（AI が自分で切り替えて抜けられないようにする）
 * - 設定が無ければ何も断らない
 */
import type { Env } from "./env";

/** マージの口。/v1/release-merge は merge_pr と同じ処理なので merge_pr に含む */
export const MERGE_ENTRIES = ["auto_merge", "merge_pr", "ship_change"] as const;
export type MergeEntry = (typeof MERGE_ENTRIES)[number];

type GateEnv = Pick<Env, "MERGE_GATE_REPOS" | "MERGE_GATE_ENTRIES">;

const list = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
/** 大文字小文字と末尾のピリオドの違いは同じリポジトリとみなす（GitHub の別名） */
const key = (full: string): string => full.toLowerCase().replace(/\.+$/, "");

/** この口からのマージを断るリポジトリか。対象は owner/name か、持ち主の全部を指す owner/* */
export function mergeGated(env: GateEnv, entry: MergeEntry, repoFull: string): boolean {
  if (!list(env.MERGE_GATE_ENTRIES).includes(entry)) return false;
  const repo = key(repoFull);
  return list(env.MERGE_GATE_REPOS).some((p) => (p.endsWith("/*") ? repo.startsWith(p.slice(0, -1)) : key(p) === repo));
}

/** このリポジトリで断る口の一覧（list_repos に出す） */
export function gatedEntries(env: GateEnv, repoFull: string): MergeEntry[] {
  return MERGE_ENTRIES.filter((e) => mergeGated(env, e, repoFull));
}
