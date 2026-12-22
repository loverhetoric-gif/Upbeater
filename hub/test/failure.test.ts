/** 失敗の理由（docs/DESIGN.md「C. 失敗の理由」）。材料は、実際の失敗のログと同じ形にした作り物（このリポジトリは公開なので、ほかのリポジトリのログを入れない） */
import { describe, expect, it } from "vitest";
import { diffSentence, explainDefinition, explainFailure, publishProgress, type FailureInput } from "../src/failure";
import { clock, runKind, runProgress } from "../src/failure-store";
import { cleanTitle, fixPulls, streakOf } from "../src/timeline";
import docker from "./fixtures/docker.txt?raw";
import flutter from "./fixtures/flutter.txt?raw";
import kotlin from "./fixtures/kotlin.txt?raw";
import silent from "./fixtures/silent.txt?raw";
import a1 from "./fixtures/vitest-a1.txt?raw";
import a2 from "./fixtures/vitest-a2.txt?raw";
import b from "./fixtures/vitest-b.txt?raw";

const TEST_STEP = "手順 3「試験」が失敗しました（終了コード 1）";
const explain = (log: string, reason = TEST_STEP, kind: FailureInput["kind"] = "deploy") => explainFailure({ kind, reason, steps: null, log });
/** 1 行だけのログ */
const line = (...l: string[]) => explain(`▶ 手順 1：送る\n${l.join("\n")}\n✖ 失敗（終了コード 1）\n\n■ 結果：失敗\n`, "手順 1「送る」が失敗しました（終了コード 1）");

describe("失敗の理由：実際の失敗と同じ形のログ", () => {
  it("公開前の試験の不合格：どの試験が、何のはずで何だったか、件数、該当のログ（色の記号なし）", () => {
    const f = explain(a1);
    expect(f.what).toBe("公開前の試験が 1 件不合格でした（4000 件中）");
    expect(f.detail).toBe("公開前の試験「アプリ名を省いた時は、題名から推し量って入れる」が不合格。app が「Widget Pro」のはずが、空（undefined）でした（4000 件中 1 件）");
    expect(f.tests[0]!.file).toBe("test/orders.test.ts");
    expect(f.next).toMatch(/直してから送ってください/);
    expect(f.log.join("\n")).toContain("AssertionError: expected undefined to match object");
    expect(f.log.join("\n")).not.toMatch(/\u001b|■ 結果|✖ 失敗/);
  });

  it("同じ試験の不合格は件数が違っても同じ失敗、別の試験は別の失敗", () => {
    expect(explain(a2).what).toBe("公開前の試験が 1 件不合格でした（3988 件中）");
    expect(explain(a2).sig).toBe(explain(a1).sig);
    expect(explain(b).sig).not.toBe(explain(a1).sig);
    expect(explain(b).detail).toContain("1 件が終わらなくても");
  });

  it("Docker Desktop が起動していない", () => {
    const f = explain(docker, "手順 3「Backup and restore check」が失敗しました（終了コード 1）", null);
    expect(f).toMatchObject({ rule: "docker", what: "Mac の Docker Desktop が起動していません", retry: false });
    expect(f.next).toMatch(/起動してから/);
    expect(f.log.join("\n")).toMatch(/docker/i);
  });

  it("何も出力せずに終わった手順は、前の手順の行を理由にしない", () => {
    const f = explain(silent, "手順 4「公開先を確かめる」が失敗しました（終了コード 1）");
    expect(f.rule).toBe("silent");
    expect(f.what).toMatch(/^原因を自動で特定できませんでした/);
    expect(f.log).toEqual([]);
    expect(JSON.stringify(f)).not.toContain("前の手順の行");
  });

  it("flutter test と Kotlin の組み立て", () => {
    const f = explain(flutter, "手順 5「flutter test」が失敗しました（終了コード 1）", null);
    expect(f).toMatchObject({ rule: "test", failed: 2, total: 5, what: "試験が 2 件不合格でした（5 件中）" });
    expect(f.detail).not.toMatch(/was thrown running a test/);
    expect(explain(kotlin, "手順 5「flutter build apk」が失敗しました（終了コード 1）", null)).toMatchObject({ rule: "compile", detail: expect.stringMatching(/Compose/) });
  });
});

describe("失敗の理由：決まった原因", () => {
  it.each([
    ["src/a.ts(12,5): error TS2322: Type 'x' is not assignable to type 'y'.", "compile", /誤りが 1 件/],
    ["ios/App/View.swift:10:3: error: cannot find 'foo' in scope", "compile", /誤りが 1 件/],
    ["--- FAIL: TestClaim (0.02s)", "test", /試験が 1 件不合格/],
    ["CLOUDFLARE_API_TOKEN が登録されていません", "secret_missing", /「CLOUDFLARE_API_TOKEN」が登録されていません/],
    ["remote: HTTP 401: Bad credentials (https://api.github.com/repos)", "auth", /GitHubの認証/],
    ["getaddrinfo ENOTFOUND api.cloudflare.com", "network", /Cloudflareとの通信/],
    ["wrangler: request failed with status 503", "outage", /Cloudflareが応答していません（HTTP 503）/],
    ["API rate limit exceeded for installation (github)", "rate_limit", /GitHubの利用回数の制限/],
    ["write error: No space left on device", "disk", /空き容量/],
    ["FATAL ERROR: JavaScript heap out of memory", "memory", /メモリ/],
    ["error: No profiles for 'com.example.app' were found", "signing", /署名/],
    ["The bundle version must be higher than the previously uploaded version: '12'.", "store_version", /ビルド番号/],
    ["You must accept the latest agreement in App Store Connect.", "store_agreement", /契約/],
    ["ERROR ITMS-90034: Missing or invalid signature.", "store_rejected", /ITMS-90034/],
    ["::error::本番に未適用の移行があります", "declared", /本番に未適用の移行があります/],
    ["TypeError: x is not a function", "exception", /TypeError/],
    ["zsh: command not found: xcodegen\nsh: xcodegen: command not found", "missing_tool", /xcodegen/],
    ["使い方：tool decide | status", "usage", /書き方/],
  ])("%s", (log, rule, what) => {
    const f = line(log);
    expect(f.rule).toBe(rule);
    expect(f.what).toMatch(what);
    expect(f.next).not.toBe("");
  });

  it("どれにも当たらなければ推測せず、エラーらしい最後の行を添える", () => {
    const f = line("処理を始めます", "反映できません：対象 3 件", "おわり");
    expect(f.what).toBe("原因を自動で特定できませんでした");
    expect(f.detail).toContain("反映できません：対象 3 件");
  });

  it("合格した試験の名前にある言葉を、原因と取り違えない", () => {
    const f = explain(`▶ 手順 3：試験\nok 1 - token has expired の時は 401 Unauthorized\n${"ok 2 - ふつう\n".repeat(80)}not ok 3 - 足し算\n  ---\n  location: '/x/test/a.test.mjs:1:1'\n  failureType: 'testCodeFailure'\n  error: '1 が 2 ではない'\n  ...\n# tests 83\n# fail 1\n✖ 失敗（終了コード 1）\n`);
    expect(f).toMatchObject({ rule: "test", failed: 1, total: 83 });
    expect(f.detail).toContain("足し算");
  });

  it("ログではなく Hub・Runner が決めた理由", () => {
    const r = (reason: string) => explainFailure({ kind: null, reason, steps: null, log: "" });
    expect(r("時間超過（15 分）").what).toMatch(/15 分/);
    expect(r("Runner からの心拍が途絶えました（上限の回数に達しました）")).toMatchObject({ rule: "runner_lost", retry: true });
    expect(r("手順 4「install-ios」が失敗しました（ペアリング済みの iPhone が見つかりません。Xcode でペアリングしてください）")).toMatchObject({ what: "ペアリング済みの iPhone が見つかりません", next: "Xcode でペアリングしてください" });
    expect(r(TEST_STEP).what).toMatch(/ログが残っていません/);
    expect(explainDefinition([{ file: ".upbeater/a.yml", line: 3, message: "on がありません" }]).detail).toBe(".upbeater/a.yml:3：on がありません");
  });
});

describe("公開の手順まで進んだか", () => {
  const steps = [{ name: "試験", run: "npx vitest run" }, { name: "公開", run: "npx wrangler deploy" }, { name: "動いているか確かめる", run: "curl x" }];
  const st = (...s: string[]) => s.map((status, idx) => ({ idx, name: null, status, exit_code: null, started_at: null, finished_at: null }));
  it("前で止まった・途中・後・見分けられない", () => {
    expect(publishProgress(steps, st("failure", "skipped", "skipped"))).toBe("before");
    expect(publishProgress(steps, st("success", "failure", "skipped"))).toBe("started");
    expect(publishProgress(steps, st("success", "success", "failure"))).toBe("after");
    expect(publishProgress(steps, null)).toBe("unknown");
    expect(publishProgress([{ run: "node scripts/setup.mjs" }], st("failure"))).toBe("unknown");
  });
});

describe("文の部品", () => {
  it("期待した値と実際の値", () => {
    expect(diffSentence("expected [] to have a length of 1 but got +0")).toBe("件数が 1 のはずが、0 でした");
    expect(diffSentence("expected false to be true // Object.is equality")).toBe("「true」のはずが、「false」でした");
    expect(diffSentence("something else")).toBeNull();
  });
  it("題名の接頭辞と番号を除く・時刻は今日だけ時分", () => {
    expect(cleanTitle("fix(relay,mac): 文を直す (#12)")).toBe("文を直す");
    expect(cleanTitle("【その他】更新")).toBe("【その他】更新");
    const at = Date.UTC(2026, 11, 22, 9, 25);
    expect(clock(at, at + 60_000)).toBe("18:25");
    expect(clock(at - 86_400_000, at)).toBe("12月21日 18:25");
    expect(clock(at, at, 0)).toBe("9:25");
  });
  it("続いた失敗は成功で区切る", () => {
    const h = [5, 4, 3, 2, 1].map((number) => ({ id: `r${number}`, number, sha: "", status: "completed" as const, conclusion: "", created_at: number, updated_at: number, ok: number === 3 || number === 1 ? 1 : 0 }));
    expect(streakOf(h, 5)).toMatchObject({ streak: [{ number: 5 }, { number: 4 }], resolved: null, live: { number: 3 } });
    expect(streakOf(h, 2)).toMatchObject({ streak: [{ number: 2 }], resolved: { number: 3 }, live: { number: 1 } });
  });
  it("直す PR は、試験の名前が枝にあり、失敗の後に開いた物だけ", () => {
    const c = (pr_number: number, branch: string, created_at: number, state = "open") => ({ pr_number, branch, title: `test(relay): 直す ${pr_number}`, state, draft: 1, created_at });
    const list = [c(629, "fix/orders-settle", 200), c(1, "fix/orders-old", 50), c(2, "fix/other", 200), c(3, "fix/orders-x", 200, "merged")];
    expect(fixPulls(list, ["test/orders.test.ts"], 100)).toEqual([{ number: 629, title: "直す 629", draft: true }]);
    expect(fixPulls(list, ["test/a.test.ts"], 100)).toEqual([]);
  });
});

describe("複数のジョブの実行で、公開がどこまで進んだか", () => {
  const job = (job_key: string, status: string, steps: object[], done: string[] | null, needs: string[] = []) =>
    ({ job_key, needs: JSON.stringify(needs), status, claimed_at: done ? 1 : null, spec: JSON.stringify({ steps }), steps_json: done ? JSON.stringify(Object.fromEntries(done.map((s, idx) => [idx, { idx, status: s }]))) : null }) as any;
  const T = [{ name: "試験", run: "npm test" }];
  const P = [{ name: "公開", run: "npx wrangler deploy" }];
  it("試験のジョブで止まれば公開前。1 つ目が公開済みで 2 つ目が始まる前なら、一部だけ", () => {
    expect(runProgress([job("test", "failed", T, ["failure"]), job("deploy", "skipped", P, null, ["test"])])).toBe("before");
    expect(runProgress([job("test", "failed", T, ["failure"]), job("go", "skipped", [{ name: "実行", run: "./go.sh" }], null, ["test"])])).toBe("before");
    expect(runProgress([job("a", "succeeded", P, ["success"]), job("b", "failed", [...T, ...P], ["failure", "skipped"])])).toBe("partial");
    expect(runProgress([job("a", "succeeded", P, ["success"]), job("b", "failed", P, ["failure"])])).toBe("started");
    expect(runProgress([job("x", "failed", [{ name: "実行", run: "./go.sh" }], ["failure"])])).toBe("unknown");
  });
  it("公開ではないと決まった定義は、名前が公開らしくても公開とみなさない", () => {
    const run = { workflow_file: ".upbeater/deploy-x.yml", workflow_name: "deploy-x" };
    expect(runKind(run, [{ spec: JSON.stringify({ steps: [], kind: null }) }])).toBeNull();
    expect(runKind(run, [{ spec: JSON.stringify({ steps: [] }) }])).toBe("deploy");
  });
  it("失敗しても続ける手順ではなく、Runner が理由に書いた手順を見る", () => {
    const steps = [{ idx: 0, name: "整形の検査", status: "failure" }, { idx: 1, name: "送る", status: "failure" }] as any;
    const f = explainFailure({ kind: "deploy", reason: "手順 2「送る」が失敗しました（終了コード 1）", steps, log: "▶ 手順 1：整形の検査\nError: lint\n✖ 失敗（終了コード 1）\n▶ 手順 2：送る\nCannot connect to the Docker daemon\n✖ 失敗（終了コード 1）\n■ 結果：失敗\n" });
    expect([f.step, f.rule]).toEqual(["送る", "docker"]);
  });
});
