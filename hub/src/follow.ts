/**
 * ほかのリポジトリへのマージで起こす実行（固定の一覧。docs/DESIGN.md「マージ後の Mac・iPhone の組み立てと入れ替え」）。
 * 常駐の部品（HeavyWorker の起動役・Sweeper.）は入れ替えの定義が WORLD ruler. 側にあるので、GitHub の画面などで直接マージした時も
 * 定期実行の控えを待たずに、この場で起こす。
 */
import { COMPONENT_UPDATE } from "./apptargets";
import { coordinatorCall, type EventOutcome } from "./coordinator";
import type { Env, RepoRow } from "./env";

const PUSH_FOLLOW: Record<string, { repo: string; workflow: string }> = {
  "loverhetoric-gif/heavyworker.": { repo: "loverhetoric-gif/world-rulers.", workflow: COMPONENT_UPDATE },
  "loverhetoric-gif/sweeper.": { repo: "loverhetoric-gif/world-rulers.", workflow: COMPONENT_UPDATE },
};

/** 既定の枝への push なら、一覧の定義を同じ利用者のリポジトリで起こす。失敗しても受け付けは続ける（定期実行が拾う） */
export async function startFollowers(env: Env, pushed: RepoRow[], ref: string): Promise<void> {
  for (const src of pushed) {
    const to = PUSH_FOLLOW[src.full_name];
    if (!to || ref !== `refs/heads/${src.default_branch}`) continue;
    try {
      const repo = await env.DB.prepare("SELECT * FROM repos WHERE full_name = ? AND owner_id = ?").bind(to.repo, src.owner_id).first<RepoRow>();
      if (!repo) continue;
      // inputs は渡さない：定義は mode が無ければ update で、手の実行（戻した後の止め・初めての登録を越える）にならない
      const r = await coordinatorCall<EventOutcome>(env, repo.id, "/event", {
        event: { kind: "manual", ref: `refs/heads/${repo.default_branch}`, branch: repo.default_branch, sha: null, actor: "hub:push", isFork: false, workflowFile: to.workflow },
        useDefaultBranch: true,
      });
      console.log(JSON.stringify({ ev: "push-follow", from: src.full_name, status: r.status }));
    } catch {
      console.error("マージに続く実行を起こせませんでした");
    }
  }
}
