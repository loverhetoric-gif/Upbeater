#!/bin/bash
# Xcode Cloud の起動の呼び口（Upbeater の upbeater-testflight decide が呼ぶ）。DESIGN.md「TestFlight のまとめ送りと Xcode Cloud への振り分け」
# 使い方：xcode-cloud-start.sh <リポジトリ名> <コミット>   終了コード 0 ＝ Xcode Cloud で送れた（それ以外は Mac で作り直す）
# 本体は各アプリのリポジトリの scripts/xcode-cloud-run.sh（起動・完了の確認）を 1 回呼ぶだけ。ここには判定も記録も持たない
# 対象の定義は ~/.upbeater/testflight/config.json の xcode_cloud_targets.<リポジトリ名>：bundle_id（必須）・workflow（既定 Default）・repo_dir（既定 ~/Developer/<リポジトリ名>）
set -euo pipefail
REPO="${1:-}"; SHA="${2:-}"
[ -n "$REPO" ] && [[ "$REPO" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "使い方：xcode-cloud-start.sh <リポジトリ名> <コミット>" >&2; exit 2; }
CONF="${UPBEATER_TESTFLIGHT_DIR:-$HOME/.upbeater/testflight}/config.json"
[ -f "$CONF" ] || { echo "設定がありません：$CONF" >&2; exit 1; }
IFS=$'\t' read -r BUNDLE WF DIR < <(node -e '
const all = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).xcode_cloud_targets || {};
const t = all[process.argv[2]] || Object.entries(all).find(([k]) => k.toLowerCase() === process.argv[2].toLowerCase())?.[1] || {}; // 大文字小文字の違いは同じアプリ
console.log([t.bundle_id || "-", t.workflow || "Default", t.repo_dir || ""].join("\t"));' "$CONF" "$REPO") || { echo "設定を読めません" >&2; exit 1; }
[ "$BUNDLE" != "-" ] || { echo "xcode_cloud_targets に ${REPO} の bundle_id がありません" >&2; exit 1; }
DIR="${DIR:-$HOME/Developer/$REPO}"; DIR="${DIR/#\~/$HOME}"
RUN="$DIR/scripts/xcode-cloud-run.sh"
[ -f "$RUN" ] || { echo "${RUN} がありません" >&2; exit 1; }
echo "Xcode Cloud を起動します：${REPO}（判定した版 ${SHA:0:7}。組み立てるのは main の最新）"
cd "$DIR"
exec /bin/bash "$RUN" "$BUNDLE" "$WF" main
