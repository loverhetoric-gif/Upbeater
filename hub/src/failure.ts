/**
 * 失敗の理由（docs/DESIGN.md「C. 失敗の理由」）。
 * 失敗した手順のログ（秘密情報は伏せた後）だけを材料に、決まった規則で抜き出す。AI の API は使わない。推測しない。
 * このモジュールは Workers に依存しない。
 */
import type { SendKind } from "./env";
import type { StepState } from "./routes/runner";

/** 規則を変えたら上げる（保存した分析の結果を作り直す） */
export const FAILURE_VERSION = 1;

export interface FailedTest {
  name: string;
  file?: string;
  /** 期待した値と実際の値を文にした物 */
  diff?: string;
}

export interface Failure {
  v: number;
  /** 規則の種類（"unknown" は当たらなかった物） */
  rule: string;
  /** 失敗した手順の名前と番号（1 から） */
  step: string | null;
  step_no: number | null;
  /** 何で失敗したか（1 文） */
  what: string;
  /** どの試験・処理か、期待した値と実際の値 */
  detail: string | null;
  tests: FailedTest[];
  failed: number | null;
  total: number | null;
  /** 次にすること */
  next: string;
  /** やり直しで直る見込み（分からなければ null） */
  retry: boolean | null;
  /** 原因の行 */
  log: string[];
  /** 同じ失敗かを見分ける値（件数は含めない） */
  sig: string;
}

export interface FailureInput {
  kind: SendKind | null;
  reason: string | null;
  steps: StepState[] | null;
  /** ログの全文（無ければ空） */
  log: string;
  /** ログはあるが読めなかった */
  unreadable?: boolean;
}

type Found = Partial<Failure> & Pick<Failure, "rule" | "what">;

// ───────── ログの整形 ─────────

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** Runner が書く行（手順の中身ではない） */
const RUNNER_LINE = /^(▶ |✔ 成功（|✖ 失敗（|■ 結果：|\[ログの欠落：)/;

/** 色の記号・進み具合の書き直しを除き、作業場所の長いパスを縮める */
export function cleanLine(l: string): string {
  const s = l.replace(ANSI, "");
  const cr = s.replace(/\r+$/, "").lastIndexOf("\r");
  return (cr >= 0 ? s.slice(cr + 1) : s)
    .replace(/(file:\/\/)?\/[^\s'"]*\/work-[0-9a-f]+\/[^/\s'"]+\/work\//g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .trimEnd();
}

/** 失敗した手順のログだけを取り出す。手順の見出しが見つからなければ全体 */
export function failedSegment(log: string, stepNo: number | null): string[] {
  let from = 0;
  if (stepNo !== null) {
    const m = [...log.matchAll(new RegExp(`^▶ 手順 ${stepNo}：.*$`, "gm"))].pop();
    if (m) from = m.index + m[0].length;
  }
  let to = log.length;
  const end = log.slice(from).search(/^✖ 失敗（/m);
  if (end >= 0) to = from + end;
  return log.slice(from, to).split("\n").map(cleanLine).filter((l) => !RUNNER_LINE.test(l));
}

const nonEmpty = (lines: string[]) => lines.filter((l) => l.trim() !== "");
const clip = (s: string, n = 240) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const block = (lines: string[], at: number, n: number) => nonEmpty(lines.slice(at, at + n)).slice(0, 14).map((l) => clip(l));

// ───────── 期待した値と実際の値 ─────────

function value(v: string): string {
  const s = v.trim();
  if (s === "undefined" || s === "null") return `空（${s}）`;
  if (s === "[]" || s === "{}" || s === "''" || s === '""') return `空（${s}）`;
  return `「${clip(s, 100)}」`;
}

/** 「expected A to …B」を日本語の文にする。形が違えば null */
export function diffSentence(message: string): string | null {
  const m = message.replace(/\s*\/\/ Object\.is equality\s*$/, "").trim();
  const len = /expected (.+) to have a length of (\d+) but got \+?(\d+)/.exec(m);
  if (len) return `件数が ${len[2]} のはずが、${len[3]} でした`;
  const r = /expected (.+?) to (match object|deeply equal|strictly equal|equal|be|contain|include|match) (.+)$/.exec(m);
  if (!r) return null;
  const [, actual, how, expected] = r as unknown as [string, string, string, string];
  // 項目が 1 つだけの物は、項目の名前と値で書く（{ app: 'WORLD ruler.' } → app が「WORLD ruler.」）
  const one = /^\{ ([\w$]+): (?:'([^']*)'|"([^"]*)"|([\w.+-]+)) \}$/.exec(expected.trim());
  const want = one ? `${one[1]} が「${one[2] ?? one[3] ?? one[4]}」` : value(expected);
  if (how === "contain" || how === "include" || how === "match") return `${value(expected)}を含むはずが、${value(actual)}でした`;
  return `${want}のはずが、${value(actual)}でした`;
}

/** 長い前置きを除いた試験の名前 */
const shortName = (n: string) => n.split(" > ").pop()!.trim();
const fileName = (p: string) => p.replace(/^.*\/((?:test|tests|spec|__tests__|dist-test|lib|src)\/)/, "$1");

// ───────── 試験の不合格 ─────────

interface TestsFound {
  tests: FailedTest[];
  failed: number;
  total: number | null;
  log: string[];
  /** 解析が全体を見て不合格と数えた試験の道具 */
  tool: string;
}

function vitest(lines: string[]): TestsFound | null {
  const start = lines.findLastIndex((l) => /⎯ Failed (Tests|Suites) \d+ ⎯/.test(l));
  let sum: RegExpExecArray | null = null;
  for (let i = lines.length - 1; i >= 0 && !sum; i--) sum = /^\s+Tests\s+(\d+) failed.*\((\d+)\)\s*$/.exec(lines[i]!);
  const tests: FailedTest[] = [];
  let first = -1;
  for (let i = Math.max(0, lines.findIndex((l) => /⎯ Failed (Tests|Suites) \d+ ⎯/.test(l))); i < lines.length; i++) {
    const f = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)(?:\s+>\s+(.+?)|\s+\[.*\])?\s*$/.exec(lines[i]!);
    if (!f) continue;
    if (first < 0) first = i;
    const near = lines.slice(i + 1, i + 14);
    // 同じ理由で並んだ不合格は、見出しが続いた後に理由が 1 回出る
    const err = near.find((l) => /\bexpected .+ to /.test(l)) ?? near.find((l) => /^\w*(Error|Exception)\b.*:/.test(l));
    const diff = err ? (diffSentence(err.replace(/^\w+: /, "")) ?? `${clip(err, 160)}`) : undefined;
    const name = f[2] ?? f[1]!;
    if (!tests.some((t) => t.file === f[1] && t.name === name)) tests.push({ name, file: f[1]!, ...(diff ? { diff } : {}) });
  }
  if (tests.length === 0 || (start < 0 && !sum)) return null;
  return { tests, failed: sum ? Number(sum[1]) : tests.length, total: sum ? Number(sum[2]) : null, log: block(lines, first, 24), tool: "vitest" };
}

function nodeTest(lines: string[]): TestsFound | null {
  const tests: FailedTest[] = [];
  let first = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+ - (.+)$/.exec(lines[i]!);
    if (!m || /# (SKIP|TODO)\b/i.test(m[2]!)) continue;
    const end = lines.findIndex((l, k) => k > i && l.trim() === "...");
    const body = lines.slice(i + 1, end < 0 ? i + 60 : end);
    // 中の試験の失敗を数えただけの親は除く
    if (body.some((l) => /failureType: 'subtestsFailed'/.test(l))) continue;
    if (first < 0) first = i;
    const loc = /location: '(.+?)(?::\d+)*'/.exec(body.find((l) => /^\s*location:/.test(l)) ?? "")?.[1];
    const join = (sign: string) => body.filter((l) => new RegExp(`^\\s*\\${sign} `).test(l) && !/actual - expected/.test(l)).map((l) => l.trim().slice(1).trim()).join(" ");
    const [want, got] = [join("-"), join("+")];
    const e = body.findIndex((l) => /^\s*error:/.test(l));
    const errText = e < 0 ? "" : (/error: '(.+)'$/.exec(body[e]!.trim())?.[1] ?? body[e + 1]?.trim() ?? "");
    const diff = want || got ? `${value(want || "空")}のはずが、${value(got || "空")}でした` : errText ? clip(errText, 160) : undefined;
    tests.push({ name: m[2]!.trim(), ...(loc ? { file: fileName(loc) } : {}), ...(diff ? { diff } : {}) });
  }
  if (tests.length === 0) return null;
  const num = (k: string) => {
    const l = lines.findLast((x) => new RegExp(`^(#|ℹ) ${k} \\d+$`).test(x));
    return l ? Number(l.split(" ").pop()) : null;
  };
  return { tests, failed: num("fail") ?? tests.length, total: num("tests"), log: block(lines, first, 22), tool: "node" };
}

function flutterTest(lines: string[]): TestsFound | null {
  const tests: FailedTest[] = [];
  let first = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\d\d:\d\d \+\d+(?: ~\d+)? -\d+: (.+) \[E\]$/.exec(lines[i]!);
    if (!m) continue;
    if (first < 0) first = i;
    let name = m[1]!.trim();
    let file: string | undefined;
    const p = /^(?:loading )?(\S+_test\.dart)(?:: (.+))?$/.exec(name);
    if (p) [file, name] = [fileName(p[1]!), p[2] ?? `${fileName(p[1]!)} の読み込み`];
    const listed = lines.find((l) => /^\s+\S+_test\.dart: /.test(l) && l.trim().endsWith(`: ${name}`));
    if (listed) file = fileName(listed.trim().split(": ")[0]!);
    // 理由は [E] の前（画面の試験）か後（普通の試験）に出る
    const near = [...lines.slice(i + 1, i + 12), ...lines.slice(Math.max(0, i - 45), i)];
    const want = near.find((l) => /^\s*Expected: /.test(l));
    const got = near.find((l) => /^\s*Actual: /.test(l));
    const thrown = near.find((l) => /^(The following .+ was thrown|\s*(?:\w*Exception|\w*Error)\b.*:)/.test(l));
    // 「The following 〜 was thrown」は、次の行が理由
    const thrownText = thrown && /was thrown/.test(thrown) ? (near[near.indexOf(thrown) + 1]?.trim() || thrown) : thrown;
    const diff = want && got ? `${value(want.replace(/^\s*Expected: /, ""))}のはずが、${value(got.replace(/^\s*Actual: /, ""))}でした` : thrownText ? clip(thrownText.trim(), 160) : undefined;
    tests.push({ name, ...(file ? { file } : {}), ...(diff ? { diff } : {}) });
  }
  if (tests.length === 0) return null;
  let total: number | null = null;
  const last = lines.findLast((l) => /^\d\d:\d\d \+\d+/.test(l));
  const n = last ? /^\d\d:\d\d \+(\d+)(?: ~(\d+))?(?: -(\d+))?/.exec(last) : null;
  if (n) total = Number(n[1]) + Number(n[2] ?? 0) + Number(n[3] ?? 0);
  return { tests, failed: n?.[3] ? Number(n[3]) : tests.length, total, log: block(lines, first, 14), tool: "flutter" };
}

function goTest(lines: string[]): TestsFound | null {
  const names = lines.flatMap((l, i) => {
    const m = /^\s*--- FAIL: (\S+)/.exec(l);
    return m ? [{ name: m[1]!, i }] : [];
  });
  // 中の試験がある物は、親を数えない
  const leaf = names.filter((n) => !names.some((o) => o.name.startsWith(`${n.name}/`)));
  if (leaf.length === 0) return null;
  const tests = leaf.map((n): FailedTest => {
    const m = lines.slice(n.i + 1, n.i + 6).map((l) => /^\s+(\S+_test\.go):\d+: (.+)$/.exec(l)).find(Boolean);
    return { name: n.name, ...(m ? { file: m[1]!, diff: clip(m[2]!, 160) } : {}) };
  });
  return { tests, failed: tests.length, total: null, log: block(lines, leaf[0]!.i, 10), tool: "go" };
}

function otherTests(lines: string[]): TestsFound | null {
  const tests: FailedTest[] = [];
  let first = -1;
  lines.forEach((l, i) => {
    const py = /^FAILED (\S+?)::(\S+)(?: - (.+))?$/.exec(l);
    const xc = /^(?:Test Case '-\[(.+?)\]' failed|✘ Test "?(.+?)"? (?:failed|recorded an issue))/.exec(l);
    const name = py ? py[2]! : (xc?.[1] ?? xc?.[2]);
    if (!name || tests.some((t) => t.name === name)) return;
    if (first < 0) first = i;
    tests.push({ name, ...(py ? { file: py[1]! } : {}), ...(py?.[3] ? { diff: clip(py[3], 160) } : {}) });
  });
  if (tests.length === 0) return null;
  const py = lines.findLast((l) => /^=+ .*\d+ failed/.test(l));
  const count = (w: string) => Number(new RegExp(`(\\d+) ${w}`).exec(py ?? "")?.[1] ?? 0);
  return { tests, failed: py ? count("failed") : tests.length, total: py ? count("failed") + count("passed") + count("skipped") : null, log: block(lines, Math.max(0, first - 6), 14), tool: "other" };
}

// ───────── 組み立て・型の誤り ─────────

function compile(lines: string[]): Found | null {
  const hits: { at: number; where: string; text: string }[] = [];
  lines.forEach((l, at) => {
    const m =
      /^(\S+\.[cm]?tsx?)[(:](\d+)[,:]\d+\)?(?::| -)+ error (?:TS\d+): (.+)$/.exec(l) ??
      /^(\S+\.(?:swift|mm?|c|cc|cpp|h|kt|java|dart)):(\d+)(?::\d+)?: (?:fatal )?[Ee]rror: (.+)$/.exec(l) ??
      /^(?:\.\/)?(\S+\.go):(\d+):\d+: (.+)$/.exec(l);
    if (m) hits.push({ at, where: `${fileName(m[1]!)}:${m[2]}`, text: m[3]! });
    else {
      const k = /^e: (?:file:\/\/)?(?:(\S+\.kts?):(\d+)(?::\d+)? )?(.+)$/.exec(l);
      if (k) hits.push({ at, where: k[1] ? `${fileName(k[1])}:${k[2]}` : "", text: k[3]! });
      const a = /^\s*error • (.+) • (\S+:\d+):\d+ • \w+$/.exec(l);
      if (a) hits.push({ at, where: a[2]!, text: a[1]! });
    }
  });
  const uniq = hits.filter((h, i) => hits.findIndex((o) => o.where === h.where && o.text === h.text) === i);
  if (uniq.length > 0) {
    const h = uniq[0]!;
    const text = clip(h.text.replace(/^[\w.]+Exception: /, ""), 200);
    return {
      rule: "compile",
      what: `組み立てか型の確認で、コードの誤りが ${uniq.length} 件見つかりました`,
      detail: h.where ? `${h.where}：${text}` : text,
      log: block(lines, h.at, 4),
      next: "コードを直してから送ってください。同じ内容のやり直しでは直りません",
      retry: false,
      sig: `${h.where.replace(/:\d+$/, "")}|${text.slice(0, 80)}`,
    };
  }
  const g = lines.findIndex((l) => /^\* What went wrong:/.test(l));
  if (g >= 0) return { rule: "compile", what: "Android の組み立てに失敗しました", detail: clip(lines[g + 1] ?? "", 200), log: block(lines, g, 5), next: "コードか設定を直してから送ってください", retry: false, sig: (lines[g + 1] ?? "").slice(0, 100) };
  const issues = lines.findLast((l) => /^\d+ issues? found\./.test(l));
  if (issues) {
    const at = lines.findIndex((l) => /^\s*(warning|info) • /.test(l));
    return { rule: "compile", what: `コードの解析で ${Number.parseInt(issues, 10)} 件の指摘がありました`, detail: at >= 0 ? clip(lines[at]!.trim(), 200) : null, log: block(lines, Math.max(0, at), 6), next: "指摘を直してから送ってください", retry: false, sig: "analyze" };
  }
  const x = lines.findLastIndex((l) => /^\*\* (BUILD|ARCHIVE|TEST BUILD|EXPORT) FAILED \*\*/.test(l));
  if (x >= 0) return { rule: "compile", what: "Xcode の組み立てに失敗しました", detail: null, log: block(lines, Math.max(0, x - 3), 9), next: "該当のログの内容を直してから送ってください", retry: false, sig: "xcodebuild" };
  return null;
}

// ───────── 決まった原因（末尾の行だけを見る） ─────────

interface Cause {
  rule: string;
  re: RegExp;
  make: (m: RegExpExecArray, line: string, tail: string[]) => Pick<Failure, "what" | "next" | "retry"> & { detail?: string | null; sig?: string };
}

/** どのサービスとのやりとりか（行に名前が出ている時だけ） */
function service(text: string): string {
  if (/github/i.test(text)) return "GitHub";
  if (/cloudflare|wrangler|workers\.dev/i.test(text)) return "Cloudflare";
  if (/supabase/i.test(text)) return "Supabase";
  if (/app ?store ?connect|itunes|altool|apple\.com/i.test(text)) return "App Store Connect";
  if (/googleapis|gcloud|google/i.test(text)) return "Google Cloud";
  if (/npmjs|npm (ERR|error)/i.test(text)) return "npm";
  return "";
}
const near = (tail: string[], line: string) => {
  const own = service(line);
  if (own) return own;
  const i = tail.indexOf(line);
  return service(tail.slice(Math.max(0, i - 3), i + 4).join("\n"));
};
const RETRY = "やり直しで直る見込みがあります。続くときは、時間をおいてください";

const CAUSES: Cause[] = [
  { rule: "docker", re: /docker\.sock|Cannot connect to the Docker daemon|Docker Desktop is a prerequisite|docker daemon.*not running/i, make: () => ({ what: "Mac の Docker Desktop が起動していません", next: "Mac で Docker Desktop を起動してから、やり直してください", retry: false }) },
  { rule: "disk", re: /No space left on device|ENOSPC|disk (is )?full/i, make: () => ({ what: "Mac の空き容量が足りません", next: "Mac の空き容量を増やしてから、やり直してください", retry: false }) },
  { rule: "memory", re: /JavaScript heap out of memory|OutOfMemoryError|Cannot allocate memory|\bKilled: 9\b|out of memory/i, make: () => ({ what: "Mac のメモリが足りず、処理が止まりました", next: "ほかの重い処理が終わってから、やり直してください", retry: true }) },
  { rule: "store_version", re: /bundle version must be higher|Redundant Binary Upload|build number .*already been used|already exists.*(bundle|build) version/i, make: () => ({ what: "App Store Connect に、同じビルド番号の物がすでにあります", next: "「TestFlight へ送る」で新しく送ってください（新しいビルド番号になります）", retry: false }) },
  { rule: "store_agreement", re: /(agreement|contract).{0,80}(expired|missing|updated|accept|sign)|(accept|sign).{0,60}(license |latest )?agreement/i, make: () => ({ what: "App Store Connect で、契約への同意が済んでいません", next: "App Store Connect で契約に同意してから、送り直してください", retry: false }) },
  { rule: "signing", re: /No profiles for|requires a provisioning profile|[Pp]rovisioning profile .*(doesn't|does not|expired|invalid)|No signing certificate|errSecInternalComponent|CodeSign failed|Command CodeSign failed|No Accounts|certificate (has|is) (expired|revoked)/, make: () => ({ what: "アプリの署名に失敗しました（証明書かプロビジョニングプロファイルの問題）", next: "Mac の Xcode で証明書とプロファイルを確かめてから、送り直してください", retry: false }) },
  { rule: "store_rejected", re: /(ITMS-\d+)[:：]?\s*(.*)|Asset validation failed|Validation failed \(\d+\)/, make: (m) => ({ what: `App Store Connect が受け付けませんでした${m[1] ? `（${m[1]}）` : ""}`, detail: m[2] ? clip(m[2], 200) : null, next: "該当のログの内容を直してから、送り直してください", retry: false, sig: m[1] ?? "" }) },
  { rule: "secret_missing", re: /\b([A-Z][A-Z0-9_]{3,})\b\s*(?:が(?:登録されていません|未設定|設定されていません|ありません|空です)|(?:is|was) (?:not set|required|missing|empty)|: (?:unbound variable|parameter not set|parameter null or not set))/, make: (m) => ({ what: `秘密情報「${m[1]}」が登録されていません`, next: `「${m[1]}」を登録してから、やり直してください`, retry: false, sig: m[1]! }) },
  {
    rule: "sql",
    re: /ERROR:\s+([0-9A-Z]{5}):\s+(.+?)(?:\\n|"|$)/,
    make: (m) => ({ what: `データベースへの命令（SQL）に誤りがあります（${clip(m[2]!.trim(), 120)}）`, next: "SQL を直してから、やり直してください", retry: false, sig: `${m[1]}|${m[2]!.slice(0, 60)}` }),
  },
  { rule: "rate_limit", re: /rate limit|too many requests|\b(?:HTTP|status|code)\D{0,4}429\b/i, make: (_m, l, t) => ({ what: `${near(t, l) || "接続先"}の利用回数の制限に達しました`, next: "時間をおいて、やり直してください", retry: true, sig: near(t, l) }) },
  {
    rule: "auth",
    re: /\b(?:HTTP|status|code|error)\D{0,4}40[13]\b|\b40[13] (?:Unauthorized|Forbidden)|Unauthorized|Bad credentials|Authentication (?:error|failed|required)|invalid[_ ](?:api[_ ])?(?:token|grant|credentials)|(?:token|session|credentials?).{0,20}(?:has |is )?expired|Permission denied \(publickey|insufficient (?:permission|scope)|not authorized|トークン.{0,12}(?:期限切れ|無効)/i,
    make: (_m, l, t) => ({ what: `${near(t, l) || "接続先"}の認証に失敗しました（トークンの期限切れか、権限の不足）`, next: "トークンの期限と権限を確かめ、登録し直してから、やり直してください", retry: false, sig: near(t, l) }),
  },
  { rule: "outage", re: /\b(?:HTTP|status|code)\D{0,4}(5(?:0[0234]|2\d))\b|\b(50[234]) (?:Bad Gateway|Service Unavailable|Gateway Time-?out)|(Service Unavailable|Bad Gateway|Internal Server Error|temporarily unavailable)/i, make: (m, l, t) => ({ what: `${near(t, l) || "接続先"}が応答していません${(m[1] ?? m[2]) ? `（HTTP ${m[1] ?? m[2]}）` : ""}`, next: RETRY, retry: true, sig: near(t, l) }) },
  { rule: "network", re: /\b(ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE)\b|Could not resolve host|fetch failed|socket hang up|network (?:is unreachable|connection was lost)|Failed to connect to|TLS handshake|Connection reset|Operation timed out|The Internet connection appears/i, make: (_m, l, t) => ({ what: `${near(t, l) ? `${near(t, l)}との` : ""}通信に失敗しました`, next: RETRY, retry: true, sig: near(t, l) }) },
  { rule: "missing_tool", re: /(?:^|[\s:])(\S+): (?:command not found|No such file(?: or directory)?)\s*$/, make: (m) => ({ what: `必要な道具かファイルが Mac にありません（${clip(m[1]!.replace(/^.*\/(?=[^/]+$)/, ""), 80)}）`, detail: m[1]!, next: "道具かファイルを入れてから、やり直してください", retry: false, sig: m[1]! }) },
  { rule: "exception", re: /^(?:Uncaught )?((?:[A-Z]\w*)?(?:Error|Exception))(?: \[\w+\])?: (.+)$/, make: (m) => ({ what: `プログラムが途中で止まりました（${m[1]}）`, detail: clip(m[2]!, 200), next: "プログラムを直してから、やり直してください", retry: false, sig: `${m[1]}|${m[2]!.slice(0, 80)}` }) },
];

/** 決まった原因を探す行の数（末尾から） */
const TAIL = 60;

function knownCause(lines: string[]): Found | null {
  const tail = nonEmpty(lines).slice(-TAIL);
  for (const c of CAUSES) {
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i]!;
      const m = c.re.exec(line);
      if (!m) continue;
      const r = c.make(m, line, tail);
      return { rule: c.rule, detail: null, ...r, sig: r.sig ?? "", log: tail.slice(Math.max(0, i - 1), i + 4).map((l) => clip(l)) };
    }
  }
  return null;
}

/** 定義の作者が書いたエラーの文（::error::） */
function declared(lines: string[]): Found | null {
  const l = lines.findLast((x) => /^::error(?: [^:]*)?::/.test(x));
  if (!l) return null;
  const text = l.replace(/^::error(?: [^:]*)?::/, "").trim();
  const at = lines.lastIndexOf(l);
  return { rule: "declared", what: clip(text, 220), detail: null, log: block(lines, Math.max(0, at - 3), 6), next: "この文の内容を直してから、やり直してください", retry: null, sig: text.replace(/\d+/g, "#").slice(0, 120) };
}

// ───────── 終わり方の理由（ログではなく、Hub・Runner が決めた物） ─────────

function fromReason(reason: string): Found | null {
  const t = /^時間超過（(\d+) 分）/.exec(reason);
  if (t) return { rule: "timeout", what: `決めた時間（${t[1]} 分）を過ぎたため、止めました`, next: "どこで長くかかったかを、該当のログで確かめてください", retry: null };
  if (/心拍が途絶え/.test(reason)) return { rule: "runner_lost", what: "実行の途中で、Mac との連絡が途絶えました", next: "Mac の電源と通信を確かめてから、やり直してください", retry: true };
  if (/受け取らなかった/.test(reason)) return { rule: "no_runner", what: clip(reason, 200), next: "Mac がつながってから、送り直してください", retry: true };
  return null;
}

/** 「手順 N「名前」が失敗しました（理由）」から番号・名前・理由を取り出す */
export function parseReason(reason: string | null): { no: number; name: string; why: string | null; exit: number | null } | null {
  const m = /^手順 (\d+)「([\s\S]*?)」が失敗しました(?:（([\s\S]*)）)?$/.exec(reason ?? "");
  if (!m) return null;
  const exit = /^終了コード (\d+)$/.exec(m[3] ?? "");
  return { no: Number(m[1]), name: m[2]!, why: m[3] && !exit ? m[3] : null, exit: exit ? Number(exit[1]) : null };
}

const TEST_LABEL: Record<SendKind, string> = { deploy: "公開前の試験", testflight: "送信前の試験" };

/** 失敗したジョブ 1 件の理由 */
export function explainFailure(input: FailureInput): Failure {
  const r = parseReason(input.reason);
  // 失敗しても続ける手順（continue-on-error）も failure と記録されるので、Runner が理由に書いた手順を先に見る
  const failedStep = r ? null : (input.steps?.find((s) => s.status === "failure") ?? null);
  const stepNo = r?.no ?? (failedStep ? failedStep.idx + 1 : null);
  const step = r?.name ?? failedStep?.name ?? null;
  const make = (f: Found): Failure => ({
    v: FAILURE_VERSION,
    step,
    step_no: stepNo,
    detail: null,
    tests: [],
    failed: null,
    total: null,
    next: "",
    retry: null,
    log: [],
    ...f,
    sig: [f.rule, step ?? "", f.sig ?? ""].join("|"),
  });

  const lines = input.log ? failedSegment(input.log, stepNo) : [];
  const lastLines = nonEmpty(lines).slice(-6).map((l) => clip(l));
  const byReason = fromReason(input.reason ?? "");
  if (byReason) return make({ log: lastLines, ...byReason });
  // Runner が理由を文で返した物（端末が見つからないなど）
  if (r?.why) return make({ rule: "runner", what: clip(r.why.split(/(?<=。)/)[0]!.replace(/。$/, ""), 220), detail: null, next: clip(r.why.split(/(?<=。)/).slice(1).join("") || "この内容を直してから、やり直してください", 220), retry: null, log: lastLines, sig: r.why.slice(0, 120) });

  const t = vitest(lines) ?? nodeTest(lines) ?? flutterTest(lines) ?? goTest(lines) ?? otherTests(lines);
  if (t) {
    const label = input.kind ? TEST_LABEL[input.kind] : "試験";
    const f = t.tests[0]!;
    const count = t.total !== null ? `（${t.total} 件中 ${t.failed} 件）` : t.failed > 1 ? `（${t.failed} 件）` : "";
    return make({
      rule: "test",
      what: `${label}が ${t.failed} 件不合格でした${t.total !== null ? `（${t.total} 件中）` : ""}`,
      detail: `${label}「${clip(shortName(f.name), 120)}」が不合格。${f.diff ? `${f.diff}${count}` : count.replace(/^（|）$/g, "")}`.trim(),
      tests: t.tests.slice(0, 20),
      failed: t.failed,
      total: t.total,
      next: "試験か、試験の対象のコードを直してから送ってください。やり直しだけで通るかは、ログからは分かりません",
      retry: null,
      log: t.log,
      sig: t.tests.slice(0, 5).map((x) => `${x.file ?? ""}#${x.name}`).sort().join(","),
    });
  }
  const found = compile(lines) ?? declared(lines) ?? knownCause(lines);
  if (found) return make(found);

  const last = nonEmpty(lines);
  const usage = last.slice(0, 5).find((l) => /^\s*(使い方|usage)\s*[:：]/i.test(l));
  if (usage && last.length <= 40) return make({ rule: "usage", what: "道具が、命令の書き方を受け付けずに終わりました", detail: clip(usage.trim(), 220), log: lastLines, next: "定義の命令と、Mac に入っている道具の Version がそろっているか確かめてください", retry: false, sig: usage.trim().slice(0, 80) });
  // 待つ手順：同じ行を繰り返した後に終わった
  if (step && /待つ|wait/i.test(step) && last.length >= 3 && last.at(-2) === last.at(-3)) return make({ rule: "wait", what: "待っていた物が、時間内に終わりませんでした", detail: clip(last.at(-1)!.trim(), 220), log: lastLines, next: "待っていた物の結果を確かめ、終わってからやり直してください", retry: null, sig: last.at(-1)!.trim().slice(0, 120) });
  const errorLike = last.slice(-40).findLast((l) => /error|fail|fatal|失敗|誤り|エラー|ありません|できません|いません/i.test(l)) ?? last.at(-1);
  if (!input.log) return make({ rule: "no_log", what: `原因を自動で特定できませんでした（${input.unreadable ? "ログを読めません" : "ログが残っていません"}）`, detail: input.reason ? clip(input.reason, 200) : null, next: "やり直して、もう一度失敗したらログで原因を確かめてください", sig: "" });
  if (!errorLike) return make({ rule: "silent", what: "原因を自動で特定できませんでした（この手順は何も出力せずに終わりました）", detail: step ? `「${clip(step, 120)}」が${r?.exit != null ? `終了コード ${r.exit} で` : ""}終わりました` : null, next: "この手順が理由を出力するように、定義を直してください", sig: "" });
  return make({
    rule: "unknown",
    what: "原因を自動で特定できませんでした",
    detail: `${step ? `「${clip(step, 80)}」の` : ""}エラーらしい最後の行：${clip(errorLike.trim(), 220)}`,
    log: lastLines,
    next: "該当のログで原因を確かめてください。やり直しで直るかは分かりません",
    sig: errorLike.trim().replace(/\d+/g, "#").slice(0, 120),
  });
}

/** 定義の誤りの理由 */
export function explainDefinition(problems: { file?: string; line?: number; message?: string }[]): Failure {
  const p = problems[0];
  const where = p?.file ? `${p.file}${p.line ? `:${p.line}` : ""}` : "";
  return {
    v: FAILURE_VERSION, rule: "definition", step: null, step_no: null, what: `定義ファイルに誤りが ${Math.max(problems.length, 1)} 件あります`, detail: p?.message ? `${where}：${clip(p.message, 220)}` : null,
    tests: [], failed: null, total: null, next: "定義ファイルを直して、main に入れてください", retry: false, log: problems.slice(0, 8).map((x) => clip(`${x.file ?? ""}:${x.line ?? ""} ${x.message ?? ""}`)), sig: `definition|${where}|${(p?.message ?? "").slice(0, 80)}`,
  };
}

// ───────── 公開の手順まで進んだか ─────────

const PUBLISH_RUN = /wrangler\s+(?:pages\s+)?(?:deploy|publish)|supabase\s+functions\s+deploy|gcloud\s+(?:run|functions|app)\s+[\w-]*\s*deploy|gcloud\s+run\s+deploy|firebase\s+deploy|vercel\s+(?:deploy|--prod)|netlify\s+deploy|altool|upload-app|-exportArchive|npm\s+publish|gh\s+release\s+(?:create|upload)|docker\s+push/;
const PUBLISH_NAME = /公開(?!前|鍵|キー|先|の?状態)|へ出す|配信する|デプロイ|TestFlight へ送る|\bdeploy\b|\bpublish\b|\bupload\b|send to TestFlight/i;
const NOT_PUBLISH_NAME = /確かめ|確認(?!して)|検査|待つ|試験だけ|\bcheck\b/i;

export type PublishProgress = "before" | "started" | "after" | "unknown";

/** 公開の手順の位置 */
export function publishSteps(specSteps: unknown[]): number[] {
  const defs = specSteps as { name?: string; run?: string; kind?: string }[];
  return defs.flatMap((s, i) => {
    const name = s.name ?? "";
    const byRun = typeof s.run === "string" && PUBLISH_RUN.test(s.run);
    return byRun || (PUBLISH_NAME.test(name) && (!NOT_PUBLISH_NAME.test(name) || /公開と/.test(name))) || s.kind === "distribute" ? [i] : [];
  });
}

/** 公開の手順の前で止まったか。見分けられない時は unknown（反映されていないとは書かない） */
export function publishProgress(specSteps: unknown[], steps: StepState[] | null): PublishProgress {
  if (!steps || steps.length === 0) return "unknown";
  const at = publishSteps(specSteps);
  if (at.length === 0) return "unknown";
  const states = at.map((i) => steps.find((s) => s.idx === i)?.status);
  if (states.every((s) => s === undefined || s === "skipped")) return "before";
  return states.every((s) => s === "success") ? "after" : "started";
}
