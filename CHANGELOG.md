# 変更履歴

## 2026-12-22 Mac の入れ替えを、枠待ちと古い実行の順番待ちで遅らせない

- 利用者の指示「Mac版はビルド後即時だ。例外なし」。Mac に入れるジョブが、公開・TestFlight などで枠が埋まっている間、最大で約 25 分待っていた
- 常駐 Runner に Mac の入れ替え専用の枠を 1 つ足した。Hub は `install_only: true` の受け取りに Mac に入れるジョブだけを渡す。Runner は入れ直すまで今までどおり
- `.upbeater/hub-local.yml` に `supersede: queued`：まだ始まっていない古い Hub の入れ替えは取り消し、最新だけを入れる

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
