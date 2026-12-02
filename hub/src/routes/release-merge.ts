/**
 * POST /v1/release-merge
 * 外部の承認の仕組み（WORLD ruler. の release）が、承認後にマージを依頼するエンドポイント。
 * - 認証は MCP と同じ（接続用トークン upb_m_ か OAuth の upb_at_）
 * - 本体は {repo, number, request_id}。登録済みのリポジトリだけを、mergePrOp で request_id 付きに実行する
 * - 同じ request_id の再依頼は、完了済みなら完了済みの結果を返す（二重にマージしない）
 * - 答えは {ok:true, merged:true, note?} か {ok:false, reason}。値・トークンは出さない
 */
import type { Env } from "../env";
import { mergePrOp } from "../gitops";
import { createGitHubClient } from "../github";
import { refusalText, REFUSALS, type RefusalBody } from "../refusal";
import { HttpError, int, json, readJson, str } from "../http";
import { authenticateMcp } from "../oauth";

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REQUEST_ID = /^[A-Za-z0-9:_.-]{1,100}$/;

/** 認証・依頼の形で断る時も、4 点（何を・なぜ・今の状態・進め方）を返す */
function refused(target: { repo: string; number?: number }, body: RefusalBody): string {
  return refusalText(target, body);
}

export async function handleReleaseMerge(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  let owner: string;
  try {
    owner = await authenticateMcp(req, env);
  } catch {
    return json(
      {
        ok: false,
        reason: refused(
          { repo: "リクエストされたリポジトリ" },
          {
            reason: "Upbeater への接続用トークンが正しくない、または期限が切れています。誰の依頼か確かめられない依頼では、マージはしません",
            next: "WORLD ruler. の Worker に設定している Upbeater の接続用トークン（UPBEATER_MERGE_TOKEN）を、新しいものに入れ替えてから、もう一度マージの承認を求めてください",
          },
        ),
      },
      401,
    );
  }
  let repo: string;
  let number: number;
  let requestId: string;
  try {
    const b = await readJson(req);
    repo = str(b.repo, "repo", { max: 201, pattern: REPO });
    number = int(b.number, "number", 1);
    requestId = str(b.request_id, "request_id", { max: 100, pattern: REQUEST_ID });
  } catch (e) {
    if (e instanceof HttpError) return json({ ok: false, reason: refused({ repo: "リクエストされたリポジトリ" }, REFUSALS.invalidInput(e.message)) }, 400);
    throw e;
  }
  // 登録済みのリポジトリか（この利用者のもの）は mergePrOp が確かめる。request_id を必ず付けて渡す
  const r = await mergePrOp({ env, gh: createGitHubClient(env), owner_id: owner }, { repo, number, request_id: requestId });
  if (r.ok) {
    const note = r.duplicate ? "同じ依頼 ID の完了済みの結果を返しました" : r.resumed ? "前回止まったフェーズから続けて完了しました" : undefined;
    return json({ ok: true, merged: r.result.merged === true, ...(note ? { note } : {}) });
  }
  // どの理由でも 4 点（何を・なぜ・今の状態・進め方）にする。マージの手前で起きた失敗（依頼 ID の食い違い・内部エラー・GitHub に届かない）も同じ
  const four = r.reason.includes("理由：") && r.reason.includes("現状：") && r.reason.includes("進め方：");
  const reason = four
    ? r.reason
    : refusalText(
        { repo, number },
        r.code === "request_id_conflict" ? REFUSALS.requestIdConflict() : r.code === "internal_error" ? REFUSALS.internal() : r.code === "github_unavailable" ? REFUSALS.githubBusy() : REFUSALS.other(r.reason, r.retryable),
      );
  return json({ ok: false, merged: false, reason, code: r.code, retryable: r.retryable, needs_human: r.needs_human });
}
