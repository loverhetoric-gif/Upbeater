#!/bin/bash
# この Mac の常駐の Runner を、この checkout の runner/ の物に入れ替える。
# この手順は入れ替える Runner の中で動くので、ここでは起こし直さない（Runner が入れ替わりに気づいて、ジョブが無くなった時に起こし直る）
set -euo pipefail
cd "$(dirname "$0")/../.."
PLIST="$HOME/Library/LaunchAgents/com.upbeater.runner.plist"
[ -f "$PLIST" ] || { echo "この Mac に常駐の Runner はありません"; exit 0; }
EXE="$(plutil -extract ProgramArguments.0 raw "$PLIST")"
CONFIG="$(plutil -extract ProgramArguments.3 raw "$PLIST")"
GO="$(command -v go || true)"
[ -n "$GO" ] || GO="$HOME/.upbeater/go/bin/go"
# 試験は PR の確認（check.yml）で済ませてあるので、ここでは組み立てるだけ（入れ替えを遅らせない）
(cd runner && CGO_ENABLED=0 "$GO" build -trimpath -ldflags "-s -w" -o "$EXE.new" .)
# 起動できない物は入れない
"$EXE.new" version > /dev/null
"$EXE.new" service print --config "$CONFIG" > /dev/null

# TestFlight のビルド番号の道具（runner/install.sh と同じ置き場所）
TOOL="$HOME/.upbeater/tools/testflight/bin"
if [ -d "$TOOL" ]; then
  cp runner/scripts/upbeater-testflight.mjs "$TOOL/upbeater-testflight.mjs.new"
  mv -f "$TOOL/upbeater-testflight.mjs.new" "$TOOL/upbeater-testflight.mjs"
fi

# 直前の物には、起動を確かめた物だけを残す（確かめていない物が入っている時は、その前の物を残す）
[ -f "$EXE.unconfirmed" ] || cp -p "$EXE" "$EXE.previous"
# 新しい物は、起動してジョブを受け取りに行けたら印を消す。できないまま 3 回起動したら直前の物に戻る（runner/internal/agent/selfupdate.go）
printf 0 > "$EXE.unconfirmed"
mv -f "$EXE.new" "$EXE"
echo "入れ替えが完了しました：${EXE}（$(date '+%F %T')）。実行中のジョブが無くなり次第、新しい Runner が起こし直ります"
