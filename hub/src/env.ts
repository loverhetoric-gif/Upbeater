/** Worker に渡される束縛（バインディング）と設定 */
export interface Env {
  DB: D1Database;
  /** ログ・成果物・キャッシュ */
  BLOBS: R2Bucket;
  REPO_COORDINATOR: DurableObjectNamespace;

  /** GitHub API への接続口。未設定なら通常の fetch（テストでは模擬実装を束縛する） */
  GITHUB_API?: Fetcher;
  GITHUB_API_BASE?: string;
  GITHUB_WEB_BASE?: string;
  GITHUB_APP_ID?: string;
  /** Upbeater 自身（GitHub App）のログイン名。自分のコミットをイベントとして扱わないために使う */
  UPBEATER_BOT_LOGIN?: string;
  MANIFEST_REVOKED_GENERATIONS?: string;
  /** GitHub App の Client ID（MCP の OAuth で GitHub にログインしてもらう。秘密情報ではない） */
  GITHUB_APP_CLIENT_ID?: string;
  /** MCP に接続できる GitHub のアカウント（ログイン名か数値 ID をカンマ区切り） */
  ALLOWED_GITHUB_USERS?: string;
  /** クラウド Runner（Cloud Run Jobs）。すべて揃った時だけ使う */
  GCP_PROJECT?: string;
  GCP_REGION?: string;
  CLOUD_RUN_JOB?: string;
  /** クラウド Runner に任せるラベル（カンマ区切り。既定 linux） */
  CLOUD_RUNNER_LABELS?: string;
  /** Hub 自身の URL（クラウド Runner に渡す） */
  HUB_URL?: string;
  /** "1" のときだけ、定期の処理で GitHub の既定ブランチを読み、取りこぼした push を照合する（既定は動かさない） */
  RECONCILE_GITHUB?: string;
  /**
   * 検査は手元で行う（docs/DESIGN.md「検査は手元で行う」）。既定はオン（無い・"1" などはオン。"0"・"false"・"off" だけオフ）。
   * オンの間は、PR と既定の枝以外への push では実行を作らず、既定の枝への push では枝の指定の無い push の定義だけを動かさない
   */
  LOCAL_CHECKS?: string;
  /** マージをほかの仕組みに任せるリポジトリ（カンマ区切り。owner/name か owner/*）と、断る口（auto_merge・merge_pr・ship_change）。どちらかが空なら断らない。mergegate.ts */
  MERGE_GATE_REPOS?: string;
  MERGE_GATE_ENTRIES?: string;
  /** 断る文に書く、任せた先の名前と、代わりの出し方 */
  MERGE_GATE_BY?: string;
  MERGE_GATE_GUIDE?: string;
  /** HUB の受け口（hubin.ts）を受けるホスト名（カンマ区切り。内部の住所の upbeater.internal は書かなくても受ける） */
  HUB_IN_HOSTS?: string;
  /** テスト用：Google の API への接続口と URL */
  GCP_API?: Fetcher;
  GCP_TOKEN_URL?: string;
  GCP_RUN_BASE?: string;
  /** LOVE connect HUB：失敗した実行の知らせの送り先（WORLD ruler. の中継の住所。秘密情報ではない。空の間は送らない）。hubout.ts */
  HUB_WORLDRULERS_URL?: string;
  /**
   * WORLD ruler. の中継（world-rulers-relay）への Service binding。新アドレスの要求は中継から Service binding で届くので、
   * その途中で中継自身の独自ドメインへ fetch し直すと Cloudflare に自分あての呼び出しとみなされ 522 になる。新アドレスの認可の承認の依頼・状態の問い合わせはこちらで送る（commons.ts）。
   * 無い時（試験・結んでいない時）は HUB_WORLDRULERS_URL へ普通に送る
   */
  WORLDRULERS_RELAY?: Fetcher;
  /** LOVE connect COMMONS.（新アドレス mcp.loverhetoric.com/upbeater の認可）。commons.ts。そろうまで新アドレスの認可は準備中 */
  GOOGLE_CLIENT_ID?: string;
  /** account ハブ（台帳）の入口（秘密ではない住所） */
  ACCOUNT_HUB_URL?: string;
  /** 持ち主の人の ID（台帳の人。秘密ではない）。この人の rhetoric アカウントだけが接続を許可できる */
  UPBEATER_OWNER_PERSON?: string;
  /** アカウントセンター（新規登録へ移り、return_to で認可画面へ戻る） */
  ACCOUNT_CENTER_URL?: string;
  /** アプリのアイコンの台帳（「owner/repo:path」の JSON。apps[].repo・apps[].icon）。空なら台帳を使わず自動で探す */
  APP_ICON_REGISTRY?: string;
  /** マージの可否の判定を待つ間隔（ミリ秒。既定 5000。テストで短くする） */
  GITHUB_POLL_MS?: string;

  // Secret
  WEBHOOK_SECRET?: string;
  /** 秘密情報の暗号鍵（32 バイトを base64） */
  SECRETS_KEY?: string;
  ADMIN_TOKEN?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** GitHub App の Client secret（MCP の OAuth） */
  GITHUB_APP_CLIENT_SECRET?: string;
  /** 新アドレスの認可の Google のクライアントのシークレット（Rhetoric アカウントの Google クライアント。LOVE connect COMMONS. の各アプリで共通） */
  GOOGLE_CLIENT_SECRET?: string;
  /** クラウド Runner を起動するサービスアカウントキー（JSON） */
  GCP_SERVICE_ACCOUNT_KEY?: string;
  GITHUB_TOKEN?: string;
  MANIFEST_SIGNING_KEYS?: string;
  /** 完了通知（APNs）。認証キー（.p8 の中身）。無い間は送らない。apns.ts */
  APNS_KEY_P8?: string;
  /** APNs の認証キーの ID・チーム ID（秘密ではないが、キーと一緒に設定する） */
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** テスト用：APNs の送り先を差し替える */
  APNS_HOST_OVERRIDE?: string;
  /** Mac のローカルの Hub：APNs へ HTTP/2 で送る関数（Workers では使わない） */
  APNS_SEND?: (url: string, init: RequestInit) => Promise<Response>;
  /** LOVE connect HUB の会社ごとの署名鍵（base64url・32 バイト以上。会社 loverhetoric。LOVE connect HUB の各アプリで共通の値）。無い間は知らせを送らない */
  HUB_KEY_LOVERHETORIC?: string;
}

export interface RepoRow {
  id: string;
  owner_id: string;
  full_name: string;
  default_branch: string;
  trigger_on_own_commits: number;
  last_seen_sha: string | null;
  last_reconciled_at: number | null;
  next_run_number: number;
  paused: number;
  /** 検査通過後の自動マージ（持ち主だけが有効にできる。既定は 0） */
  auto_merge_enabled: number;
  auto_merge_method: string;
  created_at: number;
}

export type JobStatus = "waiting" | "blocked" | "queued" | "claimed" | "succeeded" | "failed" | "cancelled" | "skipped";
export const TERMINAL: readonly JobStatus[] = ["succeeded", "failed", "cancelled", "skipped"];

export interface JobRow {
  id: string;
  owner_id: string;
  run_id: string;
  repo_id: string;
  job_key: string;
  name: string;
  matrix: string | null;
  needs: string;
  if_expr: string | null;
  runs_on: string;
  spec: string;
  concurrency_group: string | null;
  cancel_in_progress: number;
  rerunnable: number;
  status: JobStatus;
  reason: string | null;
  attempt: number;
  runner_id: string | null;
  job_token_hash: string | null;
  cancel_requested: number;
  claimed_at: number | null;
  heartbeat_at: number | null;
  /** 手順の状態（JSON）。2026-12-04 より前のジョブは無い */
  steps_json?: string | null;
  finished_at: number | null;
  waiting_notified: number;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  owner_id: string;
  repo_id: string;
  number: number;
  workflow_file: string;
  workflow_name: string;
  event: string;
  ref: string | null;
  branch: string | null;
  sha: string;
  actor: string | null;
  is_fork: number;
  status: "queued" | "running" | "completed";
  conclusion: string | null;
  problems: string | null;
  inputs: string | null;
  created_at: number;
  updated_at: number;
}

/** ジョブの中身（jobs.spec） */
export interface JobSpec {
  steps: unknown[];
  env: Record<string, string>;
  secrets: string[];
  timeout: number;
  artifacts: { name: string; path: string }[];
  cache?: { key: string; paths: string[] };
  /** 重いジョブ（Runner の重い枠を使う）。古いジョブには無い */
  heavy?: boolean;
  /** プロジェクトごとの列（同じリポジトリで同じ列のジョブは 1 件ずつ受け取る）。公開・TestFlight の定義ファイルの名前 */
  lane?: string;
  /** 公開・TestFlight の定義のジョブか（docs/DESIGN.md「手動・最優先の送信」）。null は、どちらでもないと決まった物。無いのは、この項目ができる前のジョブ */
  kind?: SendKind | null;
  /** 手動の送信（publish_now・send_testflight_now）で作った実行か。実行中の公開を中断しない */
  forced?: boolean;
  /** Mac の入れ替え専用の枠で受け取った時刻（claimed_at と同じ間は、重い枠に数えない） */
  install_slot?: number;
  /** 最優先を押した時刻。無ければ普通の順 */
  top?: number;
  /** 最優先のために中断してよいか（作成の時に、検査・ビルドと確かめられた物だけ） */
  preemptible?: boolean;
  /** 中断を指示した時刻（待ち行列へ戻すと消える） */
  preempting?: number;
  /** 最優先のために中断した回数（試行の上限に数えない） */
  preempted?: number;
}

/** 送信の種類：公開・TestFlight */
export type SendKind = "deploy" | "testflight";
