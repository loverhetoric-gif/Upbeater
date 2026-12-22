# 変更履歴

## 2026-12-22 手動・最優先の送信、失敗の理由、時系列（ハブ）

### 原因

- 公開は画面から起こせず（MCP の `run_workflow` だけで、定義の on に manual が要る）、待ち行列は作った順だけだった
- 失敗の表示が「「deploy-relay」が失敗しました」だけで、何が・なぜ失敗し、今どうなっているかが分からなかった
- 送り判定だけで終わった実行（見送り）を「済」に数えていた

### 対策

- MCP `publish_now`・`promote_run`・`retry_run`・`list_timeline` を新設し、`send_testflight_now` に `priority` を足した。探す・繰り上げる・置き換える・作るを直列の処理 1 回で行い、2 回押しても 1 本
- 最優先のジョブを先頭で渡す。枠が埋まっていれば、やり直せる検査・ビルドを 1 件中断し、最優先の後に自動でやり直す（失敗・試行に数えない）。公開・TestFlight・構造の変更・バックアップは中断しない
- 失敗した手順のログから、何で失敗したか・今どうなっているか・次にすること・該当の行を決まった規則で作り、画面・通知・MCP・WORLD ruler. への知らせで同じ文を使う
- 最後のジョブが成功した実行だけを「送れた」とする
- 定義の最上位に `publish`（true・false）を足した。手動の「公開」に含めるかを決める

## 2026-12-22 TestFlight は main へのマージですぐ送る

### 原因

- TestFlight の送信が定期の送り判定（まとめ送り）を待っていた。利用者の決定は「即時」
- 新しい push を先に処理していると、遅れて届いた古い push を捨てるため、古い方だけがアプリを変えていると送られない恐れがあった（定期の判定がこれを隠していた）

### 対策

- Upbeater の `.upbeater/testflight.yml`：定期実行と送り判定をやめ、アプリに関わる `paths` の main への push で送る。実行中の送信は取り消さない
- ハブ：遅れて届いた古い push の変更が `paths` に合い、まだ動いていなければ、新しい版で起こす（新しい先頭が文書だけの push で実行が無い時も、後で届いた古い push で未開始の新しい送信を置き換えない）
- ハブ：push で動いた TestFlight の送信の失敗も、エラーのプッシュ通知を出す

## 2026-12-08 マージ後に Mac と iPhone の両方を Upbeater から組み立てて入れる

### 原因

- main へのマージの後に何を動かすかを、各リポジトリの `.upbeater/*.yml` の `on` の書き方に任せていた。WORLD-rulers. の `install.yml`（Mac に入れる）は `on: manual` だけのため、PR 211・212 のマージで iPhone（TestFlight）は動いたが Mac は動かず、Mac 側の修正が Mac に入らなかった
- Upbeater 自身には Mac 版を組み立てて入れる定義が無く、main を更新しても `/Applications/Upbeater.app` が作り直されなかった

### 対策

- ハブ：既定の枝への push（マージ）を受けたら、定義からアプリの種類（Mac・iPhone）と入れるジョブを見分け、`on` に頼らず入れるジョブだけの実行を起こす（`hub/src/apptargets.ts`・`hub/src/runs.ts` の `dispatchAfterMerge`）
  - Mac：Mac のアプリを組み立てて `/Applications` の中を置き換えるジョブ（または macOS への `distribute`）
  - iPhone：TestFlight の定義を優先し、無ければ `install-ios` のジョブ
  - push で既に動いた定義・同じコミットで実行済みの定義は重ねて起こさない。main の push を聞く定義は、その `paths` に従う
  - 続けてマージした時は、まだ始まっていない古い入れ替えを取り消す
- 失敗の知らせ：起こした実行の失敗は今までの `event.upbeater.run.failed` で、種類はあるのに入れる定義が無い時は `event.upbeater.notice`（level error）で、WORLD ruler. のハブへ日本語で知らせる（マージ 1 回につき 1 回）。要対応（operations の `after_merge`・`missing`）にも残す。2026-12-08 の本番の定義では、LIFElive（Mac を組み立てるだけ）と WORLD order.（検査で macOS を組み立てるが入れる定義が無い）が Mac の定義なしにあたる
- MCP `after_merge`：既定の枝の最新のコミットで、マージ後の組み立てをやり直す
- Upbeater 自身の Mac 版：`.upbeater/install-mac.yml` を足した（署名の確かめ・SHA-256・直旧バージョンへの戻し）
- 決まり（時期はマージ後すぐ・作業中のセッションは待たない・paths に従う・知らせはマージ 1 回につき 1 回・手動だけだった TestFlight もマージのたびに送る）は利用者が承認した
- D1：起こす実行 1 件あたり書き込み約 70 行、1 日約 40 件・約 2,800 行（無料枠の約 3%）の見込み
