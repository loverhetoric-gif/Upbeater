/**
 * 登録の一覧と、何も付いていない登録を外す処理（管理 API 用）
 * 外す処理は、秘密や定義を一緒に消さない。何か 1 件でも付いていれば断る。
 */
import type { Env, RepoRow } from "./env";

/**
 * 登録に付く物の表と、件数の条件（repos の行と突き合わせる）。
 * リポジトリを指す列を持つ表は、すべてここに入れる（漏れは test/admin-registrations.test.ts が落とす）
 */
export const ATTACHED: Record<string, string> = {
  workflows: "workflows WHERE workflows.repo_id = repos.id",
  schedules: "schedules WHERE schedules.workflow_id IN (SELECT id FROM workflows WHERE workflows.repo_id = repos.id)",
  secrets: "secrets WHERE secrets.repo_id = repos.id",
  secret_forms: "secret_forms WHERE secret_forms.repo_id = repos.id",
  dist_settings: "dist_settings WHERE dist_settings.repo_id = repos.id",
  dist_targets: "dist_targets WHERE dist_targets.repo_id = repos.id",
  runs: "runs WHERE runs.repo_id = repos.id",
  jobs: "jobs WHERE jobs.repo_id = repos.id",
  releases: "releases WHERE releases.repo_id = repos.id",
  installs: "installs WHERE installs.repo_id = repos.id",
  auto_merges: "auto_merges WHERE auto_merges.repo_id = repos.id",
  cases: "cases WHERE cases.repo_id = repos.id",
  check_updates: "check_updates WHERE check_updates.repo_id = repos.id",
  requested_refs: "requested_refs WHERE requested_refs.repo_full_name = repos.full_name",
  notify_settings: "notify_settings WHERE notify_settings.repo_full_name = repos.full_name",
  notify_events: "notify_events WHERE notify_events.repo_full_name = repos.full_name",
};

/** 操作の記録は件数を返すだけで、外すのは止めない（登録の解除の記録もここに残す。行は消さない） */
export const HISTORY_ONLY: Record<string, string> = {
  operations: "operations WHERE operations.repo_id = repos.id",
};

const countColumns = (tables: Record<string, string>) =>
  Object.entries(tables)
    .map(([name, from]) => `(SELECT COUNT(*) FROM ${from}) AS ${name}`)
    .join(", ");

type Counts = Record<string, number>;

export interface Registration {
  id: string;
  full_name: string;
  default_branch: string;
  paused: boolean;
  created_at: number;
  counts: Counts;
  secret_names: string[];
  empty: boolean;
}

export async function listRegistrations(env: Env, owner: string): Promise<{ repos: Registration[]; shared_secret_names: string[] }> {
  const rows = await env.DB.prepare(`SELECT id, full_name, default_branch, paused, created_at, ${countColumns({ ...ATTACHED, ...HISTORY_ONLY })} FROM repos WHERE owner_id = ? ORDER BY full_name`)
    .bind(owner)
    .all<Record<string, unknown>>();
  // 名前だけを読む（値・暗号文は読まない）。repo_id が空の物は全登録共通
  const secrets = await env.DB.prepare("SELECT repo_id, name FROM secrets WHERE repo_id IN (SELECT id FROM repos WHERE owner_id = ?1) OR (repo_id = '' AND owner_id = ?1) ORDER BY name")
    .bind(owner)
    .all<{ repo_id: string; name: string }>();
  const namesOf = (repoId: string) => secrets.results.filter((s) => s.repo_id === repoId).map((s) => s.name);
  return {
    repos: rows.results.map((r) => {
      const counts = Object.fromEntries(Object.keys({ ...ATTACHED, ...HISTORY_ONLY }).map((k) => [k, Number(r[k])]));
      return {
        id: String(r.id),
        full_name: String(r.full_name),
        default_branch: String(r.default_branch),
        paused: Boolean(r.paused),
        created_at: Number(r.created_at),
        counts,
        secret_names: namesOf(String(r.id)),
        empty: Object.keys(ATTACHED).every((k) => counts[k] === 0),
      };
    }),
    shared_secret_names: namesOf(""),
  };
}

/** 何も付いていなければ外す。件数の確認と削除を 1 つの文で行う（間に物が増えても消さない） */
export async function removeEmptyRegistration(env: Env, repo: RepoRow): Promise<{ removed: true } | { removed: false; counts: Counts }> {
  const empty = Object.values(ATTACHED)
    .map((from) => `NOT EXISTS (SELECT 1 FROM ${from})`)
    .join(" AND ");
  const r = await env.DB.prepare(`DELETE FROM repos WHERE id = ? AND owner_id = ? AND full_name = ? AND ${empty}`).bind(repo.id, repo.owner_id, repo.full_name).run();
  if (r.meta.changes > 0) return { removed: true };
  const counts = await env.DB.prepare(`SELECT ${countColumns(ATTACHED)} FROM repos WHERE id = ?`).bind(repo.id).first<Counts>();
  return { removed: false, counts: counts ?? {} };
}
