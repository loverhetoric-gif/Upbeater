# TestFlight 配信の現状調査（2026-12-01）

調べた範囲：`~/Developer` 配下の各リポジトリの `.upbeater/testflight.yml` と iOS プロジェクトの有無。App Store Connect のグループ・テスター数は、この Mac から API で確かめていないため未確認。

## 現状の仕組み
- TestFlight への送信は、**アプリごとのリポジトリに `.upbeater/testflight.yml` を手で置く方式**。共通の組み込み部品は無い（アプリごとに xcodebuild の手順が別々）
- 「テスターが 0 人のグループへは送らない」の検査（P19・P18）は `WORLD-rulers./scripts/testflight-gate.sh` にあり、同じ形で入れているのは WORLD ruler. と LIFElive-fixtest だけ。他のアプリの testflight.yml は、検査が無いか別の書き方
- 「登録するだけで自動で付く」仕組みは未実装。新しいアプリは、人が yml をコピーして書き換えている

## 一覧
| アプリ（リポジトリ） | iOS の枠 | testflight.yml | 判定 |
|---|---|---|---|
| ErectUP / WARPHOLE | あり（ErectUP.xcodeproj） | あり | 定義あり（WARPHOLE は ErectUP の名前を引き継いだままで要確認） |
| HisoHiso | あり | あり | 定義あり |
| MaterialMINT. | あり | あり | 定義あり |
| pleats-app | あり | あり | 定義あり |
| SummitPlace | あり | あり | 定義あり |
| WORLD ruler. | あり | あり（検査つき） | 定義あり（検査つきの見本） |
| WORLD-order | あり（PLEATSDev） | あり | 定義あり |
| Love-Factory | あり | あり | 定義あり |
| Rhetoric-Studio | 無し（xcodegen で生成） | あり | 定義あり（生成後に送る） |
| Upbeater（本体） | あり（Flutter の ios） | あり | 定義あり |
| LIFElive | あり（app/ios） | **無し** | 定義が無いので送れない |
| Duo-Cruise / MIRUscopeOCR / AppScriptController / DrawThingsController | あり | **無し** | 定義が無いので送れない（TestFlight に出す対象かは未確認） |
| ChottoMatte / LocalChat / DEVdiver / HeavyWorker | 無し | 無し | iOS の枠が無い（Web・Mac・サーバー）。送れない理由は「iOS 版が無い」 |

## できていない理由（確かめたこと）
1. **定義が無い**：LIFElive ほか。yml を置けば送れる状態ではあるが、バンドル ID・App Store Connect 側のアプリの枠・内部グループとテスターの用意が要る
2. **共通化されていない**：定義がアプリごとの手書きで、検査（0 人グループ）が入っていないものがある。新アプリは自動で付かない
3. **iOS の枠が無いアプリ**：配信の対象外（Android・Mac・Web は別の配布）

## 次にやること（決めてもらう点を含む）
- 組み込みの `testflight` 部品（Upbeater 本体）を作り、アプリの登録情報（バンドル ID・スキーム・グループ名）だけで動くようにする。検査（0 人なら止める）を部品の中に入れる
- 対象アプリの範囲（LIFElive・Duo-Cruise・MIRUscopeOCR などを出すか）は **利用者が決める**（P20）
- App Store Connect のグループとテスターの実数は、承認のうえ API で確かめる（グループの新規作成は禁止。既存の内部グループ LOVE rhetoric への追加だけ）
