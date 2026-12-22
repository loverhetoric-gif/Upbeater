/**
 * 実行が「送れた」かの判定（docs/DESIGN.md「送っていない実行を「済」にしない」）。
 * 送れたとみなすのは、最後のジョブ（ほかのジョブの needs に無いジョブ）が 1 つでも成功した時だけ。
 * 送り判定のジョブだけが成功した実行・すべて skipped の実行は「見送り」
 */
import type { JobRow } from "./env";

type J = Pick<JobRow, "job_key" | "needs" | "status">;

/** 最後のジョブ（ほかのジョブが待っていないジョブ） */
export function leafJobs<T extends J>(jobs: T[]): T[] {
  const needed = new Set(jobs.flatMap((j) => JSON.parse(j.needs) as string[]));
  return jobs.filter((j) => !needed.has(j.job_key));
}

export const delivered = (jobs: J[]): boolean => leafJobs(jobs).some((j) => j.status === "succeeded");

/** 同じ判定の SQL（run は runs の別名）。成功で終わった実行に付けて使う */
export const deliveredSql = (run: string): string =>
  `EXISTS (SELECT 1 FROM jobs dj WHERE dj.run_id = ${run}.id AND dj.status = 'succeeded'
     AND NOT EXISTS (SELECT 1 FROM jobs dk, json_each(dk.needs) dn WHERE dk.run_id = dj.run_id AND dn.value = dj.job_key))`;
