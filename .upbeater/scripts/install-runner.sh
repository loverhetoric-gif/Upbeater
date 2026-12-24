#!/bin/bash
# この Mac の常駐の Runner を、この checkout の runner/ の物に入れ替える。
# この手順は入れ替える Runner の中で動くので、ここでは起こし直さない（Runner が入れ替わりに気づいて、ジョブが無くなった時に起こし直る）
set -euo pipefail
cd "$(dirname "$0")/../.."
PLIST="$HOME/Library/LaunchAgents/com.upbeater.runner.plist"
[ -f "$PLIST" ] || { echo "この Mac に常駐の Runner はありません"; exit 0; }
EXE="$(plutil -extract ProgramArguments.0 raw "$PLIST")"
CONFIG="$(plutil -extract ProgramArguments.3 raw "$PLIST")"
STATE="$(dirname "$CONFIG")"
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

LABEL=com.upbeater.runner-watch
DOMAIN="gui/$(id -u)"
OLD_PID="$(launchctl print "$DOMAIN/com.upbeater.runner" 2>/dev/null | awk '$1 == "pid" { print $3; exit }')"
cp -p "$EXE" "$EXE.previous"
cp .upbeater/scripts/watch-runner.sh "$STATE/watch-runner.sh"
# 見張りは Runner の外（launchd）で動かす。作業場所はジョブの終わりに消え、ジョブの子はジョブと一緒に止まるため
launchctl remove "$LABEL" 2>/dev/null || true
mv -f "$EXE.new" "$EXE"
if [ -n "$OLD_PID" ]; then
  launchctl submit -l "$LABEL" -o "$STATE/logs/watch.log" -e "$STATE/logs/watch.log" -- /bin/bash "$STATE/watch-runner.sh" "$OLD_PID" "$EXE" "$LABEL"
fi
echo "入れ替えが完了しました：${EXE}（$(date '+%F %T')）。実行中のジョブが無くなり次第、新しい Runner が起動します"
