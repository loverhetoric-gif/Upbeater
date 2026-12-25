# Upbeater 設計書

## 目的

**GitHub Actions の代替。** GitHub 上の任意のリポジトリについて、Actions が担っていた自動処理（更新をイベントとして扱う検査・ビルド・公開、定期実行、手動実行）を、Actions を一切使わずに実行する。
さらに、各端末（macOS・Linux・Android・iOS）への最新バージョンの自動配布を、この自動処理の一つとして標準で備える。

## GitHub の self-hosted runner を使わない理由

GitHub の実行基盤に乗る限り、課金方針の変更（2025 年 12 月に発表され延期中の、self-hosted runner への分単位課金など）に左右される。
Upbeater は実行の制御をすべて自前で持ち、GitHub には「Webhook の送信」と「結果の表示（コミットの状態・Checks）」だけを依存する。

## 最優先：汎用性

- 任意のリポジトリ・言語・公開先に対応する。処理の中身は各リポジトリの定義ファイルに書き、Upbeater 本体には書かない
- 定義の書式は GitHub Actions の書式に寄せ、既存の `.github/workflows` を自動変換して移行できるようにする
- 実行環境はラベルで振り分け、自由に追加・削除できる
- 複数の利用者に対応できるデータ構造にする（全テーブルに owner_id）

## 動作の流れ

1. **イベント**：GitHub の Webhook（push・pull_request・ブランチ削除など）／定期実行（Hub の Cron）／手動実行（MCP・管理画面）。「検査は手元で行う」がオン（既定）の間は、PR では実行を作らず、既定の枝以外への push では、その枝を `on.push.branches` で名指しした定義だけを動かす（下の「検査は手元で行う」）
2. Hub が該当リポジトリの定義ファイルを読み、ジョブを作って待ち行列へ入れる
3. Runner が Hub からジョブを取りに行き、実行する（Runner 側から接続する方式。エンドポイントを外部に開けない）
4. ログを逐次 Hub へ送る。成果物とキャッシュは R2 へ保存する
5. 結果を GitHub に表示する（Checks。GitHub App に Checks の権限が無い時はコミットの状態で代わりに表示する。PR に成功／失敗が出る）
   - 権限が無いことのお知らせ（operations の kind `checks`・stage `report`・`detail.fallback = "statuses"`・needs_human）は、**リポジトリごとに 1 件**にまとめる。2 回目からは新しい行を足さず、その 1 件の回数（`detail.count`）・最新の対象（`detail.target`）・時刻を更新する
   - そのリポジトリで Checks の表示に成功したら（権限が付いた）、そのお知らせの needs_human を外す（記録は消さない）
6. 失敗時は通知し、MCP・管理画面から再実行できる

## 定義ファイル（各リポジトリの `.upbeater/*.yml`）

```yaml
name: 公開
on:
  push: { branches: [main] }
  pull_request: {}
  schedule: ["0 3 * * *"]
  manual: {}
jobs:
  test:
    runs-on: linux
    steps:
      - run: npm ci && npm test
  deploy:
    needs: test
    if: event == 'push'
    runs-on: linux
    secrets: [CLOUDFLARE_API_TOKEN]
    concurrency: deploy
    steps:
      - run: npx wrangler deploy
  distribute:
    needs: test
    if: event == 'push'
    runs-on: macos
    steps:
      - run: flutter build apk --release
      - distribute: { platform: android, file: build/app/outputs/flutter-apk/app-release.apk }
```

- 対応する要素：`on`・`jobs`・`needs`・`if`・`runs-on`・`env`・`secrets`・`steps`（`run`・組み込みアクション・`distribute`・`tested-by`）・`timeout`・`concurrency`・`matrix`・`artifacts`・`cache`・`supersede`・`publish`（最上位）・`heavy`（ジョブ）

### 合格の証拠がある試験をくり返さない（`tested-by`。2026-12-25）

WORLD ruler. の正本 `world-rulers/SPEC-878`（公開する時、中身・試験・設定が同じ合格の証拠があれば、試験だけを省く。利用者の決定 `world-rulers/RECORD-484`）の、公開する側。部品は `hub/src/tested.ts`。

- **書き方**：公開の定義の試験の手順に `tested-by: .upbeater/check.yml`（マージの前に同じ試験を流す検査の定義）を書く。`run` の手順にだけ書け、後の手順が値を読む手順（`id`）には書けない。書いていない手順は、今までどおり必ず動く
- **省く条件**：Runner がジョブを受け取る時に、次の全部を確かめられた時だけ
  1. 既定ブランチの実行で、そのコミットが、マージされた PR のマージのコミット
  2. そのコミットの中身（git の tree）が、PR の先頭のコミットの中身と同じ。試験・検査の定義・ロックファイルも中身に入っているので、同じ物で試験した事になる。main が先に進んでいて中身が変わった時は省かない
  3. その先頭のコミットに、`tested-by` と同じ検査の定義で合格した記録がある。記録は WORLD ruler. が持ち（作業した AI は書けない）、LOVE connect HUB の `api.worldrulers.test.state` で聞く
- **確かめられない時は必ず試験する**：GitHub・中継に届かない、返事の形が違う、全部で 20 秒を超えた時は省かない。公開は止まらない
- **省くのは試験の手順だけ**：手順を「省いた根拠（PR・コミット・記録の番号）を 1 行出す」に置き換える。型検査を含む 1 つの手順は、検査の定義も同じ事をしている時だけ印を付ける。移行を待つ手順・公開した後の確かめは残す。根拠は操作の記録（`operations` の `claimed`）にも残す
- **道具の版の違いは見ない**：Node.js などの版は中身に入っていない。マージの前の合格の記録も版を問わずに使っているので、同じ基準にする
- **印の付いた手順と検査の定義がずれない事**は、それぞれのリポジトリの試験で守る（Upbeater は手順の中身を比べない）
- **順番**：Upbeater の公開が先、各リポジトリの定義に印を付けるのが後。逆だと、知らない項目として定義ごと受け付けない
- **戻し方**：定義から `tested-by` を消せば、すぐに今までの動きに戻る

### 古い実行の自動取り消し（`supersede`。GitHub Actions の concurrency・cancel-in-progress と同じ考え）

- 同じリポジトリ・同じ定義ファイル・同じ枝への **push** で新しい実行ができたら、その枝への push で作られた古い実行（完了していないもの）を自動で取り消す。理由は「新しい実行に置き換わりました」。タグ・PR・手動・定期の実行は対象にしない（手動の入力の違う実行を消さない）
- 最上位の `supersede` で選ぶ：`queued`（まだ始まっていない古い実行だけ取り消す。1 件でもジョブを受け取った実行は最後まで動かす）・`in-progress`（実行中の古い実行も取り消す。実行中のジョブには中断を指示する）・`off`（取り消さない）
- 既定：公開・TestFlight の定義（ファイル名か名前に testflight・deploy・release・publish・公開・配信・デプロイを含む。完了の通知の分類と同じ）は `in-progress`、それ以外は `queued`。ただし、ジョブの `concurrency` で `cancel-in-progress: false` を明示した定義は、実行中のものを中断しない：公開・TestFlight の定義は `queued`（端末への入れ込みなど、group で同時に 1 つに絞る時の指定。始まっていない古い実行は要らないので取り消す）、それ以外は `off`（すべて順番に実行）
- ジョブの `concurrency` はこれまでどおり別に効く（明示した group の動きは変えない）
- D1：古い実行の探索は `runs_owner_created` の索引で直近 48 時間の実行だけを読む（新しい索引・列は足さない）。書き込みは取り消す行だけ

### プロジェクトごとの列と同時実行（Runner の枠）

- Runner は同時に複数のジョブを動かす（枠）。枠の数は設定 `max_jobs`（`config.json`・`register --max-jobs`・環境変数 `UPBEATER_RUNNER_MAX_JOBS`）。0・省略は自動：**物理メモリ 12 GB ごとに 1 枠、CPU のコア数の 1/4 まで、最大 4、最少 1**（同じ Mac で Claude のセッション・シミュレーターも動くため控えめにする）。重いジョブ（`heavy`）は同時に `max_heavy_jobs`（既定 1）件まで
- 重いジョブを 2 件以上並べる Mac（2026-12-13 利用者の決定：yu-kinoMac は `max_heavy_jobs: 2`）：作業場所・`TMPDIR`・DerivedData（各定義が作業場所の中を指す）はジョブごとに分かれ、署名はキーチェーンを触らない自動署名のため取り合わない。同じ定義の公開・TestFlight は Hub の「プロジェクトごとの列」と `concurrency` で 1 本に絞る。組み込みアクション `install-ios` は、同じ実機へ同時に入れないよう実機ごとの排他の鍵（Runner 専用のディレクトリの `.device-<UDID>.lock`）を取ってから入れる
- 重いジョブ：ジョブの `heavy: true|false` で指定。省くと、TestFlight の定義・組み込みアクション `install-ios`・`run` に `xcodebuild`・`fastlane`・`gradle`・`gradlew`・`flutter build` を含むジョブを重いとみなす。判定は作成時にジョブの spec（JSON）へ入れる（列は足さない）
- Runner は重い枠が埋まっている間、受け取りに `heavy_ok: false` を付け、Hub は重いジョブを渡さない（付けない古い Runner には今までどおり渡す）。Hub は受け取りの応答に `job.heavy` を入れる。入っていない（古い Hub）ジョブは、Runner がそのジョブだけを動かす（重いジョブを並べないため）
- **Mac の入れ替え専用の枠**（2026-12-22 利用者の指示「Mac版はビルド後即時だ。例外なし」）：Mac に入れるジョブ（「マージ後の Mac・iPhone の組み立てと入れ替え」の見分けと同じ）は、枠・重い枠が埋まっていても待たせない。常駐 Runner は通常の枠とは別に、重くない物 3 件・重い物（`xcodebuild`・`flutter build` など）2 件の枠を持ち、通常の受け取りができない時に `install_only: true` と空いている種類（`install_lanes`）を付けて受け取る。Hub は渡したジョブの種類を `install_lane` で返す。種類は手順の中身で決め、定義の `heavy: false` は使わない（通常の重い枠を待たないための指定で、`xcodebuild` を重くない枠に数えると重い組み立てが重なるため）。重い方が埋まっていても、重くない物は待たない。数は Runner の設定の `max_light_install_jobs`・`max_heavy_install_jobs` で変えられる。Hub はこの受け取りには、この Mac の `/Applications` のアプリを入れ替えるジョブ（iPhone に入れるジョブと Xcode を指すだけのジョブは除く）だけを、通常の重い枠に数えずに渡す。手順がスクリプトの中にあって文から分からない入れ替え（`Upbeater` の `.upbeater/hub-local.yml` の `install`、`Lovers-Factory.` の `.upbeater/update.yml` の `update`、`Upbeater` の `.upbeater/runner-local.yml` の `install`、`materialMINT.` の `.upbeater/install-mac.yml` の `mac`、`ChottoMatte.` の `.upbeater/collector-install-mac.yml` の `mac`、`LIFElive.` の `.upbeater/install-mac-tools.yml` の `mac`）は、固定の一覧（`hub/src/apptargets.ts` の `isScriptMacInstallJob`）で渡す。また、同じ `concurrency` の組でこれらのジョブを後ろに待たせている順番待ちのジョブ（例：入れ替えの後の見張り）も渡す（組を 1 件ずつ順に動かす事は変えない。組の先頭が通常の枠を待つと、後ろの入れ替えが始められないため。入れ替えのジョブがあればそれを先に渡し、重いジョブと iPhone に入れるジョブは先頭でも渡さない）。入れ替えが `needs` で待っている検査は、固定の一覧（`isInstallPrecheck`：`Lovers-Factory.` の `.upbeater/update.yml` の `check`）の、既定の枝への push で起きた実行だけを、入れ替えのジョブが無い時に重くない枠へ渡す（`pull_request` の検査は渡さない。種類を送らない古い Runner にも渡さない）。同じリポジトリ・同じ定義の別の実行の同じジョブ（公開の定義はどのジョブでも）が受け取り済みの間は渡さない。専用の枠を持つのは常駐の macOS の Runner だけ。古い Hub は `install_lanes` を無視して `install_lane` を返さないので、新しい Runner はそのジョブの実行中はほかの専用の枠を使わない（合わせて 1 件）。`install_only` も無視するさらに古い Hub には、`heavy_ok: false` を付けるので重いジョブは渡らない。新しい Hub は、種類を送らない古い Runner には種類を分けずに今までどおり渡す。専用の枠の中でも最優先（押した順）を先に渡し、専用の枠のジョブは最優先の割り込みの重い枠に数えない（専用の枠のジョブは中断もしない）。同時に動く重い組み立ては、通常の重い枠の数（`max_heavy_jobs`）に専用の重い枠の数を足した数になることがある（`heavy: false` の定義が通常の枠で動くか、手順の文から重いと分からないスクリプトが組み立てれば、さらに増える）
- 枠・列の順番待ちは Runner 不在ではない：受け取れる Runner が動いていてほかのジョブを実行中なら、30 分を超えても「Runner 不在」のお知らせを出さない。列で待っているジョブにはクラウド Runner を起動しない
- **プロジェクトごとの列**：公開・TestFlight の定義のジョブは、同じリポジトリ・同じ定義ファイルの別の実行のジョブが受け取り済みの間は渡さない（リポジトリ × 定義ファイルごとに、同時に動くのは 1 つの実行のジョブだけ。同じ実行の中のジョブ・matrix は並べて動かす）。ほかのプロジェクトの公開・検査は待たせない
- **TestFlight の送信のやり直し**：送信の後で中断（Mac の再起動など）してジョブをやり直すと、ビルド番号は同じになる。`.upbeater/testflight.yml` は組み立ての前に、その番号が App Store Connect にあるかを 1 回調べ、あれば送らずに処理完了の待ちへ進む（調べられない時はそのまま送る。2026-12-26）
- 受け取りの順：受け取り済みのジョブが無いリポジトリのジョブを先に、その中は古い順（1 つのプロジェクトが枠を占めない）
- 列・重さの判定は受け取りの時の読み取りだけで行い、D1 の書き込みは増やさない。受け取り済みの行は jobs_claimed の部分索引で読み、候補は古い順に見つかった所で読むのをやめる（終わったジョブの履歴が増えても読む行は増えない）
- **移行ツール**：既存の `.github/workflows/*.yml` を読み、変換できる部分を変換し、変換できない部分を具体的に一覧で報告する。よく使われるアクション（checkout・setup-node・setup-java・Flutter の準備・cache・upload-artifact）は同等の組み込みアクションを用意する

## 実行環境（Runner）

- **Upbeater Runner**：macOS・Linux に常駐する（launchd・systemd）。単一の実行ファイルで配布する（Go）。ラベル例：`macos`・`linux`
- **クラウド Runner**：Mac が停止していても Linux のジョブを実行できるよう、Google Cloud Run Jobs 上で必要な時だけ起動する仕組みを持つ。**課金が発生するため既定では使わない**（設定が空なら何もしない）。使わない間は、Linux のジョブも手元の常駐 Runner が受け取る
- **費用の原則**：Upbeater は無料で動くこと。課金が発生する外部サービスに依存しない（任意の追加にとどめ、既定では無効）
- クラウド Runner の実装（開発順序5）：Hub は毎分、待ち行列に 1 分以上残り、受け取れる常駐 Runner が動いていない `linux`（`CLOUD_RUNNER_LABELS`）のジョブごとに、Cloud Run Job を 1 回起動する。起動のたびに、そのジョブだけを受け取れる期限つき（時間の上限＋30 分）の使い捨て Runner を作り、トークンは実行の環境変数で渡す（Hub にはハッシュだけ）。起動に失敗したら次の分にもう一度、起動しても 15 分受け取られなければ起動し直す。コンテナ（`cloud-runner/Dockerfile`）は `upbeater-runner run` が環境変数から設定を作り、1 件実行して終わる（ジョブが来なければ 3 分で終わる）。用意は `cloud-runner/deploy.sh <GCP のプロジェクト>`
- 各ジョブは使い捨ての作業場所で実行する（Linux はコンテナ、macOS は専用の一時ディレクトリ。Linux でコンテナエンジンが無い時は一時ディレクトリで実行し、ログにその旨を書く）

## 秘密情報

- Hub に暗号化して保存する。値は UnderTalk 経由で投入し、チャットに出さない
- ジョブの実行時だけ Runner へ渡し、ログからは自動で伏せる
- 既存の Actions Secrets と同じ名前で使えるようにする（GitHub から値は取り出せないため、UnderTalk 経由で再登録する）
- **入力ページ**（MCP・管理画面ができるまでの入口）：管理用トークンで、リポジトリと名前を決めた一回限りのページ（`/secret-form/<トークン>`）を発行する。スマホでも開け、伏せ字の欄に値を入れて送ると、決めた名前の分だけ暗号化して保存する。トークンは 256 ビットの乱数で、Hub にはハッシュだけを置く。期限は設けない。一度送ったら使えず、同じリポジトリに新しいページを発行すると、まだ使っていない前のページは使えなくなる。使い終わった記録は 1 日で消す。ページには値も、登録済みの値の一部も出さない（登録済みかどうかだけ）。JavaScript を使わず、`Content-Security-Policy`・`Cache-Control: no-store`・`Referrer-Policy: no-referrer` を付ける。発行：`node hub/scripts/admin.mjs secret-form --repo <owner/name> <名前>…`

## 端末への配布（組み込み機能 `distribute`）

- 成果物を R2 に置き、Hub が Ed25519 で署名したマニフェストを発行し、各端末の Upbeater アプリへ通知する（Android：FCM、iOS・macOS：APNs、Linux：WebSocket）
- 端末は署名と SHA-256 を検証してからインストールし、結果を報告する
- **Android**：PackageInstaller。Android 12 以降、Upbeater が導入元なら確認なしで更新できる
  - Upbeater アプリ自身の Android 向けアプリは、自宅の Mac でビルドして固定の署名鍵で署名し（`.upbeater/android-keygen.yml` で一度だけ作る。署名鍵は Mac の `~/.upbeater/android-signing` に置き、バックアップを取る）、`.upbeater/app-android.yml` で配る。versionCode は実行番号。アプリの中身（`app/**`）か定義を変えて main にマージしたら自動で組み立てて配り、手動でも実行できる（2026-12-26 利用者の指示）
  - 最初の 1 回だけは、同じ Wi-Fi の端末へ Mac から直接入れる（`.upbeater/android-install.yml`。端末のワイヤレス デバッグの接続先と、初回はペア設定のコードを入力で渡す）。配布と同じファイルを入れるため、端末は導入済みの APK の SHA-256 が配布のバージョンと同じなら導入済みとして扱う（自分自身の更新でアプリが入れ替え中に終了した後も同じ）
- **macOS**：`.app` を差し替えて再起動
- **Linux**：AppImage を差し替えて再起動
- **iOS**：組み込みアクション `install-ios`（macOS の Runner）で、Mac とペアリング済みの iPhone・iPad に同じ Wi-Fi 越しで `.app` を入れる（`xcrun devicectl`）。有料の Apple Developer 登録は使わず、Xcode に入れた Apple ID（無料）で署名する。Runner は証明書のチーム ID を `$UPBEATER_APPLE_TEAM` で渡す（例 `xcodebuild … -allowProvisioningUpdates DEVELOPMENT_TEAM=$UPBEATER_APPLE_TEAM`）。無料の署名は 7 日で切れるため、定期実行（例 `schedule: ['0 3 */3 * *']`）でビルドし直して入れ直す。`with`：`app`（.app のパス・必須）、`device`（名前か UDID。改行で複数。省くとペアリング済みで届くすべて）。届かない時は手順を失敗にし、次の実行で入れる。無料の署名で入れられるアプリは 1 台に 3 つまで（Apple の制限）。上限に達して断られた時は、その理由を日本語でログに出す

### 配布の実装（開発順序6）

- 新しいバージョンの照合は、端末のアプリが起動時・復帰時・15 分ごとに Hub に照合する（配布の通知に FCM・APNs は使わない）。iOS はこの照合の仕組みではなく、`install-ios`（同じ Wi-Fi 越しの導入）で配る。マージ・公開・TestFlight の完了通知だけは、下の「完了通知（APNs）」で Apple のプッシュ通知を使う
- バージョン：`distribute` の手順で Runner が送ったファイル（成果物の名前 `distribute-<OS>`）を候補にし、ジョブが成功して、既定ブランチの push・手動・定期実行のときだけ配布できるバージョン（ready）にする。通番はリポジトリ × OS ごと。PR・フォーク・失敗したジョブの成果物は捨てる。`distribute.install` に導入の設定（`package`・`bundle`・`bundle_id`・`when_running`・`health_seconds`）を書くと、署名に含めて端末に届く
- 端末 API：`POST /v1/devices/register`（一回限りの登録コード → 端末トークン。ハッシュのみ保存）・`GET /v1/devices/apps`（app_id はリポジトリの ID）・`POST /v1/devices/check`（途中のバージョンを飛ばして最新のバージョンの署名つきマニフェスト。取得の URL は 10 分の短期限で、暗号鍵は SECRETS_KEY から導く）・`POST /v1/devices/report`・`GET /v1/artifacts/:id`（Range・If-Range に対応）
- 安全装置（`dist_settings`）：OS ごとの一時停止・ロールバック（指定のバージョンに固定し、署名つきのロールバックの指示を出す）・段階的ロールアウト（先行する 1 台が入れ終えてから残り全台）。同じバージョンが 2 台以上で失敗したら、そのバージョンを止め（halted）、人の判断が要るものとして記録する
- MCP：`get_install_status`・`push_update`・`rollback`・`set_distribution`・`list_devices`・`create_device_code`

### 配布先の端末の指定（`dist_targets`）

- リポジトリ × OS ごとに、配る端末を指定できる。**1 行でもあれば、その端末だけに配る。行が無ければ、その OS の登録端末すべて**（従来どおり）。OS ごとに独立で、別の OS の配布には影響しない
- 設定：MCP `set_distribution` の `devices`（端末名か端末の ID の配列）。`[]` で解除、省くと今のまま。置き換えは `DB.batch` で一括（1 台でも誤りがあれば何も変えない）。`operations` に `kind=release`・`stage=targets` で残す
- 端末の探し方：呼び出した利用者（`owner_id`）の端末の中だけから、名前（または ID）で探す。他の利用者の端末は「登録されていません」（あるかどうかも知らせない）。次は日本語の誤りで断る：無い（`device_not_found`）・OS が違う（`device_os_mismatch`「端末「X」は ios の端末です。android の配布先には指定できません」）・名前が複数ある（`device_name_ambiguous`。`list_devices` の ID で指定する）・先行する端末が配布先の外（`canary_not_in_targets`）
- 端末への効き方（配布先でない端末にも `200` を返す）：
  - `GET /v1/devices/apps`：配布先でない端末には、そのリポジトリを出さない
  - `POST /v1/devices/check`：配布先でない端末には `{ update: false, latest_seq: <端末の現在のバージョン>, targeted: false }`。バージョンの有無も、ロールバックの指示も知らせない。一時停止・ロールバック・段階的ロールアウトは、配布先の端末にだけ働く
  - 段階的ロールアウト：先行する端末は配布先の中から選ぶ。指定が無い（または配布先の外になった）ときは、**配布先の中で最初に登録した端末**
  - 失敗で止める台数（`HALT_AFTER_FAILURES` = 2）：配布先の端末の失敗だけを数える。配布先が 2 台未満のときは配布先の台数で止める（1 台だけの配布先なら、その 1 台の失敗で止まる）。配布先でない端末の報告は `installs` に記録するが、数えない
  - 配布先の端末が削除されて実在しなくなったときも、指定は残る。実在する配布先が 0 台なら誰にも配らない（全台には戻さない）。戻すには `devices: []`
  - `get_install_status`：`targets`（OS ごとの配布先の端末名と ID。指定が無い OS は出ない）と、端末ごとの `targeted`（いま配られる端末か）を出す
- 端末の識別・登録は LOVE connect HUB 規格（第21章）の言葉に合わせる。端末の登録は「使い捨ての登録コード（規格の共有シークレット）」で行い、**端末の公開鍵**（ECDSA P-256 の公開鍵。非圧縮 65 バイトの base64url）を `POST /v1/devices/register` の `pub`・`sig` で**任意**に添えられる。添えたら、規格の登録の文面（`lch-pair-v1`・会社 ID＝持ち主・送り手 ID＝端末名・`device`・公開鍵・登録コード（正規化）の SHA-256）への署名を、取り込んだ本体の `verifyDeviceSignature`・`pairingMessage` で確かめ、合わなければ `PAIR_BAD_PROOF`（401）で断る（コードは使われない）。`devices.pub` に保存し、`list_devices` には指紋（SHA-256 の先頭 16 字）だけを出す。添えない端末は今までどおり登録できる（端末トークンによる認証は変えない）
- 規格の「送るたびの証明（`lch-device` 見出し）」「ログインのトークン」「承認の証明」は取り込んでいるが、Hub の端末 API では使わない。既存の端末アプリ（端末トークンだけで照合する）を壊さないため

## LOVE connect HUB の取り込み

- 本体（loverhetoric-gif/love-connect-hub の `src/`）を `tools/build-love-connect-hub.sh` で 1 つの `.mjs` にまとめ、`hub/src/vendor/love-connect-hub.mjs` に置く（自動生成・手で編集しない。1 行目にバージョンとコミット）。外部ライブラリは無く、標準機能（Web Crypto）だけなので Workers で動く。N.S Connection と同じ方式
- 取り込み方は `.lch/vendor.json`（`file`・`build`・`test`）。Rhetoric Studio のバージョン上げ（`lch-rollout`）が、本体の更新のたびにビルドし直して PR を作る（マージ・公開は人が行う）。Upbeater 自身には、本体を調べる定期処理は置かない
- 取り込みのバージョン：2.5.6（2026-12-05。2.2.0 から上げた）
- 使っているモジュール：`verifyDeviceSignature`・`pairingMessage`（端末の公開鍵）、`canonicalJson`・`importSigningKey`・`signEnvelope`・`verifyEnvelope`・`fromBase64Url`（封筒の正規の JSON・署名・返事の署名の確かめ。`hubout.ts` の `signEnvelope`・`verifyEnvelopeSig` が包む）。**封筒の署名を自前で書かない**。送り方（失敗の知らせの outbox と送り直し・COMMONS. の依頼の Service binding・ログ）は Upbeater の物として残す
- **HUB の受け口（`hubin.ts`。2026-12-15）**：WORLD ruler. からの手動実行の依頼 `api.upbeater.run.request`（HUB. 規格書 第19章）を `POST /hub` で受ける。届く道は 2 つ：Service binding の内部の住所 `https://upbeater.internal/hub`（Worker の時）と、Mac の Hub の Cloudflare Tunnel の公開のホスト名（2026-12-21 から。`wrangler.jsonc` の vars `HUB_IN_HOSTS` に書いた物だけ。今は `upbeater-local.loverhetoric.com`。WORLD ruler. の中継（WORLD-rulers. の `relay/src/residentupdate.ts`）は `UPBEATER_RESOLVE` があればそのホスト名の `/hub` へ直接送り、Service binding へは戻さない）。ほかのホスト名（旧アドレス・workers.dev・MCP の共通アドレス `mcp.loverhetoric.com`）は 404。公開のホスト名で受けるので、署名（必須）・固定の許可リスト・重複止めに加え、本文は申告をうのみにせず読みながら数えて 4 KB で止める（HUB. 規格書 第16章：HTTP は全レーンに使える）。封筒の形・時刻・署名（必須）・重複は取り込んだ本体の `createReceiver` で確かめ、重複止めの番号は D1 の `hub_inbox` に 1 日だけ残す（同じ依頼で 2 回起こさない。409 `DUPLICATE`）。**受ける組み合わせは `RUN_ALLOW` の固定の許可リストだけ**（今は `worldrulers` の `loverhetoric-gif/world-rulers.` の 3 件だけ：`.upbeater/commons-component-update.yml` の `mode` は `update` だけ、`.upbeater/resident-restart.yml`（常駐の再起動の道 B。2026-12-16、HUB. 規格書 版 2.5.22）の `target` は `worldrulers` だけ・`force` は `true`／`false` だけ、`.upbeater/install.yml`（Mac アプリの入れ直し。WORLD ruler. 設計書 5.131 の 4-3）の `target` は `mac` だけ・省けない。戻し・公開・ほかの値などは 403 `NOT_ALLOWED`）。汎用の手動実行の口にしない。実行は `run_workflow` と同じ coordinator の `/event`（既定ブランチの最新のコミット、`actor: hub:worldrulers`）。返事は同じ HTTP で署名した封筒 `{ok: true, env}`、本文 `b = {code: started|skipped, run?}`。実行の結果は返さない
- 寄せる前（自前の実装）に署名して `hub_outbox` に残った封筒は、同じ文面のまま送り直す。共通部品の署名が自前の署名と 1 文字も違わないことを、固定の鍵と封筒で確かめる（`hub/test/hub-compat.test.ts`）

## 接続口：MCP コネクタ

Hub に MCP サーバー（`/mcp`）を持たせ、claude.ai のコネクタとして接続する。Claude が会話から、いつでも実行・配信できる。

- 実行：`run_workflow`（手動実行）・`after_merge`（マージ後の Mac・iPhone の組み立てのやり直し）・`rerun`・`cancel`・`pause`
- 確認：`list_runs`・`get_run`・`get_logs`・`list_runners`
- 移行：`migrate_workflows`（Actions の定義を変換して PR を作る）
- 配布：`push_update`・`rollback`・`get_install_status`
- 秘密情報：`list_secrets`（名前のみ）
- GitHub 操作：`create_branch`・`commit_files`・`open_pr`・`merge_pr`・`cancel_auto_merge`・`set_auto_merge`（無効にするだけ）

### MCP の実装（開発順序4）

- `/mcp`（Streamable HTTP・JSON 応答）。認証は OAuth 2.1（動的クライアント登録・PKCE（S256）・リフレッシュトークンの回転・コードの再使用でその認可を失効）。利用者の確認は GitHub App のユーザー認証（`GITHUB_APP_CLIENT_ID`・Secret `GITHUB_APP_CLIENT_SECRET`）で行い、`ALLOWED_GITHUB_USERS` のアカウントだけを通す。利用者は `gh:<GitHub のユーザー ID>`。GitHub でのログインを使わない道として、管理者が「次の 1 回」を許可しておくと（`admin.mjs mcp-approve`、期限つき・一回限り・戻り先が claude.ai のときだけ）、claude.ai のコネクタはログインなしでつながる。Claude Code には接続用トークン（`admin.mjs mcp-connect`）を直接登録する
- ツール：`list_repos`・`register_repo`・`pause`（イベントでの実行を止める。手動実行は止めない。再開後は照合で最新に追いつく）・`run_workflow`・`list_runs`・`get_run`・`get_logs`・`rerun`・`cancel`・`list_runners`・`list_operations`・`migrate_workflows`（変換して PR。マージはしない）・`list_secrets`・`request_secrets`（入力ページの URL を発行。値はチャットに出さない）・`create_branch`・`commit_files`・`open_pr`・`merge_pr`・`ship_change`・`get_request`。配布のツールは開発順序6
- 自分のコミット：MCP で依頼したコミット・PR は `requested_refs` に記録し、Upbeater 自身の書き込みでもイベントとして扱う（マージの push は、コミットに対応する PR でも確かめる）。それ以外の自分の push はイベントにせず、既定ブランチなら処理済み（`last_seen_sha`）にして、定期照合が取りこぼしとして拾わないようにする

### MCP の新アドレスと Rhetoric アカウントの入口（LOVE connect COMMONS.・2026-12-03）

- **新アドレス**：`https://mcp.loverhetoric.com/upbeater`。ホストは全アプリで 1 つ（WORLD ruler. の中継が持つ）で、アプリはパスで分ける。中継が `/upbeater` 以下をこの Hub へ渡し、パスの頭（`/upbeater`）を外し、ホスト名は `mcp.loverhetoric.com` のまま渡す（`/upbeater` → `/mcp`、`/.well-known/oauth-*/upbeater` → `/.well-known/oauth-*`）。このため、ホスト名が `mcp.loverhetoric.com` の要求だけが新アドレスの要求（`hub/src/mount.ts`）。**旧アドレス（`upbeater.loverhetoric.com`）はそのまま動かし、消さない**（移行が終わるまで）。検査・マージ・配布・Runner・Webhook は旧アドレスのまま、何も変えない。
- 新アドレスで返す外向きの URL（資源・発行元・各エンドポイント・401 の案内・転送先・画面のリンクと送信先）は、頭に `/upbeater` を付ける。Cookie は `__Secure-` 始まり・Path は `/upbeater/oauth`（mcp.loverhetoric.com は全アプリで共有のため、Path=/ は使わない）。ツールの答えに出す URL（入力ページ・接続コードの Hub の URL）は `HUB_URL`（旧アドレス）を使う。
- **認可の流れ（新アドレスだけ）**：Google ログイン → 本人照合（`record.account.person.find`。持ち主の人 `UPBEATER_OWNER_PERSON` と一致した時だけ通す）→ COMMONS. で Face ID の承認（`api.worldrulers.approval.request`／`.state`、kind は permission）→ 認可コード → claude.ai へ戻る。認可画面は「Rhetoric アカウント」の見出しに「Googleでログイン」「Googleで新規登録」。新規登録はアカウントセンター（`ACCOUNT_CENTER_URL`）へ移り、`return_to` で認可画面へ戻る。
- **未登録の Google の案内**（COMMONS.md §14 項 12-2・Commons. 0.3.9）：本人照合の返事が `no_person`（台帳に無い Google）の時は、断るだけでなく「Googleで新規登録」のボタンでアカウントセンターの新規登録へ案内する。`return_to` は、保存した認可の問いから作り直したこの接続の認可画面（`https://mcp.loverhetoric.com/upbeater/oauth/authorize?…`。保存していない `code_challenge_method` は `S256` を足す）。登録済みだが持ち主と違う人（`ok` で人の ID が違う）には案内しない（新規登録しても通らないため）。`ACCOUNT_CENTER_URL` が無い時はボタンを出さない。人は作らない。
- **照合の結果を貯めない**（COMMONS.md §14 項 8-5・Commons. 0.3.10）：本人照合は接続（Google ログイン）のたびに台帳（`person.find`）を読み、結果を保存しない。アカウントセンターで外した Google は、外した後の接続から通らない。発行済みの OAuth のトークン（アプリ向けの接続）は人ごとの接続で、Google を外しても止まらない（止めるのは接続の解除。項 8-5 の決まりどおり）。
- **アプリ自身のログイン**（項 12-3）：Upbeater のアプリ（iPhone・Mac）は独自のログインを持たない。Hub との紐づけは MCP で発行する認証コード（`create_console_code`・`create_device_code`。項 4 の「認証コードの入力」）だけ。
- 認証・トークンの保持は COMMONS. に一本化する（Upbeater が持つのは OAuth のトークン〈今までどおり〉と、ログインの途中経過・承認待ちの 5 分だけ）。
- **照合の記録**：本人照合の答えは Worker のログに `{"ev":"commons-person-find","code","matched"}` の 1 行で残す（WORLD ruler. の `pc-person-find` と同じ形）。登録済みだが持ち主と違う時だけ、台帳の人の ID（秘密ではない）を `found` に添える。Google の SHA-256・sub・メールは出さない。持ち主が断られた時に、未登録（`no_person`）か `UPBEATER_OWNER_PERSON` の食い違いかを `wrangler tail` で見分けるため。
- **中継あての依頼は Service binding で送る**：新アドレスの要求は、WORLD ruler. の中継（`world-rulers-relay`）から Service binding（`UPBEATER`）で届く。その途中で中継自身の独自ドメイン（`world-rulers.loverhetoric.com`）へ fetch し直すと、Cloudflare に自分あての呼び出しとみなされて 522 になる（2026-12-04 にログで確認）。このため、新アドレスの認可の承認の依頼・状態の問い合わせは、Upbeater から中継への Service binding（`WORLDRULERS_RELAY`）で送る。binding が無い時は `HUB_WORLDRULERS_URL` へ普通に送る。失敗の知らせ（`hubout.ts`・定期処理から送る）は中継を経ない要求なので、今までどおり fetch のまま。
- **ほかのハブへの依頼の失敗の記録**：照合・承認の依頼・状態の問い合わせが失敗した時は `{"ev":"commons-hub-call-failed","f","why","status","code","field"}` の 1 行を残す（`why` は reply・fetch・no-key など。返事の符号と項目名だけで、封筒の本文・署名・鍵は出さない）。「承認を依頼できませんでした」の理由を `wrangler tail` で見分けるため（WORLD ruler. の中継は別の Cloudflare アカウントにあり、Upbeater の側からはそのログを読めない）。
- **持ち主の対応**：Upbeater のデータはすべて `owner_id = gh:<GitHub のユーザー ID>` で持つ。COMMONS. で承認した接続は、`ALLOWED_GITHUB_USERS` に載った既存の持ち主（`owners` の行）の `owner_id` で認可コードを出す（新しい持ち主を作らない）。`owners` の行がまだ無い時（GitHub ログインを使わず、事前の許可だけで接続してきた場合。2026-12-04 の本番がこれ）は、`ALLOWED_GITHUB_USERS` に載った数字の GitHub ID の `gh:<ID>`（GitHub ログインと同じ規則）を使う。行は作らない。
- **事前の許可（`oauth_preapprovals`）は新アドレスでは使わない**（旧アドレスの道。Google → 本人照合 → Face ID を飛ばさないため）。新アドレスでは GitHub のログインも出さない。
- **休眠**：`GOOGLE_CLIENT_ID`・`GOOGLE_CLIENT_SECRET`・`HUB_KEY_LOVERHETORIC`・`ACCOUNT_HUB_URL`・`UPBEATER_OWNER_PERSON` がそろうまで、新アドレスの認可は「準備中」を返すだけ。旧アドレスには影響しない。
- 保存先（D1・migration 0017）：`commons_logins`（Google ログインの途中経過。10 分で失効・1 回限り）・`commons_waits`（Face ID の承認待ち。5 分で失効・1 回限り）。保存するのは Google の sub の SHA-256 だけ（メール・名前は保存しない）。
- 台数規則（1 アカウント PC 3 台・1 台 1 アカウント・外した PC は即時失効）は COMMONS. 側の規則。Upbeater には端末の台数を数える処理を持たない。

### 承認後のマージのエンドポイントと削除の手段

- **WORLD ruler. はもう使わない（2026-12-05 から Mac の gh でマージ）**。WORLD ruler. は作業場所での試験の通過を確かめてから、利用者の Mac の `gh` で PR をマージする。このエンドポイント・`merge_pr`・自動マージは消さずに残す（対象でないリポジトリと、元に戻す時のため）。WORLD ruler. だけに任せるリポジトリでは断る（下の「マージを WORLD ruler. だけに任せるリポジトリ」）
- `POST /v1/release-merge`：外部の承認の仕組み（WORLD ruler. の release）が、利用者の承認の後にマージを依頼するエンドポイント。認証は `/mcp` と同じ（接続用トークン `upb_m_`、または OAuth の `upb_at_`）。本体は `{repo, number, request_id}`（`request_id` は必須）。未登録のリポジトリは自動登録して、`mergePrOp` に `request_id` を付けて実行する。同じ `request_id` の再依頼は、完了済みなら完了済みの結果を返す（二重にマージしない）。同じ `request_id` で別の内容は拒否する。答えは `{ok:true, merged:true, note?}` か `{ok:false, merged:false, reason, code, retryable, needs_human}`（`reason` は日本語。値・トークンは出さない）。認証の失敗は 401、入力の誤りは 400、マージの失敗は 200 で `ok:false`
- **マージを断る時の文面（全経路で共通。`hub/src/refusal.ts`）**：`merge_pr`・`ship_change`・`/v1/release-merge`・自動マージの予約と評価など、マージを断る・止める・待たせる全ての経路は、理由が何であっても、次の 4 点を日本語の 1 つの文章で返す。状態（例：「下書きです」）を言うだけで終わらせない。
  1. 何を止めたか：リポジトリ名と PR 番号・題名（題名は 60 文字まで）
  2. なぜ止めたか：止めた決まりと、その決まりがある理由（下書き・閉じたPR・衝突・必須の検査の失敗や保留・ブランチ保護・GitHub が拒否・PR が無い・GitHub App が届かない・自動マージが無効・認証の失敗など）
  3. 今の状態：マージも公開もまだ行われていないこと（自動マージは、予約が残っているか止まっているかも書く）
  4. どうすれば進められるか：誰が何をすればよいか（作業した Claude Code・持ち主・利用者のどれが、何をして、どう承認を求め直すか）
  形は「{repo} の PR #{n}「{題名}」のマージを止めました。理由：… 現状：… 進め方：…」。同じ内容を `details.refusal`（`what`・`reason`・`state`・`next`）にも返す。文面は `REFUSALS`（理由ごとの部品）に集め、新しい断りの理由を足す時は部品を足して、`hub/test/merge-refusal.test.ts` に 4 点の試験を加える。自動マージは `auto_merges.title`（PR の題名。予約した時と GitHub から PR を読んだ時だけ書く）を使って、GitHub を読む前の断りにも題名を添える。中継（WORLD ruler.）は、この文面を利用者へ短く切らずにそのまま見せる
- `delete_secret`（`repo` 省略で全リポジトリ共通・`name`）：秘密情報を 1 つ消す。値は返さない
- `unregister_repo`（`repo`）：登録を外し、そのリポジトリの秘密情報・入力ページ・定義の写し・配布の設定も消す。実行の履歴・配布の記録が残っているリポジトリは消さず `repo_has_history` を返す（履歴の削除は別の手段）。GitHub 側には何もしない
- 2 つの削除のツールは取り消せない。利用者の承認（WORLD ruler. の destructive）の後にだけ使い、ツールの説明にもそう書く。どちらも `operations` に記録を残す（秘密情報の値は記録しない）

## GitHub 操作の内製化

claude.ai の GitHub コネクタでは、PR 作成時の確認画面が読み込めず作業が止まる事象が起きた。Upbeater は自前の GitHub App で、ブランチ作成 → コミット → PR → マージを一続きで実行する。失敗しても止まらず、フェーズ・理由・再試行の可否を返す。操作できるリポジトリは、既存の認証（`ALLOWED_GITHUB_USERS`）と GitHub App が届くものすべてで、`register_repo` による事前の登録は要らない（未登録のリポジトリは、操作の時にその場で自動登録する：行の作成と既定ブランチの定義・定期実行の写しの読み込み。登録の作業は利用者に見せない）。GitHub App が届かないリポジトリは `app_not_installed`（日本語の理由）で断る。`register_repo` は互換のために残し、登録済みなら定義を読み直すだけ。リポジトリを指定するすべての道具が、未登録なら自動登録する（読むだけ・消すだけの道具も含む）。main への直接書き込みは禁止する。

## マージを WORLD ruler. だけに任せるリポジトリ（2026-12-24）

WORLD ruler. の検査（作業場所での試験・根拠・不具合の直しの洗い出し）を通らずに main に入る道を減らすため、設定に書いたリポジトリでは、Upbeater からのマージを理由付きで断る（world-rulers/SPEC-747 の（3）。`hub/src/mergegate.ts`）。Upbeater の公開・ビルド・PR の作成は変えない。

- **設定**：`hub/wrangler.jsonc` の vars。どちらかが空なら何も断らない
  - `MERGE_GATE_REPOS`：対象（カンマ区切り。`owner/name` か、持ち主の全部の `owner/*`。大文字小文字と末尾のピリオドの違いは同じとみなす）。GitHub の古い名前からも届くため、持ち主の単位で書く
  - `MERGE_GATE_ENTRIES`：断る口（`auto_merge`・`merge_pr`・`ship_change`）。`/v1/release-merge` は `merge_pr` に含む
  - `MERGE_GATE_BY`・`MERGE_GATE_GUIDE`：断る文に書く、任せた先の名前と代わりの出し方（本体には特定の仕組みの手順を書かない）
- **戻し方**：戻す口を `MERGE_GATE_ENTRIES` から外して main に入れる（空にすると全部戻る）。hub-local が Hub を入れ替えて効く。開いている下書きでない PR は、次の確かめ（最長 6 時間後）か次の push で元の自動マージに戻る。リポジトリごとの自動マージの設定（`auto_merge_enabled`）は変えていないので、戻す値は無い
- **切り替えの置き場**：main に入る変更だけ。MCP のツールと管理 API には切り替えを置かない（AI が自分で切り替えて抜けられないようにする）。`list_repos` の `merge_gate` で、断る口が見える
- **`merge_pr`・`ship_change`**：code `merge_gate` で断る。`ship_change` は PR まで作り、`details` に番号とアドレスを返す。PR は下書きにしない（WORLD ruler. の見回りは下書きを拾わないため）
- **断らない物**（`merge_pr`・`ship_change`）：マージ済み・閉じた PR、既定のブランチに入らない PR（積み上げの PR。main に入る時に WORLD ruler. の検査を通る）。向き先は、マージの直前に読んだ GitHub の今の既定ブランチと比べる
- **自動マージ**：`auto_merge: true` は、向き先によらず PR だけ作って予約を断る（断った理由を答えに入れる）。下書きでない PR が開いた時は、断った記録を `auto_merges`・operations に残し（code `merge_gate`）、マージはしない
- **残った PR を黙って止めない**：断ってから 60 分（`GATE_NOTICE_MS`）たっても下書きでないまま開いていれば、任せた先の流れに乗っていないとみなし、要対応に出す（`merge_gate_left`）。下書きに戻る（`merge_gate_draft`）か、マージ・クローズで外れる。WORLD ruler. の見回りが拾わない PR（検査の定義が無い・見回りの始めから開いている・開いている PR が 100 件を超える・Mac に作業コピーが無い）もここで分かる
  - 60 分は、見回りの間隔（5 分）と担当の起動の順番待ちより長く取った。push では数え直さず、下書きを外した時に数え直す（WORLD ruler. はマージの直前に下書きを外すため、すぐには知らせない）
  - 下書きへの切り替え・準備完了・クローズは Webhook で反映する。GitHub に確かめるのは、知らせる前の 1 回と、Webhook の取りこぼしに備えた 6 時間ごと（`GATE_RECHECK_MS`）だけ（今までの待機中の予約は 1 時間ごと）
  - 見守りは 7 日の期限では終えず、PR が閉じるまで続ける
  - 別のリポジトリから出た PR と、既定のブランチに向いていない PR は、前から自動では予約しない。流れに乗せる方法は断りの文に書く

## 検査通過後の自動マージ

（「マージを WORLD ruler. だけに任せるリポジトリ」で `auto_merge` を断っている間は、この章のマージは行わない）

AI のセッションが `merge_pr` を呼ぶと、利用者側の自動の安全判定で止められる。利用者の設定（許可リスト）を変えさせる作りは採らない。代わりに「マージを AI が行う」のをやめ、「持ち主が事前に有効にした規則に従って、Upbeater 自身がマージする」（GitHub の auto-merge と同じ考え方）。

- **設定（リポジトリごと）**：`repos.auto_merge_enabled`（**既定 1＝有効**。2026-12-08 から。新しく登録するリポジトリは `gitops.ts`・管理 API の登録の時に 1 で作る。既にある登録分は migration `0020_auto_merge_default_on.sql` で一括で 1 にする。この migration は Hub の公開＝WORLD ruler. の承認（恒久指示 P24 の委託）を経たマージでだけ当たるため、一括の切り替えも持ち主の承認を経る）と `auto_merge_method`（既定 squash）。**有効にできるのは持ち主だけ**：管理 API `PUT /v1/admin/auto-merge`（`ADMIN_TOKEN` が要る。AI は持たない）。MCP の `set_auto_merge` は**無効にする**ことだけができる（安全な向き）。`list_repos` で状態が見える
- **予約**：`open_pr`・`ship_change` の `auto_merge: true`（`ship_change` では即時のマージの代わりに予約する）。設定が無効なら予約の時点で `auto_merge_disabled`（needs_human）で断る。予約は `auto_merges`（リポジトリ × PR 番号で 1 件）に残る。状態は waiting（待機）・merging（マージ中）・merged・cancelled・closed・stopped（人の判断待ち）
- **マージの条件**（すべて満たした時だけ）：設定が有効／PR が下書きでない／予約したコミット（head）に対する Upbeater の run（`runs.sha`・種類を問わない）が 1 件以上あり、すべて完了して success（`definition_error`・cancelled は失敗。run が 10 分たっても 1 件も無ければ needs_human）／衝突が無い（behind・dirty は main を 1 回取り込む。取り込みで head が変わるので**新しい head の検査を待ち直す**。取り込めない衝突は stopped にして needs_human で残す）／ブランチ保護・必須の検査を満たす。マージには**検査済みの SHA** を渡す（検査していないコミットをマージしない）
- **起きた時に評価する（定期の問い合わせはしない）**：run の完了（`flushChecks` の後）／Webhook の pull_request（synchronize＝新しい head：検査を待ち直す、closed＝取り消し・マージ済みの記録、ready_for_review）／Cron（5 分ごと。DB の run がすべて成功している予約だけ GitHub を読む。判定待ち・保留中の検査は間隔を広げ、12 回で stopped にして needs_human）。7 日たった予約は期限切れで閉じる
- **失敗・取り消し**：検査が失敗なら予約は残して理由を needs_human で 1 度だけ記録し、再実行の成功か新しいコミットで評価し直す。PR が閉じられたら closed。取り消しは `cancel_auto_merge`。二重のマージは、waiting → merging の条件つき更新で防ぐ
- **記録**：すべてのフェーズを operations の kind `auto_merge`（reserved・waiting・head_changed・merged・stopped・cancelled・closed）に残し、`get_request` に予約の現在の状態と履歴を出す。既存の `merge_pr`・`open_pr`・`ship_change` の道具の動作は、`auto_merge` を指定しない限り変えない（開いた PR は下の「自動の予約」の対象になる）
- **自動の予約（2026-12-08）**：`auto_merge: true` を付けずに開いた PR（`gh`・GitHub の画面・Upbeater の `open_pr` のどれでも）も、Webhook の pull_request の opened・reopened・ready_for_review・synchronize で、Upbeater が自動で予約する（`request_id` は `auto:pr<番号>`）。各リポジトリの側には設定も定義も足さない。予約するのは次をすべて満たす PR だけ（**除外**）
  - リポジトリの自動マージが有効（持ち主が無効にしたリポジトリは予約しない）
  - 下書きでない（下書きは準備完了 ready_for_review の時に予約する。作業中の PR を止めておく正式な方法は下書き）
  - 開いているフォークでない（head のリポジトリ＝base のリポジトリ）
  - 開いた人が Upbeater の GitHub App（`UPBEATER_BOT_LOGIN`）か `ALLOWED_GITHUB_USERS` の利用者（知らない人の PR は自動ではマージしない）
  - 向き先が既定の枝
  - 人が `cancel_auto_merge` で取り消した予約は作り直さない。自動の予約が PR のクローズで閉じた後に開き直されたら作り直す。今ある未マージの PR は、次の push・準備完了の時に予約される（有効にした瞬間に一斉にマージしない）
  - 自動の予約の状況は、案件カードのマージの段（waiting・merging は実行中）と、operations の kind `auto_merge` の記録（理由の code は quiet・pacing・merged など）で見える。`get_request` は依頼 ID の無い自動の予約を返さない。止めたい PR は下書きに戻すか `cancel_auto_merge` で取り消す
- **「検査は手元で行う」がオンの間（PR に run が無い時の扱い）**：PR の head には run が作られない。検査（型・試験）は AI の作業場所で行い、WORLD ruler. が試験の通過を確かめる。そこで Upbeater は次の条件で**検査の結果を待たずにマージへ進む**
  - **静かな時間 30 分**（`QUIET_MS`）：予約・最後の新しいコミットから 30 分、新しいコミットが無いこと。新しいコミットのたびに数え直す（code `quiet`）
  - その後は上の GitHub の判定をそのまま使う：衝突が無い・ブランチ保護と必須の検査を満たす。さらに保護の無いリポジトリでも、**必須でない GitHub 側の検査・コミットの状態**（mergeable_state `unstable`）に失敗があればマージせず needs_human、保留があれば待つ
  - マージには、静かな時間を数えた head の SHA を渡す（その後にコミットが積まれたらマージしない）
  - オフの時は今まで通り（run が 10 分たっても 1 件も無ければ needs_human）。`merge_pr`・`/v1/release-merge` は、GitHub の検査が無ければそのままマージできる
- **自動マージどうしの間隔 5 分**（`MERGE_SPACING_MS`。全リポジトリ合わせて）：直前 5 分に自動マージがあれば、残りの時間だけ待つ（code `pacing`）。1 時間に多くて 12 件
- **検査の無いリポジトリの扱いの決め方（恒久指示 P20）**
  - 「最低限の検査を足す」は採らない：各リポジトリに定義を足して回ることになり（利用者の指示で禁止）、PR ごとの run は D1 の書き込みの主因として止めたもの（上限 10 万行／日の 83% に達した記録がある）
  - 「競合が無ければマージする」を、上の除外・静かな時間・GitHub 側の検査の確認・間隔で守って採る。検査そのものは WORLD ruler. の作業場所での試験（test_run）が受け持ち、公開の後に壊れた時は `rollback` で動く版に戻せる
  - 静かな時間 30 分の根拠：AI の作業は push が数分おきに続くため、10 分（今までの「run が始まらない」の目安）では試験の待ちや考え中に途中の PR をマージしうる。30 分待つことの利用者の不利益（マージが 30 分遅れる）は、途中の変更が main と公開に入る不利益よりずっと小さい
  - 間隔 5 分の根拠：GitHub の二次的な制限（内容を作る要求は 1 分に 80・1 時間に 500 まで）よりずっと少なく、2026-11 にアカウントが止められた「PR を作って数秒でマージ」の繰り返しにならない。Cron（5 分ごと）と同じ間隔
- **恒久指示 P24 との関係**：マージ・公開の承認は WORLD ruler. に委託している。自動マージを有効にする一括の切り替え（migration）は WORLD ruler. の承認を経た Hub の公開でだけ当たり、持ち主はいつでも `set_auto_merge`（無効にするだけ）・管理 API で止められる

## 検査は手元で行う（2026-12-05）

D1 の書き込み（1 日 約 4.95 万行。上限は 10 万行）の主因は、PR と枝への push ごとの検査の実行（runs・jobs・check_updates・check_runs・operations）だった。検査（型・試験）は AI の作業場所で行い、WORLD ruler. がその結果を記録してから Mac の `gh` でマージする。Upbeater は公開・TestFlight など、main に入った後の処理だけを受け持つ。

- **設定**：wrangler の変数 `LOCAL_CHECKS`。**既定はオン**（値が無い・`"1"` などはオン、`"0"`・`"false"`・`"off"` だけがオフ）。特定のリポジトリ名では分けず、全リポジトリに同じ決まりで効く
- **オンの時の決まり**（定義ファイルの `on` で判断する。ワークフローの名前・ファイル名では分けない。名前で分けると db-migrate・preview などが漏れるため）
  1. `pull_request` では、実行（runs）を作らない。既定の枝以外への `push` では、**既定の枝の定義の写し（`syncWorkflows` の `workflows` 表）に、その枝を `on.push.branches` で名指しした定義**（`site-draft/**` などの型も含む。`!` の除外も効く）がある時だけ、その定義の実行を作る（2026-12-08 変更。例：RhetoricISM の `preview-home.yml` は `site-draft/loverhetoric/**` を名指しし、Rhetoric Studio の下書きの push でプレビューを公開する）
     - 判定は GitHub を読まずに写しで行う。一致する定義が無い push は、Webhook の受け口で、Durable Object を呼ぶ前・GitHub を読む前・D1 に書く前に打ち切る（読むのは写しの 1 回だけ）。RepoCoordinator の `handleEvent` でも GitHub を読む前に同じ判定をして、公開の前から待ち行列に残っていた分も作らない
     - 動かすのは、写しで名指しされていて、かつ枝のコミットの定義でも枝が一致する定義だけ（中身は枝のコミットの物を使う）。枝の中で定義を書き換えて名指しを足しても、写しに無ければ動かない（下書きの枝から秘密情報つきの定義を起こせないようにする）
     - 枝の指定の無い定義（下の 2）は、既定の枝以外への push でも動かさない。枝のコミットで定義の書き方が誤っていても `definition_error` の実行は作らない（知らせるのは既定の枝だけ）
  2. 既定の枝への `push` では、**枝の指定の無い push**（`on.push` に `branches` が無い定義。例：すべての push で動く `check.yml`・warphole の `preview.yml`）だけを動かさない。`branches` を書いた定義（`[main]` のほか `**` などの型も含めて「名指し」と扱う）は今まで通り動く（公開・TestFlight・db-migrate・gas-check・build・update など）。`paths` の絞り込みも今まで通り効く。定義と定期実行の写し（`syncWorkflows`）と `last_seen_sha` の更新は今まで通り行う
  3. 動かさない分は run・job を作らず、`check_updates`・`check_runs` も作らず、`operations` にも 1 件ずつは書かない（D1 の書き込みを増やさない）。Webhook では `webhook_deliveries` の持ち主の書き直しもしない
  - 既定の枝への push で定義ファイルの書き方が誤っている時は、今まで通り `definition_error` の実行として知らせる（件数は少なく、公開の定義が壊れたことに気づくため）
- **変えない物**：タグの push・手動（manual）・定期（schedule）・ブランチの削除（delete）の実行。案件カード（`cases`）の記録、マージの完了通知（APNs の `enqueueDone`）、LIFElive への転送、要対応の整理、自動マージの予約への反映、`webhook_deliveries` の重複防止
- **オフの時**：今まで通り、PR と全ての枝の push で検査を動かす
- **Hub を Mac のローカルへ移した後も**同じ決まりで動く（写しは `workflows` 表をそのまま使う。D1 と同じ形の部品の上で、問い合わせは変えない）

## Hub を Mac のローカルで動かす（D1 を使わない・2026-12-08 利用者の決定）

### 決めたこと

- Upbeater は D1 を使わない。Hub（`hub/`）を、Runner が動く Mac の上で常駐させ、データはその Mac の中に置く。クラウドには何も保存しない（D1・Durable Objects・KV・R2 を使わない）
- 外から届く入口（GitHub の Webhook、claude.ai の MCP、Runner・アプリ・端末の API）は、Cloudflare Tunnel（無料）で Mac のローカルの Hub を今と同じアドレス `upbeater.loverhetoric.com` で外に出す。Tunnel は受け渡しだけで、何も保存しない
- 理由：ジョブはもともとこの Mac の Runner だけが動かしており、Mac が止まっている間はジョブもどのみち動かない。記録を Mac に置いて困る場面が無く、D1 の無料枠（1 日 書き込み 10 万行・読み取り 500 万行）に左右されなくなる

### 変える物と変えない物

Hub のコードは、問い合わせ（321 か所）と表の作り替え（migrations 22 本）を書き直さず、Workers の部品を Mac の上の同じ形の部品に差し替える（調べた結果、使っているのは `prepare`・`bind`・`first`・`all`・`run`・`raw`・`batch` と、結果の `meta` だけ）。

| Workers の部品 | Mac の上の部品 | 守ること |
| --- | --- | --- |
| D1 | `node:sqlite`（Node.js 22 の標準機能）の上に、D1 と同じ形の薄い層を置く。ファイルは `~/Library/Application Support/Upbeater/hub/upbeater.sqlite`（WAL） | `batch` は 1 つのトランザクションで実行する。`meta.changes`・`meta.last_row_id` を返す。migrations は同じファイルを順に当て、当てた記録を表に残す |
| R2（ログ・成果物・キャッシュ・配布物） | 同じキーの並びのファイル（`…/hub/blobs/<キー>`）。書き込みは一時ファイルに書いてから名前を変える（途中で落ちても半端なファイルを残さない） | SHA-256 の照合は今と同じ。一覧（`list`）は前置きでファイルを並べる |
| Durable Object（`RepoCoordinator`） | リポジトリごとに 1 本の直列の待ち行列（同じプロセスの中）。未処理のイベント（`pending`）と再試行の予定は SQLite の表に置く | 同じリポジトリのイベントは 1 件ずつ処理する。プロセスが落ちても、起動時に `pending` から続ける |
| Cron（5 分ごと） | 同じプロセスの中のタイマー（5 分ごと。前の回が終わってから次を始める） | 間隔は今と同じ。止まっていた間の回は一度だけ補う（`schedules` の今の決まり） |
| `fetch`（APNs） | APNs は HTTP/2 が要るため、APNs だけ `node:http2` で送る | ほかの送信は標準の `fetch` のまま |
| Worker の秘密情報 | macOS のキーチェーン。値は HeavyWorker 経由で入れ、Hub は起動時に読む | 名前だけを設計書に書く（下） |
| `wrangler deploy`（`deploy-hub`） | Hub の自己更新（下の「Hub の更新」） | 失敗したら必ず動いていたバージョンに戻す |

- 実行するのは Node.js（今の Mac は 22.15）。`launchd` の常駐（`KeepAlive`）で、落ちたら自動で起動し直す。Tunnel の `cloudflared` も同じく `launchd` で常駐させる
- LOVE connect HUB の部品（`hub/src/vendor/love-connect-hub.mjs`）は Node.js 22.6 以上で同じように動く（規格書 第16章）。Durable Object に置いていた重複防止の記憶は、SQLite の表に置く
- 同じコードを Workers でも動かせる形のまま残す（切り替えの後で戻せるように）

### 秘密情報（名前だけ）

`WEBHOOK_SECRET`・`SECRETS_KEY`・`ADMIN_TOKEN`・`GITHUB_APP_PRIVATE_KEY`・`GITHUB_APP_CLIENT_SECRET`・`GCP_SERVICE_ACCOUNT_KEY`・`MANIFEST_SIGNING_KEYS`・`APNS_KEY_P8`（`APNS_KEY_ID`・`APNS_TEAM_ID`）・`GOOGLE_CLIENT_ID`・`GOOGLE_CLIENT_SECRET`・`HUB_KEY_LOVERHETORIC`・Tunnel のトークン。すべて HeavyWorker で受け渡し、キーチェーンに置く。リポジトリ・ログ・チャットに出さない。`SECRETS_KEY` は今の値をそのまま移す（変えると保存済みの秘密情報が読めなくなる）。改行を含む値（`GITHUB_APP_PRIVATE_KEY`・`GCP_SERVICE_ACCOUNT_KEY`・`APNS_KEY_P8`）は、`security find-generic-password -w` が 16 進で出すため、Hub が読む時に元の文字列へ戻す（`hub/src/platform/node/server.ts` の `decodeKeychainOutput`。16 進そのものが値の秘密情報は戻さない）。

### 外からの入口と、届かなかった Webhook

- `upbeater.loverhetoric.com`：Worker のルートを外し、Tunnel の公開ホスト名に付け替える。GitHub App の Webhook の送り先・アプリ・端末の Hub のアドレスは変わらない
- **Runner の Hub のアドレス**（2026-12-13 に確かめた）：Mac の Runner の設定（`config.json` の `hub_url`）は Worker の `workers.dev` のアドレスを直接指している。`workers.dev` は Tunnel に付け替えられないため、切り替えでは Runner の `hub_url` を `https://upbeater.loverhetoric.com` に直して Runner を起動し直す（直さないと、Runner の「仕事はあるか」が Worker と D1 に向いたままになる）。手元の `~/.upbeater/hub-secrets.json` の `hub_url` も同じく直す
- `mcp.loverhetoric.com/upbeater`：WORLD ruler. の中継（Worker）が Service binding で渡している。Service binding は Worker どうしでしか使えないため、中継の送り先を Tunnel のホスト名への `fetch` に変える。同じゾーンの、Cloudflare を通るホスト名への `fetch` はオリジンへのサブリクエストとして届く（Cloudflare の公式資料で確認）。**WORLD-rulers. の変更が要るため、別の作業として切り出す**
  - **元のホスト名の引き継ぎ**：Hub は新アドレスの要求を「ホスト名が `mcp.loverhetoric.com`」だけで見分けている（`hub/src/mount.ts` の `isMounted`）。Service binding は元の URL のまま渡すが、Tunnel のホスト名へ `fetch` し直すと Host が Tunnel のホスト名に変わり、新アドレスの要求が旧アドレスとして扱われる。切り替えの前に次のどちらかで引き継ぐ（フェーズ 2 で確かめて決める）
    - 中継が URL は `mcp.loverhetoric.com` のまま、行き先だけを Tunnel のホスト名にする（`fetch` の `cf.resolveOverride`。同じゾーンで使えるかを確かめる）
    - 中継が元のホスト名を見出しに入れ、Hub は中継からの物と確かめられた時だけ信じる（LOVE connect HUB の署名と同じ会社の署名キーで見出しに署名する。署名の無い・合わない見出しは無視する）
    - **決定（2026-12-13）：1 つ目（`resolveOverride`）を使う**。Cloudflare の資料（Workers の Request の `cf.resolveOverride`）では「URL のホストと上書き先のホストが同じゾーンの時だけ効き、Host 見出しは URL のまま」。`mcp.loverhetoric.com` と Tunnel の試しのホスト名はどちらも `loverhetoric.com` のゾーンなので条件を満たし、Hub のコードは変えなくてよい。合わない時は黙って無視されるため、Tunnel を作った後に本物の要求で Host が `mcp.loverhetoric.com` のまま Mac の Hub に届くことを確かめる（Tunnel の入口の決まりは、ホスト名を問わず `http://127.0.0.1:8790` へ渡す 1 行にする）。届かなければ 2 つ目に切り替える
- 失敗の知らせ（`hub_outbox`）は Mac から中継の公開アドレスへ普通に送る（Service binding は要らない）
- Mac が止まっていた間の Webhook：GitHub App の「失敗した配達」を、Hub の起動時に 1 回だけ一覧で取り、まだ受けていない配信 ID だけを再配達してもらう（間隔 5 秒以上・回数に上限。定期的な問い合わせはしない）。GitHub が配達を残すのは約 3 日のため、**3 日を超えて止まっていた時の取りこぼしは戻らない**。その時は MCP `after_merge`・`register_repo` で取り直す

### データの移し方

- 移すのは設定と身元の表だけ：`owners`・`repos`（`next_run_number` を含む。ビルド番号・TestFlight の番号が戻らないように必ず移す）・`workflows`・`schedules`・`secrets`（暗号化のまま）・`runners`・`devices`・`push_devices`・`apns_token`・`dist_settings`・`dist_targets`・`releases`・`installs`・`notify_settings`・`oauth_clients`・`oauth_tokens`・`oauth_preapprovals`・`mcp_tokens`・`auto_merges`（開いているもの）・`hub_out_state`
- 移さない（履歴）：`runs`・`jobs`・`steps`・`log_chunks`・`operations`・`check_updates`・`check_runs`・`webhook_deliveries`・`cases`・`notify_events`・`hub_outbox`・期限の短い表（`oauth_codes`・`oauth_requests`・各種の登録コード・`secret_forms`・`commons_*`・`github_requests`・`requested_refs`・`artifacts`）
- 移す時に D1 を読むのは一度だけ（表ごとに全件を 1 回）。配布物（R2）は、端末が今のバージョンを照合するのに要る最新のものだけを移す

### 切り替えと戻し方

1. 切り替えの前は、Worker と Mac の Hub の両方を動かし、Mac の Hub は別のホスト名で試す（本物の Webhook はまだ Worker）
2. 切り替え（WORLD ruler. で承認を取る）。命令は `hub/` で、wrangler のログイン（`wrangler whoami`）の上で行う。`A` はアカウント ID、`T` は `npx wrangler auth token` の値（画面・ログに出さず、命令の中で使うだけ）。前もって `deploy-hub` の push の起動を外しておく（2026-12-15。`on` は `manual` だけ）
   1. 前の状態を控える：`npx wrangler deployments list`（今のバージョン）、`GET /accounts/A/workers/domains?service=upbeater-hub`（独自ドメインの ID。2026-12-15 に確かめた：`upbeater.loverhetoric.com` はルートではなく Worker の独自ドメイン。`wrangler.jsonc` に書いていないため `wrangler deploy` は付け直さない）
   2. Worker の一時停止（`pause`）は 3 つ：定期処理を止める `PUT /accounts/A/workers/scripts/upbeater-hub/schedules`（本文 `[]`）／`workers.dev` を止める `POST /accounts/A/workers/scripts/upbeater-hub/subdomain`（本文 `{"enabled":false}`）／独自ドメインを外す `DELETE /accounts/A/workers/domains/<ID>`。Durable Object（`RepoCoordinator`）のアラームは外から起こされなくなるので、5 分待ち、`npx wrangler tail upbeater-hub` に何も出ないことを確かめてから次へ進む（取り込みの後に D1 へ書かれた分は移らないため）。WORLD ruler. の中継からの Service binding だけは残る（下の 7 まで、Upbeater の MCP を使わない）
   3. ローカルの Hub を止めて設定の表を移す（`node hub/scripts/local-import.mjs`。入れる前の写しを取る）
   4. `upbeater.loverhetoric.com` を Tunnel へ付け替える：`cloudflared tunnel route dns upbeater-hub upbeater.loverhetoric.com`（Tunnel の入口の決まりは、ホスト名を問わず `http://127.0.0.1:8790` へ渡す 1 行）。`curl https://upbeater.loverhetoric.com/healthz` が Mac の Hub から答えることを確かめる。独自ドメインを外した後で、元の DNS の記録が消えていることを確かめてから行う。続けて、GitHub App の Webhook の送り先（`PATCH /app/hook/config`。App の JWT で呼ぶ）を `https://upbeater.loverhetoric.com/webhook/github` に直す（2026-12-15 の切り替えでは、送り先が `workers.dev` のままで、一時停止の後の配達がすべて 404 になった）
   5. ローカルの Hub を `node hub/scripts/local-service.mjs install --redeliver on` で起動し直す（以後の自己更新でも引き継ぐ。plist が変わった時は常駐を外して登録し直し、環境変数を読み直させる）。起動の時の再配達は 1 回だけなので、必ず 4 の付け替えの後に行う（先に起動すると、GitHub が付け替え前のホスト名へ送り直して、また失敗する）
   6. Runner の `config.json` と `~/.upbeater/hub-secrets.json` の `hub_url` を `https://upbeater.loverhetoric.com` に直し、Runner を起動し直す
   7. 中継の送り先を変える（WORLD-rulers. の別の作業の PR をマージして `deploy-relay`）：`/upbeater` を Service binding から `upbeater-local.loverhetoric.com` への `fetch`（`cf.resolveOverride`）に変え、マージの依頼先（world-rulers. の秘密情報 `UPBEATER_MERGE_URL`。2026-12-15 の HeavyWorker の保管庫では宛先が `workers.dev`）を `https://upbeater.loverhetoric.com` に直す
   8. 試しの実行で確かめる（Runner の受け取りが Mac の Hub の記録に出ること）
3. 戻し方（Worker と D1 は消さずに残す）：Runner の `hub_url` を `workers.dev` に戻して起動し直す → GitHub App の Webhook の送り先を `https://upbeater-hub.twilight-star-9d9d.workers.dev/webhook/github` に戻す → ローカルの Hub を止める（`local-service.mjs uninstall`）→ `upbeater.loverhetoric.com` の Tunnel の CNAME を消す → 独自ドメインを付け直す `PUT /accounts/A/workers/domains`（本文 `{"hostname":"upbeater.loverhetoric.com","service":"upbeater-hub","environment":"production","zone_id":"<loverhetoric.com のゾーン ID>"}`）→ `npx wrangler triggers deploy`（`wrangler.jsonc` の定期処理と `workers.dev` を当て直す）→ 中継の PR を戻して `deploy-relay`。切り替えの後に Mac で変わった設定は Worker 側に無い（戻す時は移し直す）。GitHub は失敗した配達を約 3 日しか残さないため、3 日を超えて止まった間の Webhook は戻らない（MCP `after_merge`・`register_repo` で取り直す）
4. 安定して動いた後に、Worker・D1・R2・Durable Object を消す（取り返しがつかないため、`destructive` の承認を取る）

### Hub の更新（`deploy-hub` の代わり）

- main の `hub/` が変わったら、Runner が新しいバージョンを組み立て、検査（型・試験）を通してから入れ替える
- 直前のバージョンを残す（2 つ）。入れ替えた後、新しいバージョンが決めた時間の内に `/healthz` に答え、SQLite を開けなければ、自動で直前のバージョンに戻して起動し、知らせる
- 表の作り替え（migrations）は、入れ替えの前に SQLite の写しを取ってから当てる。失敗したら写しに戻す
- 2026-12-13 実装：`.upbeater/hub-local.yml`（main の `hub/` が変わった時と手動。型と Node.js の上の試験 → `npm run build:node` → Upbeater に登録した `GOOGLE_CLIENT_ID`・`GOOGLE_CLIENT_SECRET`・`HUB_KEY_LOVERHETORIC` をキーチェーンへ → `local-service.mjs install`）。並行稼働の間は `deploy-hub`（Worker）と両方が動いていた。2026-12-15 に `deploy-hub` の push の起動を外した（手動だけ。切り替えの前に Worker を公開し直さないため。戻す時に手動で使う）

### あらゆる局面（`docs/RESILIENCE.md`・`docs/RESILIENCE-JOBS.md` の Hub の項目への対応）

| 局面 | 対応 | 試験 |
| --- | --- | --- |
| Hub のプロセスが落ちる | `launchd` が起動し直す。`pending` とジョブの状態は SQLite にあるので続きから進む。心拍の途絶の扱いは今と同じ | 処理の途中でプロセスを止め、起動し直して同じ結果になる |
| Mac の停止・スリープ | ジョブも Hub も止まる。復帰時に、届かなかった Webhook を再配達してもらい、各リポジトリの最新だけを扱う（`supersede`） | 停止中の Webhook を再配達で受け、重複を捨てる |
| SQLite の破損 | 起動時に `PRAGMA quick_check`。壊れていたら、最新の写し（下の数値）に戻して起動し、知らせる | 壊したファイルで起動し、写しから戻る |
| ディスクの空き不足 | 起動時と 5 分ごとに空きを確かめ、下限を割ったら新しいジョブを受けずに知らせる（今のジョブは続ける） | 空きの下限を小さく偽って確かめる |
| Tunnel の停止 | `cloudflared` を `launchd` で起動し直す。届かなかった Webhook は GitHub の再配達で戻す | Tunnel を止めた間の Webhook を再配達で受ける |
| Hub の更新の失敗 | 直前のバージョンに自動で戻す（上） | 起動しないバージョンを入れ、戻ることを確かめる |
| Hub の停止中の端末 | 端末は今のバージョンで動き続ける（大原則 5）。復帰後に照合して追いつく | 今の試験のまま |
| 秘密情報 | キーチェーンから読み、ログで伏せる（今と同じ）。SQLite には暗号化した値だけ | 今の試験のまま |

### 新しく決める数値（P20。2026-12-13 に利用者が承認）

| 数値 | 案 | 理由 |
| --- | --- | --- |
| SQLite の写し | 1 日 1 回（`VACUUM INTO`）、7 世代 | 壊れた時に失うのを 1 日以内にし、1 週間前まで戻れる。今のデータの量では 1 世代数十 MB に収まる |
| 起動時の再配達 | 1 回の起動で最大 100 件、間隔 5 秒 | CLAUDE.md の「5 秒以上・上限つき」。1 日の main への push は最多のリポジトリで約 23 件（12/1〜7 の実測の 1 日平均）で、数日分でも 100 件に収まる |
| 更新後の確かめ | 30 秒以内に `/healthz` に答える | 今の Hub の起動は数秒。余裕をみて 30 秒、超えたら戻す |
| ディスクの空きの下限 | 10 GB | Xcode・Flutter の組み立て 1 回で数 GB を使うため |
| 履歴の保存 | 実行の記録 90 日、ログ 30 日 | 過去の失敗の調べに足り、Mac のディスクを圧迫しない |
| 安定とみなす期間（D1 などを消すまで） | 14 日 | 定期実行・TestFlight・公開が一通り何度か動く長さ |

### 進め方（フェーズごとに、動く状態を残す）

1. **土台**：D1・R2・Durable Object・Cron と同じ形の部品を作り、Node.js の上で Hub を動かす。今の試験を `@cloudflare/vitest-pool-workers` のほかに Node.js の上でも動かし、すべて通す。本番は変えない
   - 2026-12-08 実装：`hub/src/platform/node/`（`d1.ts`：node:sqlite の上の D1 と同じ形。node:sqlite が番号付きの値 `?1` を受け付けないため、番号なしの `?` に並べ直して渡す／`r2.ts`：ファイル。中身は流しながら書き、同時に SHA-256 を数える（500 MB でもメモリーに載せない）／`durable.ts`：永続領域とアラームを SQLite の表 `local_do_storage`・`local_do_alarms` に置く。失敗したアラームは Workers と同じく 2 秒から倍々で最大 6 回やり直す／`apns-http2.ts`／`server.ts`：入口。`/healthz`、起動時の `PRAGMA quick_check` と migrations、5 分の区切りの定期処理、SIGTERM で止める。応答は受け手の速さに合わせて流す）。組み立ては `npm run build:node`（`dist/node/bin/hub-node.mjs`）
   - 試験：`npm run test:node`（`vitest.node.config.ts`。今の試験のファイルをそのまま使い、`cloudflare:test`・`cloudflare:workers` だけを差し替える）。D1 の行数を数える 3 ファイル（read-rows・write-rows・cron-read-rows）は D1 の料金の確かめのため Node.js では動かさない。部品そのものの試験は `test/node/platform.test.ts`（batch の巻き戻し・SHA-256 の不一致・置き場所の外のキー・落ちた後のアラーム・壊れたデータベースで起動しない など）
2. **Mac での並行稼働と自己更新**：`launchd` の常駐、Tunnel（試しのホスト名）、キーチェーン、Hub の自己更新と戻し、写し。データの移し方の予行
   - 2026-12-13 実装：`hub/scripts/local-service.mjs`（`install`：組み立てた Hub を `~/Library/Application Support/Upbeater/hub-app/versions/<版>` に置き、`current`・`previous` の別名を一度に付け替え、launchd（`com.upbeater.hub`・KeepAlive）で起動。30 秒以内に `/healthz` が答えなければ直前の版に戻して起動し直す。版は 2 つまで残す／`tunnel`：cloudflared を launchd（`com.upbeater.tunnel`）で常駐。トークンは起動のたびにキーチェーン（サービス `upbeater-hub`・名前 `TUNNEL_TOKEN`）から読み、ファイルに書かない／`status`・`rollback`・`uninstall`）。`hub/src/platform/node/maintenance.ts`（写し 1 日 1 回・7 世代、起動時に壊れていれば壊れたファイルを脇に除けて点検に通る最新の写しに戻し知らせる、空き 10 GB を割ったら `/v1/runners/claim` に 204 を返して新しいジョブを渡さず知らせる、実行の記録 90 日・ログ 30 日を過ぎた終わった物を消す、起動時の再配達は `UPBEATER_HUB_REDELIVER=1` の時だけ＝切り替えの後だけ）。知らせは `event.upbeater.notice` の封筒（`hubout.ts` の `queueHubNotice`）。`hub/scripts/local-import.mjs`（移す表だけを表ごとに 1 回読み、1 つのトランザクションで入れ、参照の食い違いがあれば巻き戻す。入れる前の写しを取る。`--dry-run` は写しのデータベースに入れて数だけを出す。配布物は ready の最新だけを移し SHA-256 を照合）
   - 2026-12-13 の Mac での確かめ：launchd で常駐して `/healthz` が答える。起動しない版を入れると 30 秒で直前の版に戻った。データの移し方の予行（`--dry-run`）で 20 表を読み、本物の置き場所は変えなかった。並行稼働の間のローカルの Hub はデータを空のまま動かす（設定を移すと、定期処理が Worker と二重に動くため）
   - 2026-12-15 の Mac での確かめ：Tunnel `upbeater-hub` を作り、試しのホスト名 `upbeater-local.loverhetoric.com` で `/healthz` が Tunnel 越しに答える（`com.upbeater.tunnel` で常駐。トークンはキーチェーン）。キーチェーンには 14 の名前のうち 8 つ（`WEBHOOK_SECRET`・`SECRETS_KEY`・`ADMIN_TOKEN`・`MANIFEST_SIGNING_KEYS`・`GOOGLE_CLIENT_ID`・`GOOGLE_CLIENT_SECRET`・`HUB_KEY_LOVERHETORIC`・`TUNNEL_TOKEN`）がある
   - 切り替えの前の確かめ：`node hub/scripts/local-service.mjs check --public https://upbeater-local.loverhetoric.com`。キーチェーンの名前（値は読まない）・手元と Tunnel 越しの `/healthz`・2 つの常駐を並べる。切り替えに欠かせない名前（`WEBHOOK_SECRET`・`SECRETS_KEY`・`ADMIN_TOKEN`・`GITHUB_APP_PRIVATE_KEY`・`TUNNEL_TOKEN`）が欠ければ失敗で終わる。ほか（GitHub でのログインの `GITHUB_APP_CLIENT_SECRET`・GCP・APNs など）は、無い間その機能だけが止まるため注意として出す
   - 2026-12-15 の Worker の秘密情報の名前（`wrangler secret list`）：`GITHUB_APP_CLIENT_SECRET`・`GCP_SERVICE_ACCOUNT_KEY` は入っていない（`GITHUB_APP_CLIENT_ID`・`GCP_PROJECT` も空）。この 2 つは今は使っていない機能のため、移す物は無い
   - 残り：`GITHUB_APP_PRIVATE_KEY`（欠かせない）・`APNS_KEY_P8`・`APNS_KEY_ID`・`APNS_TEAM_ID` を HeavyWorker で受け渡してキーチェーンに入れる（Worker の秘密情報は読み出せないため、元の値か新しく作った値を入れる。GitHub App の秘密鍵・APNs のキーは複数を同時に有効にできるため、新しく作っても動いている Worker は止まらない）。`check` が通ったらフェーズ 3 へ進む
3. **切り替え**：承認を取り、上の「切り替えと戻し方」の手順で移す。WORLD ruler. の中継の送り先の変更（別の作業）と同時に行う
   - 2026-12-15 に切り替えた（利用者の承認の後）。19:02 に Worker を一時停止し（定期処理・`workers.dev`・独自ドメイン）、`wrangler tail` で 2 分半何も届かないことを確かめた。19:05 に表を移した（20 表・配布物 5 件。秘密情報 74 件はキーチェーンの `SECRETS_KEY` ですべて復号できると予行で確かめた）。19:06 に Tunnel へ付け替え、Hub を再配達つきで起動し直し、Runner の `hub_url` を直した。19:09 に GitHub App の Webhook の送り先を直し、一時停止の後に届かなかった 17 件を手で再配達してもらった（Hub の起動時の再配達は、常駐が環境変数を読み直さず、また配達の ID が 2^53 を超えて丸まるため動かなかった。どちらもこの後で直した）。中継は WORLD-rulers. の PR #399（`UPBEATER_RESOLVE`）で切り替える。APNs の鍵はまだ無いため、完了通知（iPhone へのプッシュ）は止まっている
4. **マージ後の Mac・iPhone の組み立てと入れ替え**：PR 84 の判定の部品（`hub/src/apptargets.ts`）と試験を、Mac の Hub の上に移す（下の節）
   - 2026-12-15 確かめ：判定の部品（`hub/src/apptargets.ts`）は `runs.ts` から呼ばれ、同じコードが Node.js の上でも動く。試験（`test/after-merge.test.ts`）は `npm run test:node` でも通る（Mac の SQLite の上で `runs_repo_sha` の索引を使う）。記録が D1 でなく Mac の SQLite に置かれるのは、フェーズ 3 の切り替えの後
5. **片付け**：安定した後に Worker・D1・R2・Durable Object を消す（`destructive` の承認）

### 完了条件

- Upbeater が D1・Durable Objects・KV・R2 を読み書きしない（Cloudflare の使用量で、切り替えの後の 1 日の D1 の読み書きが 0 行）
- GitHub の Webhook・claude.ai の MCP（新旧のアドレス）・Runner・アプリ・端末の API が、Mac のローカルの Hub で動く
- 上の「あらゆる局面」の試験と、今の試験（hub・runner・app）がすべて通る
- main へのマージで、公開・TestFlight・Mac への入れ替えが動き、Upbeater 自身の Mac 版が入れ替わる

## マージ後の Mac・iPhone の組み立てと入れ替え（2026-12-08・hub/src/apptargets.ts）

上の「Hub を Mac のローカルで動かす」のフェーズ 4 で実装する（判定の部品と試験は PR 84 で作ったものを移す。D1 には書かない）。

main へマージした後は、Mac と iPhone の**両方**を組み立てて入れる。その指示は Upbeater が出し、各リポジトリの定義の `on` の書き方（`manual` だけ等）には頼らない（利用者の決定。2026-12-08 に WORLD-rulers. の PR 211・212 で、iPhone の TestFlight は動いたが Mac の `install.yml` が `manual` だけのため動かず、Mac 側の修正が Mac に入らなかった）。全リポジトリに同じ決まりで効く。

- **いつ**：既定の枝への push（マージ。タグは除く）で、定義から実行を作った直後（`createRuns`）。新しく GitHub を読まない（その push で読んだ定義だけを使う）。PR・ほかの枝・タグ・手動・定期・ブランチの削除では何もしない。Upbeater 自身のコミット（設定しない限りイベントにしない物）も今まで通り対象外
- **アプリの種類の見分け方**（特定のアプリに依らない、一般的な道具・置き場所の名前だけで見る。2026-12-08 に全リポジトリの定義で確かめた）
  - **Mac に入れるジョブ**：macOS の端末への `distribute`、または Mac のアプリを組み立て（`xcodebuild`・`flutter`）、`/Applications/` の中を `ditto`・`cp`・`mv`・`rsync` で置き換えるジョブ。`/Applications` を読むだけ・開くだけのジョブ（probe・restart など）と、組み立てだけの検査（check.yml の macOS の組み立て）は入れるジョブではない
  - **iPhone に入れるジョブ**：TestFlight の定義（ファイル名・名前に testflight。完了の通知の分類と同じ）のジョブを優先し、TestFlight の定義が無い時だけ組み込みアクション `install-ios` のジョブ。両方を重ねて動かさない（install.yml の iphone のジョブと TestFlight を同じマージで二重に組み立てない）
  - **種類**：入れるジョブがある、または定義のどこか（検査を含む）でその種類を組み立てている（`platform=macOS`・`flutter build macos`・`-sdk macosx`／`platform=iOS`・`flutter build ios|ipa`・`-sdk iphoneos`）
- **起こし方**：入れるジョブを持つ定義ごとに、次の順で決める
  1. この push で、その定義の実行を作った → 何もしない（二重に動かさない）
  2. 定義が既定の枝への push を聞いている（`on.push` の `branches` が合う）が、`paths` で外れた → 何もしない（定義の `paths` に従う。利用者の承認 2026-12-08）
  3. 同じリポジトリ・同じコミット・同じ定義ファイルの実行がすでにある（Webhook の再送・定期照合での二度目）→ 何もしない。Mac の SQLite の `runs_repo_sha` の索引で 1 行だけ読む
  4. それ以外（`manual` だけ・定期だけ等）→ **入れるジョブ（と、その `needs`）だけ**の実行を、event `push` で作る。定義のほかのジョブは作らない。`operations` の `created` に `after_merge`（`mac`・`iphone`）を残す。文書だけの変更でも動かす（利用者の承認 2026-12-08）
- **時期**：マージ後すぐ。作業中のセッションは待たない（WORLD ruler. の Mac 版は入れ替えの約 1 分つながらない。失敗すれば各定義の手順で前の版に戻る）。Upbeater が起こした実行の古い物は、`supersede` を `queued` で扱う（まだ始まっていない古い入れ替えを取り消し、最新だけを入れる。実行中の入れ替えは中断しない）（利用者の承認 2026-12-08）
- **Runner の入れ替え**（2026-12-24。`.upbeater/runner-local.yml`・`.upbeater/scripts/install-runner.sh`）：`runner/**` が main に入ったら、この Mac で組み立て（試験は PR の確認で済ませる）、常駐の実行ファイルを入れ替える（直前の物は `.previous` に残す）。Runner は実行ファイルが入れ替わると、実行中のジョブが無くなった時に終わり、launchd が新しい物で起こし直す（ジョブの受け取りは止めないので、ほかの入れ替えは待たない）。起動できない時に備え、入れ替える側は未確認の印（`.unconfirmed`）を置き、新しい Runner は起動の最初（設定を読むより前）に回数を数える。ジョブを受け取りに行けたら印を消し、できないまま 3 回起動したら直前の物に戻る（受け取りに行けないまま 10 分たったら終わり、回数に数える）。`.previous` には起動を確かめた物だけを残す。常駐で動いていない（手で起動した）Runner は入れ替わりを扱わない。実行ファイルの入れ替わりを見ない古い Runner からの最初の 1 回は、手で起こし直す
- **ほかのリポジトリで起こす入れ替え**（2026-12-22 利用者の指示「Mac版はビルド後即時だ」。`hub/src/follow.ts`）：常駐の部品（`HeavyWorker.`・`Sweeper.`）の入れ替えの定義は `WORLD-rulers.` の `.upbeater/commons-component-update.yml` にある。この 2 つのリポジトリの既定の枝への push を受けたら、同じ利用者の `WORLD-rulers.` でその定義を手動の実行として起こす（固定の一覧。`actor: hub:push`、inputs は渡さない：定義は `update` として動き、手の実行の扱い（戻した後の止め・初めての登録を越える）にはならない）。WORLD ruler. の `code_merge` からの依頼（HUB.）と重なっても、後の実行は「入れ替え不要」で終わる。起こせなかった時は定義の定期実行（控え）が拾う。この定義のジョブは、Mac の入れ替え専用の枠で受け取れる
- **失敗の知らせ**（WORLD ruler. のハブへ日本語で）
  - 起こした実行が失敗した時：今までの失敗の知らせ（`event.upbeater.run.failed`。下の「失敗の知らせ」）にそのまま乗る
  - 種類はあるのに入れる定義が無い時：マージ 1 回につき 1 回、`event.upbeater.notice`（`level: error`）の封筒を `hub_outbox` に入れて知らせる（封筒の ID は種類・コミット・リポジトリから作り、同じマージで二度送らない）。`operations` にも `kind=after_merge`・`stage=missing`・`needs_human` で残す。署名キーが無い間は `operations` だけ
- **やり直し**：MCP `after_merge`（repo）。既定の枝の最新のコミットで、上と同じ決まりで起こし直す（push を聞く定義・同じコミットで実行済みの定義は起こさない）。GitHub は先頭と定義ファイルだけを読む。Hub 自身の更新と同じ push のマージは、更新前の Hub が受けるため、更新の後にこれで起こす。取りこぼしの回復にも使う
- **Upbeater 自身の Mac 版**：`.upbeater/install-mac.yml`（on は manual だけ）。`app/scripts/build-macos-push.sh` で署名つきで組み立て（ビルド番号は実行番号）、`codesign --verify`・バンドル ID・SHA-256 をログに残し、直旧バージョンを `~/Library/Application Support/Upbeater/previous.app` に控えて `/Applications/Upbeater.app` と入れ替える。20 秒以内に起動し 5 秒動き続けなければ直旧バージョンに戻す。起動は `env -u UPBEATER_JOB_MARK` で行う。iPhone は今までの `testflight.yml`（manual だけ）が、上の決まりでマージのたびに動く
- **記録の置き場所**：起こした実行の記録は Mac の SQLite に置く。D1 は使わない

## マージ後の Mac・iPhone の組み立てと入れ替え（2026-12-08・hub/src/apptargets.ts）

main へマージした後は、Mac と iPhone の**両方**を組み立てて入れる。その指示は Upbeater が出し、各リポジトリの定義の `on` の書き方（`manual` だけ等）には頼らない（利用者の決定。2026-12-08 に WORLD-rulers. の PR 211・212 で、iPhone の TestFlight は動いたが Mac の `install.yml` が `manual` だけのため動かず、Mac 側の修正が Mac に入らなかった）。全リポジトリに同じ決まりで効く。

- **いつ**：既定の枝への push（マージ。タグは除く）で、定義から実行を作った直後（`createRuns`）。新しく GitHub を読まない（その push で読んだ定義だけを使う）。PR・ほかの枝・タグ・手動・定期・ブランチの削除では何もしない。Upbeater 自身のコミット（設定しない限りイベントにしない物）も今まで通り対象外
- **アプリの種類の見分け方**（特定のアプリに依らない、一般的な道具・置き場所の名前だけで見る。2026-12-08 に全リポジトリの定義で確かめた）
  - **Mac に入れるジョブ**：macOS の端末への `distribute`、または Mac のアプリを組み立て（`xcodebuild`・`flutter`）、`/Applications/` の中を `ditto`・`cp`・`mv`・`rsync` で置き換えるジョブ。`/Applications` を読むだけ・開くだけのジョブ（probe・restart など）と、組み立てだけの検査（check.yml の macOS の組み立て）は入れるジョブではない
  - **iPhone に入れるジョブ**：TestFlight の定義（ファイル名・名前に testflight。完了の通知の分類と同じ）のジョブを優先し、TestFlight の定義が無い時だけ組み込みアクション `install-ios` のジョブ。両方を重ねて動かさない（install.yml の iphone のジョブと TestFlight を同じマージで二重に組み立てない）
  - **種類**：入れるジョブがある、または定義のどこか（検査を含む）でその種類を組み立てている（`platform=macOS`・`flutter build macos`・`-sdk macosx`／`platform=iOS`・`flutter build ios|ipa`・`-sdk iphoneos`）
- **起こし方**：入れるジョブを持つ定義ごとに、次の順で決める
  1. この push で、その定義の実行を作った → 何もしない（二重に動かさない）
  2. 定義が既定の枝への push を聞いている（`on.push` の `branches` が合う）が、`paths` で外れた → 何もしない（定義の `paths` に従う。利用者の承認 2026-12-08）
  3. 同じリポジトリ・同じコミット・同じ定義ファイルの実行がすでにある（Webhook の再送・定期照合での二度目）→ 何もしない。`runs_repo_sha` の索引で 1 行だけ読む
  4. それ以外（`manual` だけ・定期だけ等）→ **入れるジョブ（と、その `needs`）だけ**の実行を、event `push` で作る。定義のほかのジョブは作らない。`operations` の `created` に `after_merge`（`mac`・`iphone`）を残す。文書だけの変更でも動かす（利用者の承認 2026-12-08）
- **時期**：マージ後すぐ。作業中のセッションは待たない（WORLD ruler. の Mac 版は入れ替えの約 1 分つながらない。失敗すれば各定義の手順で前の版に戻る）。Upbeater が起こした実行の古い物は、`supersede` を `queued` で扱う（まだ始まっていない古い入れ替えを取り消し、最新だけを入れる。実行中の入れ替えは中断しない）（利用者の承認 2026-12-08）
- **失敗の知らせ**（WORLD ruler. のハブへ日本語で）
  - 起こした実行が失敗した時：今までの失敗の知らせ（`event.upbeater.run.failed`。下の「失敗の知らせ」）にそのまま乗る
  - 種類はあるのに入れる定義が無い時：マージ 1 回につき 1 回、`event.upbeater.notice`（`level: error`）の封筒を `hub_outbox` に入れて知らせる（封筒の ID は種類・コミット・リポジトリから作り、同じマージで二度送らない）。`operations` にも `kind=after_merge`・`stage=missing`・`needs_human` で残す。署名鍵が無い間は `operations` だけ
- **やり直し**：MCP `after_merge`（repo）。既定の枝の最新のコミットで、上と同じ決まりで起こし直す（push を聞く定義・同じコミットで実行済みの定義は起こさない）。GitHub は先頭と定義ファイルだけを読む。Upbeater 自身のハブの公開（deploy-hub）と同じ push のマージは、公開前の古いハブが受けるため、公開の後にこれで起こす。取りこぼしの回復にも使う
- **Upbeater 自身の Mac 版**：`.upbeater/install-mac.yml`（on は manual だけ）。`app/scripts/build-macos-push.sh` で署名つきで組み立て（ビルド番号は実行番号）、`codesign --verify`・バンドル ID・SHA-256 をログに残し、直旧バージョンを `~/Library/Application Support/Upbeater/previous.app` に控えて `/Applications/Upbeater.app` と入れ替える。20 秒以内に起動し 5 秒動き続けなければ直旧バージョンに戻す。起動は `env -u UPBEATER_JOB_MARK` で行う。iPhone は今までの `testflight.yml`（manual だけ）が、上の決まりでマージのたびに動く
- **D1 の増え方**（2026-12-08 の見込み）：起こす実行 1 件あたり書き込み約 70 行（run・job・operations・結果表示・30 秒ごとの心拍）。過去 7 日のマージの数からの見込みは 1 日約 40 件・約 2,800 行（無料枠 10 万行の約 3%）。読み取りは定義 1 つにつき索引で 1 行

## 構成

| コンポーネント | 技術 | 役割 |
| --- | --- | --- |
| `hub/` | Cloudflare Workers（TypeScript）＋ D1 ＋ R2 ＋ Durable Objects ＋ Cron。**Mac のローカル（Node.js ＋ SQLite ＋ Cloudflare Tunnel）へ移す**（上の「Hub を Mac のローカルで動かす」） | イベントの受信、定義の解釈、待ち行列、ログ、GitHub への結果表示、秘密情報、MCP、配布 |
| `runner/` | Go（macOS・Linux 用の単一実行ファイル） | ジョブの取得・実行・ログ送信 |
| `cloud-runner/` | runner のコンテナバージョン（Cloud Run Jobs） | Mac 停止時の Linux ジョブ |
| `app/` | Flutter（macOS・Linux・Android・iOS） | 管理画面、端末への配布の受け手 |

Upbeater 自身の公開も Upbeater で行い、Actions は使わない。PR ごとの検査は、2026-12-05 から AI の作業場所（手元）で行う（下の「検査は手元で行う」）。

## データ（D1）

切り替えの後は、同じ表を Mac の SQLite に置く（上の「Hub を Mac のローカルで動かす」）。下の D1 の書き込み・読み取りを減らす工夫は、切り替えまでの間のもの。


- `repos`・`workflows`（定義の写し）・`runs`・`jobs`・`steps`（ログ本体は R2）・`runners`・`secrets`（暗号化）・`artifacts`
- 配布用：`releases`・`devices`・`installs`
- 共通：`operations`（すべての操作のフェーズ・結果・理由）・`webhook_deliveries`
- 補助（開発順序1で追加）：`schedules`（定期実行の最後の予定時刻。抜けた回を一度だけ補う）・`log_chunks`（ログの断片の索引。本体は R2。2026-12-04 から書かない。下記）・`runner_registration_codes`（一回限りの登録コード）・`check_updates`／`check_runs`（GitHub への結果表示の待ち行列と対応表）

### D1 の書き込み行を減らす（2026-12-04・migration 0018）

D1 の書き込みはアカウント全体で 1 日 10 万行が上限（無料枠）。行数は「書いた表の行＋変わった索引の行＋AUTOINCREMENT の `sqlite_sequence`」で数える。CI の実行回数に比例して増える書き込みを、次のように減らす。

- **ログの台帳を D1 に書かない**：ログの断片は R2 の `logs/<owner>/<ジョブ>/<回>/<通番 8 桁>` に置く（キーが決まっているので、同じ通番の再送は上書きで冪等）。受け取りの確かめ（`contiguous_through`・`missing`）は R2 の一覧（`list`、前置きは `/` で終える）で行う。Runner が自分の確かめ済みの通番（`acked`）を送り、今回の断片がその続きで途切れていなければ、一覧を取らずに答える（R2 の一覧は Class A の操作のため、送るたびには取らない）。終了の報告では必ず一覧で確かめる。読み出しは「R2 の一覧が正、空なら従来の `log_chunks`」の順
- **手順の状態はジョブの行にまとめて持つ**：`jobs.steps_json`（索引なし）。新しい Runner は受け取りの応答の `steps_report: "batch"` を見て、手順ごとの報告（`/steps`）をやめ、実行中の手順を心拍に、全手順を終了の報告に載せる。どちらも既にある `UPDATE jobs` に列を足すだけで、書き込み行は増えない。古い Runner の `/steps` も受け付け、`steps_json` へ 1 行の更新で書く（`steps` 表には書かない）。読み出しは `steps_json` が正、無ければ従来の `steps` 表。受け取り・再実行で `steps_json` を空に戻す
- **心拍の記録を間引く**（2026-12-16）：Runner の心拍は 30 秒ごとのまま、Hub は `jobs.heartbeat_at` を、手順の状態が変わった時か前回の記録から 45 秒（`HEARTBEAT_WRITE_INTERVAL_MS`）たった時だけ書く。これで実行中のジョブの書き込みは 30 秒に 1 行から 1 分に 1 行になる。中断の指示は書かない心拍でも返す。記録が最大で約 1 分古くなるため、途絶とみなすしきい値（`HEARTBEAT_TIMEOUT_MS`）を 2 分から 2 分半に延ばし、心拍を 2 回続けて取りこぼしても落ちたとみなさない
- **jobs の索引を部分索引にする**：状態を含む全件の索引（`jobs_queue`・`jobs_status`・`jobs_runner`・`jobs_run_status`）は状態が変わるたびに書き直されていた。`jobs_queued (owner_id, created_at) WHERE status = 'queued'`・`jobs_claimed (runner_id) WHERE status = 'claimed'` に置き換え、`jobs_group` は `concurrency_group IS NOT NULL` の部分索引にする。`run_id` は変わらない `jobs_run` で引く（全件の `jobs_status` が無くなるため、0013 で避けた「状態だけの索引が選ばれる」ことは起きない）。すべての問い合わせが索引を使うことを EXPLAIN QUERY PLAN の試験で確かめる
- **GitHub への結果表示の待ち行列**：表示はジョブごとに「待ち行列に入った」「終わった」の約 2 回で、重複は無い（実行中は送っていない）。`check_updates` の AUTOINCREMENT（1 回ごとに `sqlite_sequence` を 1 行書く）を外す。番号の再使用で新しい表示を消さないよう、送った後の削除・再試行の更新は「番号と中身が同じ行」に限る
- `operations` は表の行＋`operations_owner_id`＋`sqlite_sequence` の 3 行で、外せる索引は無い（AUTOINCREMENT を外すには全件の書き直しが要り、1 日の上限を超えるおそれがあるため今は行わない）

## Hub の処理（開発順序1で実装）

- 定義ファイルのモジュール（`hub/src/workflow/`）は Workers に依存しない。解析・検証（ファイル名・行・列つきの誤り）・if の式・matrix の展開・cron・イベントとの照合を持ち、Actions 書式の変換にも使う
- イベントの処理と状態の遷移は、リポジトリごとの Durable Object（`RepoCoordinator`）で直列に行う。GitHub の障害時はイベントを DO の待ち行列に残して再試行する
- ジョブの状態：`waiting`（needs 待ち）→ `blocked`（concurrency の順番待ち）→ `queued` → `claimed` → `succeeded`・`failed`・`cancelled`・`skipped`
- concurrency：同じ group で同時に動くのは常に 1 つ。`cancel-in-progress`（既定 true）なら古いものを取り消し、実行中のものには心拍の応答で中断を指示する
- 受け取りの待ちの上限：`queued` のまま Runner が 24 時間（`QUEUE_LIMIT_MS`。GitHub Actions のセルフホスト Runner の待ちの上限と同じ）受け取らず、同じ group の後ろで順番待ち（`blocked`）のジョブがあるものは、理由を付けて `cancelled` にし、後続と concurrency の次のジョブを進める。後ろで待つジョブが無いもの（group の無いジョブを含む）は取り消さずに残す（Mac が長く止まっていても、戻った後に実行する）（受け取られないジョブが group を塞ぎ続けない。2026-12-20、退役した Worker の D1 で受け取る Runner のいない `install-mac` のジョブが 3 日 group を塞いだため）。待ちの起点は `queued` になった時刻（`updated_at`。順番待ち `blocked` の間は数えない。心拍の途絶で待ち行列に戻った時は数え直す）。取り消しと後続の処理は Coordinator の直列の処理で一度に行い、届かなければ次の回でやり直す。あわせて定期処理で、先頭の無くなった組（`blocked` だけが残り、`queued`・`claimed` が無い）を見つけて次のジョブを進める
- Runner はジョブを受け取る時にジョブトークンを受け取り、以後の報告に付ける。心拍の途絶で再実行に移ったジョブの古い実行の報告は受け付けない（二重実行の防止）
- 秘密情報は AES-GCM で暗号化し、ジョブの `secrets` に書かれた分だけ渡す。ログは受け取った時と、つないだ時の両方で伏せる
- 自分のコミット：送り主が `UPBEATER_BOT_LOGIN` のものは、リポジトリの設定（`trigger_on_own_commits`）が無い限りイベントとして扱わない

## Runner の処理（開発順序2で実装）

- 単一の実行ファイル（`runner/`、Go、外部ライブラリなし）。`register`（一回限りのコード → トークンを権限 600 の設定ファイルへ）・`run`（常駐）・`service install`（macOS は launchd、Linux は systemd のユーザー単位）
- 作業場所：ジョブごとに `<状態>/work/<ジョブ>-<回>-<乱数>/{work,tmp,home}` を作り、終わったら消す（`<状態>` のパスに空白があれば、空白の無いキャッシュの場所 `~/Library/Caches/upbeater-runner/work-<識別>` などに置く。file:// の %20 や引用符の無いスクリプトが壊れるため）。Linux の既定はコンテナ（docker・podman。作業場所を同じパスで入れ、利用者の uid で実行）、macOS の既定は専用の一時ディレクトリ。起動時に前の実行の残骸（作業場所・ラベル付きのコンテナ）を片付ける
- 取得：`repo.auth_header` は git の子プロセスの環境変数（`GIT_CONFIG_*`）にだけ渡し、`.git/config` にも手順の環境にも残さない。手順に `checkout` が無ければ最初に取得する
- 手順：`run` は `bash -eo pipefail`（無ければ `sh -e`）。`if` は Hub と同じ式（`runner/internal/expr`）。`${{ secrets.X }}`・`${{ env.X }}` はスクリプトの中では環境変数の参照に置き換え、値をファイルに書かない。`continue-on-error`・手順の `timeout`・`working-directory` に対応
- 組み込みアクション：`checkout`・`setup-*`（ツールが入っていてバージョンが合うかを確かめる。ツールは Runner の端末・コンテナのイメージに入れておく。普段使いと違うバージョンが要る時は `~/.upbeater/tools/<名前>/` に置くと、`install.sh` がその bin を Runner の PATH の先頭に足す）・`cache`・`upload-artifact`・`download-artifact`。`distribute` はファイルを Hub に送る（署名・通知は開発順序6）
- 子プロセス：手順ごとにプロセスグループを作り、ジョブの終わり・時間超過・中断でグループごと止める（TERM → 5 秒 → KILL）。setsid で抜けたものは環境変数の印（`UPBEATER_JOB_MARK`）で探して止める。macOS は新しい版で他のプロセスの環境変数が読めない（`ps -E`・`KERN_PROCARGS2` とも出ない。2026-12-15 に確かめた）ため、手順の間 0.5 秒ごとと止める直前に、実行中の手順のグループの子孫（親子の関係）を控え、起動の時刻が控えた時と同じ物だけを止める（番号の使い回しで別のプロセスを止めない）。控える前に親が終わって launchd に引き取られた物（0.5 秒より短い間に抜けて親が終わる物）は取りこぼす
- ログ：Runner でも伏せてから（Hub と同じ変形。書き込みの境目で分かれた値も）通番つきの断片にし、ディスクに保持して送る。Hub が連続して受け取った通番までを消す。届かなかったログと終了の報告（手順の状態を含む）は次の起動で送る
- 手順の状態：Hub が `steps_report: "batch"` を返した時は、手順ごとに送らず、心拍と終了の報告に載せる（返さない古い Hub には従来どおり手順ごとに送る）
- 心拍：`heartbeat_interval_ms` ごと。`continue: false` なら止める。`stale_job` なら止めて報告しない。Runner の停止（SIGTERM）では報告せず、Hub が心拍の途絶として扱う（`rerun` の指定に従う）
- 成果物・キャッシュの Hub API：`PUT/GET /v1/runners/jobs/:id/artifacts/:name`（同じ実行の中）・`/cache/:key`（同じリポジトリの中、一度保存したら変えない、フォークからは保存できない）。送る時は SHA-256 を付け、R2 が照合してから保存する。取り出した Runner も照合してから展開する。展開では置き場所の外へ書くもの（`..`・絶対パス・外を指すリンク）を拒否する

## 移行ツール（開発順序3で実装）

- 変換のモジュールは `hub/src/workflow/convert.ts`（Workers に依存しない。開発順序4の MCP `migrate_workflows` でも使う）。利用者の PC では `node hub/scripts/migrate.mjs <リポジトリのフォルダ>` で `.github/workflows/*.yml` を読み、`.upbeater/*.yml` を書き、報告を出す。`--check` は書かずに報告だけ。`--label 元=先` は runs-on のラベルを置き換える（例：Linux の Runner がまだ無い時に `linux=macos`）
- 報告は「変換できません」（そのままでは同じ動きにならない。定義では、その手順を失敗させる `run` に置き換えて、黙って抜け落ちないようにする）と「注意」（動きは変わらないか、差が小さい）の 2 フェーズ。どちらも元のファイルの行番号つき。書いた定義は `parseWorkflow` で検証する
- 対応：`on`（`workflow_dispatch` → `manual`。`branches-ignore`・`paths-ignore` は `!` の型に直す）、ワークフロー全体の `concurrency`・`defaults.run.working-directory` は各ジョブへ移す（concurrency の group はジョブ名を足し、同じ実行のジョブ同士で取り消し合わないようにする）、`runs-on`（`ubuntu-*` → `linux`、`macos-*` → `macos`）、`timeout-minutes`、`strategy.matrix`、`secrets.X` の参照からジョブの `secrets` を集める、式の `github.*`（`event_name` → `event`、`ref`・`sha`・`repository` → `repo`・`actor`・`event.inputs.x` → `inputs.x`）、`github.token` → `secrets.GITHUB_TOKEN`（利用者が登録していなければ、Hub がジョブの受け取り時に GitHub App のインストールトークン（そのリポジトリだけ・約 1 時間）を渡し、ログでは伏せる。フォークからの PR には渡さない）
- モジュール：`actions/checkout`・`setup-node`・`setup-java`・`setup-go`・`setup-python`・`subosito/flutter-action`（→ `setup-flutter`）・`cache`・`upload-artifact`・`download-artifact`（name を省いたものは、依存先が保存した成果物ごとに分けて取り出す）。そのほかのモジュールは「変換できません」
- Actions のスクリプトとの互換（Runner）：環境変数 `CI`・`GITHUB_SHA`・`GITHUB_REF`・`GITHUB_REF_NAME`・`GITHUB_EVENT_NAME`（Actions の名前。manual は `workflow_dispatch`）・`GITHUB_REPOSITORY`・`GITHUB_ACTOR`・`GITHUB_RUN_NUMBER`、手順ごとのファイル `GITHUB_OUTPUT`（→ 後の手順の式で `steps.<id>.outputs.<名前>`）・`GITHUB_ENV`（後の手順の環境変数）・`GITHUB_PATH`・`GITHUB_STEP_SUMMARY`（ログに写す）。手順の `id` と `steps.<id>.outcome` を使える。ジョブの env の `${{ secrets.X }}` などは Runner が値にする。成果物は Actions と同じく、指定したものに共通する一番近いフォルダを起点にまとめる（`path: app/build/x.apk` なら、取り出すと `<取り出し先>/x.apk`）
- concurrency の group には `${{ matrix.x }}` のほか、`${{ ref }}`・`${{ branch }}`・`${{ event }}` を書ける（Hub が実行の値に置き換える）

## 失敗の知らせ（LOVE connect HUB。hub/src/hubout.ts）

- 通知サービスを持たない（上記）ため、実行が失敗しても利用者の iPhone には届かない。失敗の知らせを、LOVE connect HUB の event レーンの封筒 `event.upbeater.run.failed` で WORLD ruler. へ送り、WORLD ruler. が iPhone の通知（種類「エラー」）にする（WORLD ruler. 設計書 9.3、LOVE connect HUB 規格書 第19章）
- 失敗した実行（`conclusion` が `failure`・`definition_error`）を Cron（5 分ごと）で拾い、封筒を作って署名し、`hub_outbox` に保存する。送り損ねたら同じ封筒のまま間隔を広げて送り直す（上限あり）。届いた（200・DUPLICATE）・通らない（4xx）・諦めた、を記録に残す
- 本文は `{repo, workflow, run, reason, at}` だけ。ログの本文は入れない。署名は会社ごとの署名鍵（Worker の秘密情報 `HUB_KEY_LOVERHETORIC`。HMAC-SHA256）。送り先は `HUB_WORLDRULERS_URL`。**署名鍵か送り先が空の間は何もしない**
- 監視ジョブ（例：ChottoMatte の `collector-watch`）の停止は、その監視ジョブの実行が失敗する形で、同じ封筒に乗る
- 最初の 1 回は読み進める位置を決めるだけで、過去の失敗は送らない。Cron の式・`RECONCILE_GITHUB` は変えない

## 自動処理の数の知らせ（LOVE connect HUB。hub/src/tally.ts）

- 失敗の知らせだけでは、動かなかった処理が分からない（動かなければ実行も失敗も残らない）。予定の一覧と、予定で始まった実行の数を、1 時間に 1 通 `event.upbeater.schedule.tally` で WORLD ruler. へ送る（LOVE connect HUB 規格書 第19章、WORLD ruler. の正本 `world-rulers/SPEC-886`）
- 一時停止中のリポジトリの予定は入れない。動かさないのが正しいのに、受ける側で「回数が足りない」になるため。止めるまでに動いた実行の数は残す
- 予定の回数を数えて照らすのは WORLD ruler. の中継で行う。この Hub は Mac の上で動くので、Mac が止まった時に自分では気付けないため
- 数は今日を含む 3 日分（日本時間）の数え直しで、差分ではない。1 通届かなくても次の 1 通で直る。封筒の番号は時刻（1 時間ごと）から作り、同じ 1 時間に 2 通作らない
- 保存と送り直しは、失敗の知らせと同じ `hub_outbox`。**署名鍵か送り先が空の間は何もしない**

## 移行計画

1. 最大の消費源である LIFElive の `build.yml`・`deploy.yml` を最初に置き換え、実地で検証する
2. 全リポジトリの `.github/workflows` を変換し、Actions 側を停止する
3. 端末への配布を有効にする

## 開発の順序

1. hub：Webhook、定義の読み込みと検証、ジョブの待ち行列、ログ、GitHub への結果表示
2. runner（macOS・Linux）
3. 移行ツール ＋ LIFElive の移行で実地検証
4. MCP と GitHub 操作
5. クラウド Runner
6. 端末への配布（app）
7. 管理画面

## 未決事項

- GitHub App の作成（Webhook・Checks・コミットの状態・PR 操作の権限）
- iOS への配布：有料の Apple Developer 登録の有無

## 完了通知（APNs）

マージ・公開（デプロイ）・TestFlight への提出が終わったら、Hub から Apple のプッシュ通知（APNs）で Upbeater アプリ（iPhone・Mac）へ直接知らせる。アプリを閉じていても届く。WORLD ruler. など他のサービスは経由しない（新しい外部サービスは足さない）。

- **検知（Hub）**：
  - マージ：GitHub の Webhook（`pull_request` の `closed` かつ `merged`）。Upbeater・自動マージ・GitHub の画面のどのマージも 1 か所で拾う。登録していないリポジトリも対象
  - 公開・TestFlight：Upbeater の実行が成功して終わった時（`pull_request` の検査は対象外）。ワークフローの名前・ファイル名の語で見分ける（`testflight` → TestFlight、`deploy`・`release`・`publish`・公開・配信 → 公開。特定のアプリ・公開先の名前は本体に書かない）
- **重複防止**：出来事ごとの id（`種類-リポジトリ-PR 番号または実行の ID`）を `notify_events` に `INSERT OR IGNORE` する。同じ出来事は 1 回だけ。端末側も `apns-collapse-id` に同じ id を使い、再送で二重に鳴らさない
- **送信**：`apns.ts`。APNs のトークン認証（認証キー `.p8` で ES256 の JWT を作る。Web Crypto だけで外部ライブラリなし）。HTTP/2 で `api.push.apple.com`（TestFlight・App Store）か `api.sandbox.push.apple.com`（開発署名）へ送る。送り損ねた分は Cron（5 分ごと）で送り直す（5 分から倍々で最長 1 時間、6 回まで）。Apple が無効と返した端末（アプリの削除など）は止める
- **秘密情報（Worker の Secret）**：`APNS_KEY_P8`（認証キーの中身）・`APNS_KEY_ID`・`APNS_TEAM_ID`。値はリポジトリ・ログ・チャットに出さない（HeavyWorker で受け渡す）。無い間は何も送らず、アプリは従来どおり自前の確認（ポーリング）で通知する
- **端末の登録**：アプリが通知の許可を求め、ネイティブ（`AppDelegate`）で APNs に登録してデバイストークンを受け取り、MCP の道具 `register_push_device`（`unregister_push_device`）で Hub の `push_devices` に保存する。macOS は署名の `aps-environment` を読み、development なら sandbox として登録する。iOS は署名に aps-environment を持つ（開発署名は development、TestFlight・App Store への書き出しで Xcode が production にする）
- **設定**：リポジトリごと・種類ごと（マージ／公開／TestFlight）のオン・オフを `notify_settings` に持つ。設定の無いリポジトリは**すべてオン**（既定）。書き込みは設定を変えた時だけ。MCP の道具は `get_notify_settings`・`set_notify_settings`。アプリの設定画面（スマホ・タブレット・PC。広い画面は 2 列）から切り替える
- **TestFlight は「配信可能」で鳴らす**：`.upbeater/testflight.yml` の最後の手順が、App Store Connect API でそのビルド番号の `processingState` が `VALID`（Apple の処理完了）になるまで待つ（60 秒おき・最大 40 回。`FAILED`・`INVALID`・時間切れは実行の失敗にして通知しない）。実行の成功がそのまま TestFlight の完了通知になる
- **既存のポーリング通知との二重防止**：この端末が登録済みで、Hub が送れる状態（認証キーがそろっている）で、そのリポジトリのその種類がオンの間は、公開・TestFlight の成功をアプリ自前の確認では通知しない。未登録・送れない・オフの時は、従来どおりアプリ自前の確認で通知する（予備）


## 管理アプリの一覧のアイコン（hub/src/icons.ts）

- 案件カード・アプリの絞り込み・送るアプリの選択・経過・履歴・配布・要対応の repo の表示（AppBadge）に、各アプリ自身のアイコンを必ず出す。取れるまで・無い時だけ頭文字のバッジ
- Hub の `GET /v1/console/icon?repo=owner/name`（管理の接続用トークンで認証。利用者の登録済みリポジトリだけ）が画像を返す。無ければ 204
- 探す順：①台帳（vars の `APP_ICON_REGISTRY` に「owner/repo:path」で指定した JSON の `apps[].repo`・`apps[].icon`）②リポジトリの `.upbeater/icon.png` ③リポジトリの中の `AppIcon.appiconset` の 1024px（iOS を先）・Android の `ic_launcher`（最大の密度）。台帳の照合は大文字小文字と末尾のピリオドの違いを同じとみなす
- 本体は特定のアプリに依存しない。台帳の場所は設定で決め、空なら②③だけで探す
- GitHub は GitHub App のトークンで、頼まれた時にだけ読む（定期の問い合わせはしない）。Cache API にアイコン 7 日・見つからない 1 時間・台帳 6 時間置く
- アプリは取れた画像を端末に 7 日置き、無かった・失敗した時は 1 時間は頼み直さない。新しい秘密情報は要らない

## 案件（最初の画面のカード）（2026-12-04・migration 0019）

管理アプリの最初の画面は、実行の一覧ではなく**案件ごとのカード**で出す（画面全体は「手動・最優先の送信、失敗の理由、案件カードの画面」の E）。1 案件＝1 本の枝（1 件の PR）。カード 1 枚に 5 段を横に並べる：**プッシュ → PR → マージ → 公開 → TestFlight**（「公開」は完了通知の言い方に合わせる。デプロイとは書かない）。

- **段の状態**：済（done・緑の塗り）／実行中（running・青の半円＋経過時間）／失敗（failed・赤。押すと理由）／待ち（waiting・白抜き）／対象外（na・灰の斜線）
- **束ね方（Hub）**：表 `cases`（owner・repo・枝・PR 番号・題名・head の SHA・状態 open/merged/closed・マージの SHA・時刻）。書き込みは GitHub の Webhook の `pull_request`（開いた・更新・下書きの切り替え・閉じた）と、既定の枝以外への `push` の時だけ（登録したリポジトリのみ）。定期処理では書かない。PR が先に分かれば PR 番号で、無ければ枝名で同じ案件に寄せる。導入時は `auto_merges` の予約から作る（枝名が分からないものは `#番号`）
- **各段の決め方**（MCP `list_cases` が組み立てる。アプリは並べるだけ）：
  - プッシュ：案件があれば済
  - PR：PR 番号が無ければ待ち。あれば head の SHA の実行（公開・TestFlight の分類を除く）を見て、実行中・失敗・済
  - マージ：merged なら済。開いていれば自動マージの予約（waiting・merging は実行中、stopped は失敗）と、その PR の未解決の要対応（失敗）を見る。どれも無ければ待ち。閉じた（マージなし）は対象外
  - 公開・TestFlight：ワークフローを完了通知と同じ語（`classifyWorkflow`）で分類する。その分類のワークフローがリポジトリに無ければ対象外。マージ後に既定の枝で動いた、その分類の最初の実行（マージの SHA が一致する物を先に、無ければマージより後の物）で実行中・失敗・済。同じ定義の実行が複数ある時は、待ち・実行中の物、無ければ最後の物を見る。まだ無い時は待ち。ただし、push で動く定義は 15 分、手動だけの定義は 24 時間たっても動かなければ対象外（この変更では動かさなかった）
  - **失敗の後**：公開・TestFlight は main の最新を送るので、失敗した後に同じ定義の送信が成功していれば、この変更も出ている。その段は「済」にし、理由に「18:25 に失敗し、18:37 の公開で解消しました」と書く。後の送信が待ち・実行中なら、その状態を出す（「やり直す」を押したカードが失敗のまま残らない）。やり直しも失敗したら、その新しい失敗を出す
  - **待ちと実行中の区別**：まだ始まっていない実行は、`state` は running のまま `queued: true` を付ける（更新前のアプリも読めるように）。最優先の物は `top: true`。`related_run_ids` は、その段に当たるほかの実行
- **並び**：実行中 → 未解消の失敗 → 待ち → 終わった物の順、同じ中では新しい順。全段が済・対象外になった案件と、マージせずに閉じた案件は、最後の動きから 1 日で最初の画面から外し、「履歴」の「終わった案件」へ移す
- **上の集計**：実行中＝実行中の段がある案件の数、直近の失敗＝未解消の失敗の段がある案件の数、対応待ち＝下の「要対応」の未解決の件数（件数は Hub が数える。50 件で頭打ちにしない）
- 案件にならない公開・TestFlight と、失敗したほかの実行（バックアップなど）は、カードの下に「その他の実行」として小さく出す（`list_timeline` の物から、カードに出た実行を除く）

## 要対応の整理（2026-12-04・migration 0019）

要対応（operations の `needs_human = 1`）には**今対応が要る物だけ**を残す。外す時は消さずに `needs_human = 0`・`resolved_at`・`resolved_reason` を書く（`reopen_operations` で戻せる）。

- **重複は 1 件に束ねる（記録の時）**：同じ owner・種類・段階・リポジトリ・理由の種類（`detail.code`、無ければ理由の文）・PR 番号の未解決が既にあれば、新しい行を足さず、その行の `detail.count`・`detail.last_at`・時刻を更新する。Runner が受け取らない（`job`・`no_runner`）は同じラベルの物を 1 件に束ね、待っているジョブを `detail.jobs` に持つ。Checks の権限が無いお知らせは、GitHub App の権限の問題なのでリポジトリを問わず 1 件に束ねる
- **自動で外す**：
  - PR がマージ・クローズされた（Webhook の `pull_request` closed）：そのリポジトリ・PR 番号の要対応（`github`・`auto_merge`）
  - 後で同じ対象が成功した：GitHub の操作が成功したら、同じリポジトリ・PR の失敗と、同じリポジトリの「App が入っていない・読めない」を外す。定義の読み込みが成功したら、そのリポジトリの読み込みの失敗を外す。Checks で表示できたら権限のお知らせを外す
  - Runner が受け取った：束ねたジョブがどれも待ち行列に無くなったら外す（Cron。未解決の行だけを見る）
  - 自動マージの予約が merged・closed・cancelled になった
- GitHub の操作の失敗の記録には、リポジトリと PR 番号（`detail.pr_number`）を入れる。登録制は廃止したので `repo_not_allowed` は要対応にしない
- **手で外す・戻す**：MCP `resolve_operations`（id と理由）・`reopen_operations`。アプリの要対応のカードからも「解決済みにする」で外せる
- `list_operations` は `needs_human_only` の時に未解決の総数 `open_total` も返す

## RhetoricISM 1.7.0 の適合：起動演出・NATURAL TUNE.・動きを減らす設定（2026-12-05）

- **起動演出**（RhetoricISM `LAUNCH-MOTION.md` §4-1）：独自の演出が無いアプリとして、共通部品の起動画面 `RhetoricLaunchScreen`（短縮版 3.4 秒 → 0.4 秒止める → 0.3 秒で溶ける。演出中のタップで完成形へ）を本画面の上に重ねる（`app/lib/ui/launch_shell.dart` の `RhetoricShell`。`MaterialApp.builder` で iOS・macOS・Android の全部に入る）。部品は `app/packages/rhetoricism_launch_motion` に写し、`pubspec.yaml` の `path:` で指す（RhetoricISM は非公開のリポジトリで、ビルドの Mac から `git:` で取れないため。出どころのコミットは `VENDOR.json`）。部品の中身は手で直さない
- コールド起動だけで流す（`RhetoricShell` の State はプロセスに 1 つで、復帰では作り直されない）。準備（`AppService`・`ConsoleService` の読み込み）は `runApp` の前に済ませるので `isReady` は最初から true
- **OS の起動画面**（§6）は地の色だけ：iOS は `LaunchScreen.storyboard` の背景を色セット `LaunchGround`（白 `#FAFAFA`／墨 `#141414`）にし、Flutter 既定の `LaunchImage` を外した。Android は `values`・`values-night` の `launch_ground` と、Android 12 以降の `windowSplashScreenBackground`（アイコンは透明）。macOS は窓と `FlutterViewController` の背景を同じ色にする
- **NATURAL TUNE.**（第1層 11）：判定は `app/lib/core/natural_tune.dart`（純粋な関数。PLEATS. と同じ見本 `app/test/fixtures/natural_tune_vectors.json` で試験）、実行役は `app/lib/natural_tune_service.dart`。端末の部品（MethodChannel `upbeater/natural_tune`）がメモリ・発熱・節電を返し、発熱・節電の変化は `changed` で知らせる。CPU の数・ディスプレイのヘルツ・OS のバージョンは Dart から読む。判定した段階（名前だけ）を `natural_tune.json` に保存し、次回はそれで立ち上げて裏で読み直す。端末の情報は外に送らない。設定の画面に、いまの段階を出す
- 段階の使い道：「省」は ①起動演出を最初から完成形 ②画面の切り替えの動きを止める ③管理画面の通知の定期確認（ポーリング）を前面にいる時だけにする。「標準」の 60Hz の上限は、Flutter に画面の書き換えの上限を決める手段が無いため当てていない（Upbeater の画面に常に動く飾りは無い）。端末への導入は 1 件ずつなので、同時実行の数は段階で変わらない
- **動きを減らす設定**（第2層 10）：OS の「視差効果を減らす」「アニメーションを削除」（Flutter の `disableAnimations`）か「省」の時は、`reduceMotionOf` が true になり、画面の切り替えの動きを止める。起動演出は部品が同じ設定を読んで完成形を出す
- Hub の画面（ログイン・承認・接続コードのページ）はアプリの画面ではなく認可の手続きなので、起動演出は入れない

## 手動・最優先の送信、失敗の理由、案件カードの画面（2026-12-22）

利用者の決定（2026-12-22）：公開・TestFlight を手動と最優先で送れるようにする。失敗は、何が・なぜを必ず書く。画面は、アイコン付きの案件カードを最初の画面に置く。同じ日に一度公開した、文字だけの時系列の画面（PR #123）は利用者が却下したため、撤回した。

### A. 手動の公開・TestFlight（hub/src/send.ts）

- **公開に含める定義**：`classifyWorkflow` が公開（deploy）の定義。名前に migrate・backup・check・settings・restore・probe を含む物は含めない。最上位の `publish: true` で含め、`publish: false` で外せる（例：戻す時だけ使う `deploy-hub` は false、Upbeater 自身の公開である `hub-local` は true）。`publish` は古い Hub が知らない項目なので、この Hub が入った後の変更（2 本目の PR）で書く
- **既定で選ぶ物**：公開の定義が複数ある時、main への push で動く定義は既定で選ぶ。手動だけの定義は、push で動く公開の定義がほかにあれば既定では選ばない（戻す道・利用者が確かめてから出す物のため。画面で選べば送れる）。すべて手動だけなら全部選ぶ
- **送る対象**は main の最新。push の `paths` は当てない。`on` に manual が無い定義も、この送信に限って起こす（`run_workflow` は今までどおり manual が必要）。必須で既定値の無い入力がある定義は起こさず、理由を返す
- **2 本目を作らない**：探す・繰り上げる・置き換える・作る、を RepoCoordinator の直列の処理 1 回（`/send`）で行う（2 回押しても 1 本）。始まっている送信があれば `already`。始まっていない送信が main の最新なら、そのまま（最優先を押したら繰り上げる）。古いコミットなら取り消して最新で作り直す（最優先だった物は最優先のまま）。定期の判定の実行は、送るジョブが待ち・実行中の時だけ数える
- **push との重なり**：まだ始まっていない手動の送信は、新しい push の実行に置き換わる（最優先は引き継ぐ）。始まっていれば中断しない。同じコミットの push が後から届いても、手動の送信が待ち・実行中・成功なら 2 本目を作らない
- 前回と同じコミットでも送る（`same_as_last`）。GitHub に届かない時は、今ある再試行の待ち行列に残す
- **やり直し**（`retry_run`）：公開・TestFlight は、失敗した実行の再実行ではなく main の最新で新しく送る（古い内容で上書きしない。ビルド番号も使い回さない）。それ以外の実行は失敗したジョブを再実行する

### B. 最優先

- `jobs.spec` の `top`（押した時刻）で表す。実行のすべてのジョブに付け、後続のジョブも引き継ぐ。`created_at` は変えない
- **受け取りの順**：最優先（押した順）→ 受け取り済みのジョブが無いリポジトリ → 古い順。ラベル・重い枠・同じ定義の列（lane）の条件は最優先にも当てる。試験・署名の検査は飛ばさない
- **concurrency**：順番待ちの中でも最優先を先に出す。同じ group の、まだ受け取られていない普通のジョブとは順番を入れ替える
- **中断してよいジョブ**（`spec.preemptible`。作成の時に決める。無い・迷う物は中断しない）：検査・ビルドと名前で分かり、`rerun: false` でなく、公開・TestFlight・DB の構造変更・バックアップ・端末や Mac への入れ替え・配布・`cancel-in-progress: false` のどれでもなく、GITHUB_TOKEN 以外の秘密情報を使わない物。`rerunnable` は既定が真のため、それだけでは判断しない
- **中断の決め方**：枠が埋まった Runner は受け取りに来ないが、心拍は送る。心拍の時に、最優先のジョブが 15 秒（受け取りの間隔 5〜7.5 秒の 2 回分）より長く待っていて、この Runner で動かせ、このジョブを止めれば枠が空くなら、このジョブに中断を指示する。同時に中断するのは 1 件だけ。重いジョブのためには重いジョブを止める（重い枠が空いている時は軽いジョブ）
- 中断したジョブは、失敗にせず待ち行列へ戻す。理由は「最優先の送信のため中断。自動でやり直します」。試行の番号は進める（ログの置き場が番号ごとのため）が、上限（MAX_ATTEMPTS）には数えない（`spec.preempted`）。中断の指示の後に成功・失敗で終わった物はその結果のまま。中断の途中で Runner が落ちた時も待ち行列へ戻す。利用者の取り消しは中断より優先する
- Mac がオフラインの時も受け付け、「Mac がオフラインです。つながり次第、先頭で送ります」と返す

### C. 失敗の理由（hub/src/failure.ts・failure-store.ts）

- 失敗した手順のログだけを材料に、決まった規則で抜き出す（AI の API は使わない）。秘密情報を伏せた後のログを使い、色の記号を取り除く
- 出す物：①何で失敗したか（1 文）②今どうなっているか ③次にすること（やり直しで直る見込み・直してから送る）④原因の行の抜粋。文は Hub の 1 か所で作り、list_timeline・list_cases・get_run・list_runs・list_operations・通知・WORLD ruler. への知らせで同じ物を使う
- 試験の不合格は、試験の名前・ファイル・期待した値と実際の値・件数まで出す。値の意味（「アプリ名」など）はログから分からないので、項目の名前と値をそのまま書く
- 規則に当たらない時は「原因を自動で特定できませんでした」と書き、エラーらしい最後の行を添える。手順が何も出さずに終わった時は、そのとおり書く。推測しない
- WORLD ruler. への封筒（`event.upbeater.run.failed`）には、LOVE connect HUB の規格どおりログの行を引用しない（①から引用を外した文）
- **公開したか**：公開の手順（公開の道具を呼ぶ、または名前が公開・配信などの手順）が始まる前に止まったなら「公開されていません」、始まった後か、見分けられない時は「途中まで反映された可能性があります」
- **同じ失敗**：規則の種類・手順・試験のファイルと名前が同じ物。件数は含めない
- **置き場**：分析の結果は、ログと同じ場所の `failure.v<規則のバージョン>`（SQLite には書かない。ログと一緒に消える）。過去の失敗は開いた時に作る。②の時刻は読む時に組み立てる
- 失敗の通知は公開（`deploy_failed`）にも広げ、本文を①にする。通知には実行の ID を入れ、押すとその失敗を開く

### D. 送っていない実行を「済」にしない

- 送れたとみなすのは、公開・TestFlight の実行のうち**最後のジョブ**（ほかのジョブの `needs` に無いジョブ）が 1 つでも成功した時だけ（hub/src/outcome.ts）。すべて skipped の実行は「見送り」で、済・最後に送った時刻・完了の通知のどれにも数えない

### MCP の道具

- 新設：`publish_now`（公開。`send_testflight_now` と対）・`promote_run`（待ちの送信を最優先に）・`retry_run`・`list_timeline`（時系列）。`send_testflight_now` に `priority`（normal・top。省略は normal）を足す
- `list_timeline` は文まで作って返す。アプリは、送るアプリの一覧・待ちの順番・その他の実行に使う。カードは `list_cases` で作る

**点検で決めた細部**（2026-12-22）：

- まとめる・置き換える・最新で送り直す対象は、既定の枝・既定の入力の実行だけ。タグ・別の枝・入力を指定した実行には触れず、やり直しは同じ内容の再実行にする
- 始まっている公開・TestFlight は、どちらかが手動の送信なら `cancel-in-progress` でも中断せず、後の方が待つ
- 公開がどこまで進んだかは、失敗したジョブだけでなく実行の全ジョブで決める（試験のジョブで止まれば「公開されていません」、一部が公開済みなら「一部は公開済みです」）
- 公開・TestFlight のどちらでもないと決まったジョブは `spec.kind` に null を残し、名前から推し量り直さない。完了と失敗の通知も同じ種類で決める。`publish: true` だけで公開とした定義は、実行中を中断する既定（`in-progress`）の対象にしない
- 誤りのある定義は黙って除かず、誤りの場所を返す。受け付けた後で送れなかった送信は、要対応に残して失敗の通知を出す
- 最優先はその回だけ。失敗したジョブの再実行には引き継がない

### E. 画面：案件カード（app/lib/ui）

利用者の決定（2026-12-22）：カードは変えない。アイコンも消さない。見た目（色・字・余白・丸の形）は PR #123 の前のままにする。新しい見た目は、利用者が案を決めてから作る。

1. 最初の画面（`case_home.dart`）は案件カードの並び。カードの中身は、アプリのアイコン・アプリの名前・題名・PR 番号と枝・時刻・5 つの丸のメーター（プッシュ → PR → マージ → 公開 → TestFlight）。幅で 1〜3 列。段の決め方と並びは「案件（最初の画面のカード）」の章
2. アプリのアイコンは、カード・アプリの絞り込み・送るアプリの選択・経過・その他の実行に必ず出す。取れない時だけ頭文字
3. 失敗したカードは、メーターのすぐ下に、原因の 1 文と「やり直す」「最優先」を置く。長い説明（影響・前との関係・次にすること・ログ）はカードに並べず、押した先の「経過」に出す。実行の無い失敗（マージの衝突など）は、理由だけを出す
4. 待っている公開・TestFlight のカードは、同じ場所に、何の後に始まるかと「最優先にする」「取り消す」を置く。実行中の物には取り消しを出さない
5. 時刻は端末の時刻帯で「20:18」。今日でなければ「12/21 20:18」。「◯分前」だけの表示はしない。実行中の段は経過時間
6. 下に「公開する」「TestFlight へ送る」を常に置く。押す → アプリを選ぶ（アイコン・出していない変更の件数・最後に送った時刻）→「順番に送る」「最優先で送る」。アプリで絞っている間は、アプリの選択を省く
7. 上に、実行中・直近の失敗・対応待ちの件数。対応待ちを押すと要対応を開く
8. 右上に「履歴」（終わった案件と操作の記録）と「設定」（要対応・配布・この端末への配布・接続・通知）。タブは置かない。TestFlight の待ち時間の入力は廃止
9. 「経過」（`run_view.dart`）：アイコンと状態、時刻つきの経過 → 動かなかった手順は 1 行 → 失敗した理由 → 該当のログ → 全文。題名と操作は `get_run` の `item`（今の状態）で決め、開いている間に始まった送信へ「取り消す」を残さない
10. Mac 版も最初の画面は案件カード。この端末に入れるアプリの一覧は、設定の「この端末への配布」から開く。受け手の動き（照合・検証・導入）は変わらない
11. 読み直しは、待ち・実行中がある間は 10 秒おき、無い時は 60 秒おき。画面を見ている間だけ、Hub にだけ聞く（GitHub には聞かない）
12. 通知を押した時：`AppDelegate` が APNs の `upb.run_id` を受け取り、`upbeater/push_opened` で Dart へ渡し、その実行の経過を開く。Hub からの通知だけを受け、ほかの通知は元の受け手へそのまま渡す
13. 見送り（送らずに終わった実行）は「済」にも「成功」にも数えない
14. カードの下の「その他の実行」は、カードに出ていない実行。待ち → 実行中 → 未解消の失敗（同じ失敗は最後の 1 件）→ 1 日以内に終わった物（8 件まで）。1 つの段に実行が複数ある時、カードに出ていない待ち・実行中もここに出す

## TestFlight は main へのマージですぐ送る（2026-12-22）

利用者の決定（2026-12-22）：「テストフライトの送り判定？何を言っている？即だ。悠長に待ってられん。順番待ちになっても構わん。即時だ。」2026-12-16 からの「まとめ送り」（定期の送り判定と待ち時間の設定）は廃止した。

- **定義の形**（全アプリ共通）：`on` は `push`（`branches: [main]` と `paths`）と `manual`。定期実行と送り判定のジョブ（`decide`）・`mark-sent` は置かない。`branches` は必ず書く（枝の指定の無い push の定義は、既定の枝では動かない）
- **paths**：アプリの中身に関わる物（本体・共有の部品・プロジェクト定義・組み立てと送信の手順のファイル・`testflight.yml` 自身）。文書やサーバーだけの変更では送らない。迷う物は入れる。paths の絞り込みは AI の判断で、利用者の決定ではない
- **順番待ち**：送るジョブは `concurrency` の `cancel-in-progress: false`。実行中の送信は最後まで動かし、始まっていない古い実行だけを新しい実行が置き換える（`supersede` の `queued`）。新しい版は古い版の変更を含むので、最後の版は必ず送る。置き換わった実行は `cancelled` になり、通知は出さない（案件のカードには「取り消されました」と出る）
- **遅れて届いた古い push**（Webhook の順の入れ替わり・GitHub の失敗後の再試行）：基準の版は、先頭に push の実行があれば先頭、無ければ（文書だけの push など）同じ枝で最後に push の実行を作った版（48 時間以内）。基準の版が古い版の子孫で、古い版の変更が `paths` に合い、その定義がどちらの版でもまだ動いていなければ、**基準の版で**起こす（`coordinator.ts`・`createRuns` の `catchUpFrom`）。子孫の版では起こす物が無ければ捨て、古い版は組み立てない。先頭に実行があって枝分かれしている時は今まで通り捨てる
- **二重に送らない**：push を聞く定義は、マージ後の組み立てと入れ替え（`dispatchAfterMerge`）が起こさない
- **失敗の知らせ**：push と手動の送信の失敗は、エラーのプッシュ通知（`testflight_failed`）を出す。定期の拾い直しが無いため
- **取りこぼし**：Webhook がまったく届かなかった push は自動では送らない（GitHub の定期の照合は動かさない）。次のマージか、手動の送信で送る
- **消した物**（2026-12-23、全アプリの切り替えの後）：`upbeater-testflight` の `decide`・`mark-sent`・`settings`・`status`、待ち時間の設定（MCP の `get_testflight_settings`・`set_testflight_settings`、`.upbeater/testflight-settings.yml`、Hub の設定 `TESTFLIGHT_SETTINGS_REPO`）、定期実行を持つ定義をマージの後に起こさない決まり（`3b`）、Runner の Mac の記録と設定（`~/.upbeater/testflight/`。`runner/install.sh` が消す）。R2 の控え（`settings/testflight-wait/`）は読む処理が無くなり、残っていても働かない
- **組み立ては必ずこの Mac で行う**（2026-12-19「クラウドを外して、ローカル一本化」）：Mac 以外へ送る道は無い
- **ビルド番号**：`upbeater-testflight build-number`（`runner/scripts/upbeater-testflight.mjs`。`runner/install.sh` が Runner の Mac の `~/.upbeater/tools/testflight/bin/upbeater-testflight` に、`.mjs` を呼ぶ入口として入れる）は、**日時の番号（UTC の yyyyMMddHHmm）と、App Store Connect にある最新のビルド番号＋1 の大きい方**を返す。バンドル ID は環境 `UPBEATER_BUNDLE_ID` で渡す（無ければ・読めない時は日時の番号）。番号の衝突で TestFlight に弾かれない
- **「見送り」**：Runner は、手順の終了コードが 78 の時、残りの手順を動かさずジョブを `skipped`（見送り）で終える（Hub の完了の受け口も `skipped` を受ける）。全ジョブが見送りの実行は成功で終わり、完了通知は出さない。送り判定のほかの定義でも使える汎用の決まりとして残す
- **手動の送信**：画面の「TestFlight へ送る」と MCP の `send_testflight_now`。各アプリの `.upbeater/testflight.yml` を manual で実行する。同じアプリの送信が待ち・実行中なら 2 本目を起こさない。前回と同じ内容でも送り、「前回と同じ内容です」と添える
