/**
 * マージ後の組み立てと入れ替え（docs/DESIGN.md「マージ後の Mac・iPhone の組み立てと入れ替え」）。
 *
 * 既定の枝への push（マージ）を受けたら、リポジトリの定義から「アプリの種類（Mac・iPhone）」と
 * 「その種類を組み立てて入れるジョブ」を見分け、定義の on の書き方（manual だけ等）に頼らず Upbeater が実行を起こす。
 * 見分け方は特定のアプリに依らない一般的な道具・置き場所の名前だけで行う（このモジュールは Workers に依存しない）。
 */
import { classifyWorkflow } from "./notify";
import type { Job, Step, Workflow } from "./workflow";
import { triggerMatches } from "./workflow";

export type AppKind = "mac" | "iphone";
export const APP_KINDS: readonly AppKind[] = ["mac", "iphone"];
export const KIND_LABEL: Record<AppKind, string> = { mac: "Mac", iphone: "iPhone" };

/** 手順の本文（run・uses・distribute の要点）を 1 つの文字列にする */
function stepText(s: Step): string {
  if (s.kind === "run") return s.run;
  if (s.kind === "uses") return `uses:${s.uses}`;
  return `distribute:${s.platform}`;
}
const jobText = (j: Pick<Job, "steps">): string => j.steps.map(stepText).join("\n");

/** macOS 向けの組み立て（xcodebuild の macOS・flutter build macos・macosx の SDK） */
const MAC_BUILD = /platform=macOS|flutter\s+build\s+macos|-sdk\s+macosx/i;
/** iOS 向けの組み立て（xcodebuild の iOS・flutter build ios / ipa・iphoneos の SDK） */
const IOS_BUILD = /platform=iOS|flutter\s+build\s+(ios|ipa)|-sdk\s+iphoneos/i;
/** /Applications のアプリを置き換える道具（ditto・cp・mv・rsync） */
const COPY_TOOL = /(^|[\s;&|(])(ditto|cp|mv|rsync)\s/m;

/**
 * Mac に入れるジョブか：macOS の端末への配布（distribute）、または
 * Mac のアプリを組み立てて（xcodebuild・flutter）、/Applications の中を置き換える
 */
export function isMacInstallJob(j: Pick<Job, "steps">): boolean {
  if (j.steps.some((s) => s.kind === "distribute" && s.platform.toLowerCase() === "macos")) return true;
  const t = jobText(j);
  return /\/Applications\//.test(t) && COPY_TOOL.test(t) && (MAC_BUILD.test(t) || /\b(xcodebuild|flutter)\b/.test(t));
}

/** WORLD ruler. 側の、常駐の部品を入れ替える定義 */
export const COMPONENT_UPDATE = ".upbeater/commons-component-update.yml";

/**
 * この端末の Mac のアプリを入れ替えるジョブか（Runner の専用の枠に渡してよいか）。isMacInstallJob に加えて、
 * iPhone に入れるジョブと、/Applications の Xcode を指すだけのジョブは除く（枠を長く占めて、入れ替えを待たせないため）
 */
export function isLocalMacInstallJob(w: Pick<Workflow, "file" | "name">, j: Pick<Job, "steps">): boolean {
  // 常駐の部品の入れ替え（中身はスクリプトの中で、手順の文からは分からない）
  if (w.file === COMPONENT_UPDATE) return true;
  if (isIphoneInstallJob(w, j)) return false;
  const steps = j.steps.map((s) => (s.kind === "run" ? { ...s, run: s.run.replace(/\/Applications\/Xcode[^\s"'\/]*\.app/g, "") } : s));
  return isMacInstallJob({ steps });
}

/**
 * 手順がスクリプトの中にあり、手順の文からは Mac の入れ替えと分からないジョブ（固定の一覧。リポジトリ・定義・ジョブで指定する）。
 * 専用の枠の見分けだけに使う（マージ後に起こすものを決める isMacInstallJob は変えない）
 */
const SCRIPT_MAC_INSTALLS = new Set([
  "loverhetoric-gif/upbeater .upbeater/hub-local.yml install",
  "loverhetoric-gif/lovers-factory. .upbeater/update.yml update",
  "loverhetoric-gif/upbeater .upbeater/runner-local.yml install",
  "loverhetoric-gif/materialmint. .upbeater/install-mac.yml mac",
  "loverhetoric-gif/chottomatte. .upbeater/collector-install-mac.yml mac",
  "loverhetoric-gif/lifelive. .upbeater/install-mac-tools.yml mac",
]);
export const isScriptMacInstallJob = (repo: string, file: string, jobKey: string): boolean => SCRIPT_MAC_INSTALLS.has(`${repo} ${file} ${jobKey}`);

/**
 * 入れ替えの前段の検査（固定の一覧）。Mac の入れ替え専用の重くない枠に空きがある時だけ、その枠でも渡す。
 * 既定の枝への push で起きた実行だけが対象（pull_request の検査は渡さない）
 */
const INSTALL_PRECHECKS = new Set(["loverhetoric-gif/lovers-factory. .upbeater/update.yml check"]);
export const isInstallPrecheck = (repo: string, file: string, jobKey: string): boolean => INSTALL_PRECHECKS.has(`${repo} ${file} ${jobKey}`);

/** iPhone に入れるジョブか：TestFlight の定義のジョブ、または組み込みアクション install-ios */
export function isIphoneInstallJob(w: Pick<Workflow, "file" | "name">, j: Pick<Job, "steps">): boolean {
  if (classifyWorkflow(w.file, w.name) === "testflight") return true;
  return j.steps.some((s) => s.kind === "uses" && /(^|\/)install-ios(@|$)/.test(s.uses));
}

/** 入れる種類を選ぶ時の、定義の中のジョブとその needs（推移的に）を集める */
export function withNeeds(jobs: Pick<Job, "id" | "needs">[], ids: string[]): string[] {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const out = new Set<string>();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const n of byId.get(id)?.needs ?? []) stack.push(n);
  }
  return jobs.map((j) => j.id).filter((id) => out.has(id));
}

export interface Installer {
  kind: AppKind;
  /** 定義ファイル */
  file: string;
  /** 動かすジョブ（needs を含む）。定義のすべてのジョブなら全体 */
  jobs: string[];
}

export interface AfterMergePlan {
  /** リポジトリのアプリの種類（組み立てか入れる手順が見える種類） */
  kinds: AppKind[];
  installers: Installer[];
  /** 種類はあるのに、組み立てて入れる定義が無い */
  missing: AppKind[];
}

/**
 * 既定の枝の定義から、マージ後に組み立てて入れるものを決める。
 * - Mac：/Applications のアプリを置き換えるジョブ（または macOS への distribute）
 * - iPhone：TestFlight の定義を優先し、無ければ install-ios のジョブ（同じ Wi-Fi 越しの導入）。両方を重ねて動かさない
 * - 種類：入れるジョブがある、または定義のどこかで（検査も含めて）その種類を組み立てている
 */
export function planAfterMerge(workflows: Workflow[]): AfterMergePlan {
  const seen = { mac: false, iphone: false };
  const mac: Installer[] = [];
  const testflight: Installer[] = [];
  const near: Installer[] = [];
  for (const w of workflows) {
    const macJobs: string[] = [];
    const iosJobs: string[] = [];
    for (const j of w.jobs) {
      const t = jobText(j);
      if (MAC_BUILD.test(t)) seen.mac = true;
      if (IOS_BUILD.test(t)) seen.iphone = true;
      if (isMacInstallJob(j)) macJobs.push(j.id);
      if (isIphoneInstallJob(w, j)) iosJobs.push(j.id);
    }
    if (macJobs.length) mac.push({ kind: "mac", file: w.file, jobs: withNeeds(w.jobs, macJobs) });
    if (iosJobs.length) (classifyWorkflow(w.file, w.name) === "testflight" ? testflight : near).push({ kind: "iphone", file: w.file, jobs: withNeeds(w.jobs, iosJobs) });
  }
  const iphone = testflight.length ? testflight : near;
  if (mac.length) seen.mac = true;
  if (iphone.length) seen.iphone = true;
  const kinds = APP_KINDS.filter((k) => seen[k]);
  const missing = kinds.filter((k) => (k === "mac" ? mac.length : iphone.length) === 0);
  return { kinds, installers: [...mac, ...iphone], missing };
}

/** 定義が既定の枝への push を聞いているか（paths の絞り込みは問わない）。聞いている定義は、その on・paths に従う */
export function listensToBranchPush(w: Pick<Workflow, "on">, branch: string): boolean {
  return triggerMatches({ ...w.on, push: w.on.push ? { ...w.on.push, paths: undefined } : undefined }, { kind: "push", branch });
}
