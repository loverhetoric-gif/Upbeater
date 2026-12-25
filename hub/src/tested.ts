/**
 * 公開の時の試験の省略（WORLD ruler. の正本 world-rulers/SPEC-878。docs/DESIGN.md「合格の証拠がある試験をくり返さない」）。
 *
 * 手順に `tested-by: .upbeater/check.yml` と書いてある時だけ働く。次の全部を確かめられた時だけ、その手順を省く：
 *   1. 動かすコミットが、既定ブランチにマージされた PR のマージのコミット
 *   2. そのコミットの中身（tree）が、PR の先頭のコミットの中身と同じ。試験・検査の定義・ロックファイルも中身に入っているので、同じ物で試験した事になる
 *   3. その先頭のコミットに、同じ検査の定義で合格した記録がある（記録は WORLD ruler. が持つ。作業した AI は書けない）
 * 1 つでも違う・確かめられない・時間内に答えが無い時は null（今までどおり試験する）。
 */
import { hubCall } from "./commons";
import type { Env } from "./env";
import { createGitHubClient, parseRepo, type GitHubClient } from "./github";
import type { Step } from "./workflow/types";

export const TEST_STATE_FORMAT = "api.worldrulers.test.state";
/** 全部の確かめにかけてよい時間。Runner の受け取りの上限（60 秒）より十分に短くする */
export const TESTED_TIMEOUT_MS = 20_000;

export interface Evidence {
  /** 照らした検査の定義 */
  file: string;
  /** 試験の実行の番号 */
  run: string;
  /** 試験した PR の先頭のコミット */
  head: string;
  pr: number;
  place: "mac" | "cloud";
}

const SHA = /^[0-9a-f]{40}$/;
/** 記録に出す文字はこの形だけ（手順の文に入れるので、記号を通さない） */
const RUN_ID = /^[A-Za-z0-9_-]{1,80}$/;

type Ask = (repo: string, sha: string) => Promise<Record<string, unknown> | null>;

async function look(gh: GitHubClient, ask: Ask, fullName: string, defaultBranch: string, sha: string): Promise<Evidence | null> {
  if (!SHA.test(sha)) return null;
  const ref = parseRepo(fullName);
  const [numbers, tree] = await Promise.all([gh.listCommitPulls(ref, sha), gh.getCommitTree(ref, sha)]);
  for (const n of numbers.slice(0, 3)) {
    const p = await gh.getPull(ref, n);
    if (!p.merged || p.merge_commit_sha !== sha || p.base_ref !== defaultBranch || !SHA.test(p.head_sha)) continue;
    if ((await gh.getCommitTree(ref, p.head_sha)) !== tree) return null;
    const b = await ask(fullName, p.head_sha);
    if (!b || b.state !== "passed" || typeof b.run !== "string" || !RUN_ID.test(b.run) || typeof b.file !== "string") return null;
    return { file: b.file, run: b.run, head: p.head_sha, pr: n, place: b.place === "cloud" ? "cloud" : "mac" };
  }
  return null;
}

/** そのコミットの合格の証拠。無い・確かめられない時は null（投げない） */
export async function testedEvidence(env: Env, fullName: string, defaultBranch: string, sha: string, o: { gh?: GitHubClient; ask?: Ask; timeoutMs?: number } = {}): Promise<Evidence | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ask: Ask = o.ask ?? ((repo, s) => hubCall(env, TEST_STATE_FORMAT, { repo, sha: s }));
    return await Promise.race([
      look(o.gh ?? createGitHubClient(env), ask, fullName, defaultBranch, sha),
      new Promise<null>((ok) => {
        timer = setTimeout(() => ok(null), o.timeoutMs ?? TESTED_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    console.log(JSON.stringify({ ev: "tested-evidence-failed", repo: fullName, sha: sha.slice(0, 12), error: e instanceof Error ? e.name.slice(0, 40) : "unknown" }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 合格の証拠で省ける手順があるか */
export const hasTestedStep = (steps: readonly Step[]): boolean => steps.some((s) => s.kind === "run" && !!s.testedBy);

/** 証拠と同じ検査の定義を指す手順だけを、省いた根拠を実行の記録に書く 1 行に置き換える。ほかの手順は変えない */
export function skipTested(steps: readonly Step[], ev: Evidence): Step[] {
  return steps.map((s) => {
    if (s.kind !== "run" || s.testedBy !== ev.file) return s;
    const why = `同じ中身が合格済みのため、試験を省きました（PR #${ev.pr} の ${ev.head.slice(0, 12)}・${ev.place === "cloud" ? "クラウド" : "Mac"}で実行・記録 ${ev.run}）`;
    const { workingDirectory: _dir, ...rest } = s;
    return { ...rest, run: `echo '${why}'` };
  });
}
