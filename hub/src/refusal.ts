/**
 * マージを断る時の文面（merge_pr・ship_change・自動マージなど、マージを止める全ての経路で共通）
 *
 * どの理由でも、利用者が次の 4 点を読めるように返す：
 *   1. 何を止めたか（リポジトリ名と PR 番号・題名）
 *   2. なぜ止めたか（止めた決まりと、その決まりがある理由）
 *   3. 今の状態（マージも公開もまだ行われていないこと）
 *   4. どうすれば進められるか（誰が何をすればよいか）
 * 理由の文は、状態（例：下書きです）を言うだけで終わらせない。決まりの理由と、進め方を必ず添える
 */

export interface RefusalTarget {
  /** owner/name */
  repo: string;
  number?: number;
  title?: string | null;
}

export interface RefusalBody {
  /** 理由（止めた決まりと、その決まりがある理由） */
  reason: string;
  /** 今の状態。省略時は「マージも公開もまだ行われていません」 */
  state?: string;
  /** 進め方（誰が何をすればよいか） */
  next: string;
}

/** 機械が読める形（details.refusal に入れる） */
export interface RefusalParts {
  what: string;
  reason: string;
  state: string;
  next: string;
}

export const NOT_MERGED_STATE = "マージも公開もまだ行われていません";

const TITLE_MAX = 60;

const stop = (s: string): string => {
  const t = s.trim();
  return /[。！？]$/.test(t) ? t : `${t}。`;
};

/** 「owner/name の PR #83「題名」」 */
export function targetLabel(t: RefusalTarget): string {
  const title = t.title?.replace(/\s+/g, " ").trim();
  const clipped = title ? (title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title) : "";
  if (t.number === undefined) return t.repo;
  return `${t.repo} の PR #${t.number}${clipped ? `「${clipped}」` : ""}`;
}

/** 4 点の部品を作る */
export function refusalParts(target: RefusalTarget, b: RefusalBody, kind: "merge" | "auto_merge" = "merge"): RefusalParts {
  const label = targetLabel(target);
  const head = label.endsWith("」") ? `${label}の` : `${label} の`;
  return {
    what: kind === "auto_merge" ? `${head}自動マージを止めました。` : `${head}マージを止めました。`,
    reason: stop(b.reason),
    state: stop(b.state ?? NOT_MERGED_STATE),
    next: stop(b.next),
  };
}

/** 利用者に見せる 1 つの文章にする */
export function refusalText(target: RefusalTarget, b: RefusalBody, kind: "merge" | "auto_merge" = "merge"): string {
  const p = refusalParts(target, b, kind);
  return `${p.what}理由：${p.reason}現状：${p.state}進め方：${p.next}`;
}

// ───────── 理由ごとの文面（merge_pr と自動マージで共通。auto は自動マージの予約の文脈） ─────────

export const REFUSALS = {
  closed(auto: boolean): RefusalBody {
    return {
      reason: "このPRは閉じられています（マージされないまま閉じた状態です）。GitHub の仕様上、閉じたPRはマージできません。閉じた判断を勝手に覆さないため、Upbeater も止めています",
      next: "続けたい場合は、持ち主か作業した Claude Code がPRを開き直す（Reopen）か、同じ変更で新しいPRを作ってから、もう一度マージの承認を求めてください",
      ...(auto ? { state: "自動マージの予約は終わり、マージも公開もまだ行われていません" } : {}),
    };
  },
  draft(auto: boolean): RefusalBody {
    return {
      reason:
        "このPRは『下書き（まだ完成していない）』の印が付いたままです。GitHub の仕様上、下書きのPRは main に取り込めません。未完成の変更が公開されるのを防ぐため、Upbeater も止めています",
      next: auto
        ? "作業した Claude Code がPRを『準備完了』に切り替えてください。切り替わると、検査が通っていれば Upbeater が自動で続きをマージします"
        : "作業した Claude Code がPRを『準備完了』に切り替え、もう一度マージの承認を求めてください",
      ...(auto ? { state: "自動マージの予約は残っています。マージも公開もまだ行われていません" } : {}),
    };
  },
  behind(base: string): RefusalBody {
    return {
      reason: `このPRの元が ${base} より古く、最新を取り込む自動更新に失敗しました。古いままマージすると、${base} に入った他の変更を壊すおそれがあるため止めています`,
      next: `しばらくしてからもう一度マージの承認を求めてください。続けて失敗する場合は、作業した Claude Code が ${base} を取り込んで push してください`,
    };
  },
  conflict(base: string, files: string[]): RefusalBody {
    const list = files.length ? `衝突しうるファイル：${files.slice(0, 10).join("、")}${files.length > 10 ? " ほか" : ""}。` : "";
    return {
      reason: `このPRの変更が ${base} の変更とぶつかっています（コンフリクト）。${list}自動では正しい中身を決められず、誤った中身を公開しないよう Upbeater も止めています。PRは残してあります`,
      next: `作業した Claude Code が ${base} を取り込み、衝突しているファイルの中身を決めて push してください。検査が通ったら、もう一度マージの承認を求めてください`,
    };
  },
  checksFailed(names: string[], required: boolean): RefusalBody {
    return {
      reason: `${required ? "マージに必須の" : ""}検査が失敗しています：${names.join("、")}。検査が通っていない変更が main に入り公開されるのを防ぐため、Upbeater も止めています`,
      next: "作業した Claude Code が失敗の原因を直して push（または再実行）し、検査が通ったら、もう一度マージの承認を求めてください",
    };
  },
  checksPending(names: string[]): RefusalBody {
    return {
      reason: `マージに必須の検査がまだ終わっていません：${names.join("、")}。結果が出る前にマージすると、検査に通らない変更が公開されるおそれがあるため止めています`,
      next: "検査が終わるのを待ち、通ったらもう一度マージの承認を求めてください（失敗した時は、作業した Claude Code が原因を直してください）",
    };
  },
  protection(): RefusalBody {
    return {
      reason:
        "このリポジトリのブランチ保護の条件（必須のレビュー承認など）を満たしていません。保護の決まりを飛ばしてマージしないよう、Upbeater も止めています",
      next: "リポジトリの持ち主が、GitHub の PR 画面で必要なレビュー承認を行うか、ブランチ保護の条件を確かめてください。満たしたらもう一度マージの承認を求めてください",
    };
  },
  notMergeable(message: string): RefusalBody {
    return {
      reason: `GitHub がこのPRのマージを受け付けませんでした（${message || "理由は GitHub から示されていません"}）。GitHub が拒むものを無理に通さないため、Upbeater も止めています`,
      next: "PR の画面でマージできない理由（赤い表示）を確かめ、作業した Claude Code が原因を直してから、もう一度マージの承認を求めてください",
    };
  },
  unknownMergeability(): RefusalBody {
    return {
      reason: "GitHub がこのPRのマージの可否をまだ判定できませんでした。判定の前にマージすると、衝突や条件を見落とすおそれがあるため止めています",
      next: "しばらく待ってから、もう一度マージの承認を求めてください",
    };
  },
  notFound(n: number): RefusalBody {
    return {
      reason: `PR #${n} が見つかりません（番号の間違いか、削除された可能性があります）。存在しないPRはマージできないため止めています`,
      next: "承認に付けたPRの番号とリポジトリ名を確かめ、正しいPRで承認を求め直してください",
    };
  },
  appNotInstalled(repo: string): RefusalBody {
    return {
      reason: `${repo} を Upbeater が読めません。GitHub App（Upbeater）がこのリポジトリに入っていないため、PRの状態を確かめられず、確かめずにマージはしません`,
      next: "リポジトリの持ち主が GitHub App（Upbeater）をこのリポジトリに入れてから、もう一度マージの承認を求めてください",
    };
  },
  invalidInput(message: string): RefusalBody {
    return {
      reason: `依頼の内容が正しくありません（${message}）。誤った対象をマージしないため止めています`,
      next: "リポジトリ名（owner/name）とPRの番号を確かめて、承認を求め直してください",
    };
  },
  autoMergeDisabled(): RefusalBody {
    return {
      reason: "このリポジトリは自動マージが有効になっていません。自動マージは持ち主だけが有効にでき、AI が勝手に有効にしてはならない決まりのため、予約を受け付けませんでした",
      state: "予約はしていません。マージも公開もまだ行われていません",
      next: "持ち主が自動マージを有効にするか、自動マージを使わずに（auto_merge なしで）マージの承認を求めてください",
    };
  },
  autoMergeOff(): RefusalBody {
    return {
      reason: "予約した後に、このリポジトリの自動マージが無効にされました。持ち主が無効にした設定を尊重して、自動ではマージしません",
      state: "予約は残っていますが、マージも公開もまだ行われていません",
      next: "持ち主が自動マージを有効に戻すと続きます。急ぐ場合は、自動マージを使わずにマージの承認を求めてください",
    };
  },
  /** マージを WORLD ruler. だけに任せるリポジトリ（mergegate.ts）。state は口ごとに変える */
  gated(state?: string): RefusalBody {
    return {
      reason:
        "このリポジトリのマージは、WORLD ruler. の検査（試験の記録・根拠・不具合の直しの洗い出し）を通った PR だけに限る決まりです。Upbeater からマージすると、検査を通っていない変更が main に入り公開されるため止めています",
      ...(state ? { state } : {}),
      next:
        "作業した Claude Code が、下書きの PR で test_run を通し、commons_note の report.pr に PR の番号を渡してください。マージは WORLD ruler. が行います。" +
        "WORLD ruler. につながっていない場所で作った PR は、下書きを外して開いておくと、見回りが拾って検査に乗せます。" +
        "見回りが拾わない PR（.upbeater に検査の定義が無い・別のリポジトリから出た・開いている PR が 100 件を超える・Mac の ~/Developer に作業コピーが無い）は、Mac の Claude Code が、同じリポジトリのブランチの下書きの PR にし、定義や作業コピーが無ければ足してから、同じように report.pr に渡してください",
    };
  },
  noRuns(): RefusalBody {
    return {
      reason: "このコミットの検査（.upbeater の実行）が始まっていません。検査の結果がない変更は、通ったかどうか分からないため自動ではマージしません",
      state: "予約は残っていますが、マージも公開もまだ行われていません",
      next: "作業した Claude Code が、PR や push で動く .upbeater の定義があるか確かめてください。検査が始まって通れば、Upbeater が自動で続きをマージします",
    };
  },
  autoChecksFailed(names: string): RefusalBody {
    return {
      reason: `検査が失敗しました：${names}。検査が通っていない変更が main に入り公開されるのを防ぐため、自動マージを待たせています`,
      state: "予約は残っていますが、マージも公開もまだ行われていません",
      next: "作業した Claude Code が失敗の原因を直して push するか、検査を再実行してください。成功すると、Upbeater が評価し直して自動でマージします",
    };
  },
  github(status: number | undefined, message: string): RefusalBody {
    return {
      reason: `GitHub への操作が拒まれました（${status ? `HTTP ${status}：` : ""}${message}）。権限や対象の状態が合わないまま進めないため止めています`,
      next: "GitHub の PR の画面と、GitHub App（Upbeater）の権限を確かめてください。直ったら、もう一度マージの承認を求めてください",
    };
  },
  requestIdConflict(): RefusalBody {
    return {
      reason: "同じ依頼 ID で、前回とは別の内容（別のPRなど）が依頼されました。取り違えて別のPRをマージしないため止めています",
      next: "承認を新しく求め直してください（新しい承認なら、新しい依頼 ID でやり直せます）",
    };
  },
  internal(): RefusalBody {
    return {
      reason: "Upbeater の内部で一時的なエラーが起きました。マージできたか確かめられないまま、次へは進めないため止めています",
      next: "しばらく待ってから、もう一度マージの承認を求めてください（同じ依頼 ID なら、止まった所から続き、二重にはマージされません）",
    };
  },
  /** 上のどれにも当たらない断り（理由の文はそのまま使い、決まりの理由と進め方を添える） */
  other(reason: string, retryable: boolean): RefusalBody {
    return {
      reason: `${reason.replace(/[。]$/, "")}。この状態のままマージすると意図しない変更が公開されるおそれがあるため、Upbeater は止めています`,
      next: retryable ? "しばらく待ってから、もう一度マージの承認を求めてください" : "理由を確かめ、作業した Claude Code か持ち主が直してから、もう一度マージの承認を求めてください",
    };
  },
  githubBusy(): RefusalBody {
    return {
      reason: "GitHub に一時的に届かない、または GitHub が混み合っています。確かめられないままマージはしないため止めています",
      next: "しばらく待ってから、もう一度マージの承認を求めてください（同じ依頼 ID なら、止まった所から続きます）",
    };
  },
} as const;

/** 状態が自動マージの文脈なら、止めた理由に「待たせて」「止めて」の別を添えるための共通の言い方 */
export const AUTO_STATE_WAITING = "予約は残っていますが、マージも公開もまだ行われていません";
export const AUTO_STATE_STOPPED = "自動マージの予約は止まっています。マージも公開もまだ行われていません";
