#!/bin/bash
# Runner の入れ替えの後の見張り（使い方：watch-runner.sh <入れ替え前の pid> <実行ファイル> <この見張りの launchd の名前>）。
# 古い Runner が終わるのを待ち（入れ替わりに気づかない古い物は、ジョブが 1 分無い時に起こし直す）、
# 新しい Runner が起動し続けなければ、直前の物に戻す
set -u
OLD_PID="$1" EXE="$2" LABEL="$3"
RUNNER="gui/$(id -u)/com.upbeater.runner"
runner_pid() { launchctl print "$RUNNER" 2>/dev/null | awk '$1 == "pid" { print $3; exit }'; }
done_and_exit() { echo "$(date '+%F %T') $1"; launchctl remove "$LABEL"; exit 0; }

idle=0
for _ in $(seq 1 4320); do  # 5 秒ごと・最長 6 時間
  [ "$(runner_pid)" != "$OLD_PID" ] && break
  if pgrep -P "$OLD_PID" > /dev/null; then idle=0; else idle=$((idle + 1)); fi
  if [ "$idle" -ge 12 ]; then launchctl kickstart -k "$RUNNER"; break; fi
  sleep 5
done
[ "$(runner_pid)" != "$OLD_PID" ] || { sleep 5; [ "$(runner_pid)" != "$OLD_PID" ] || done_and_exit "古い Runner が動き続けています"; }

# launchd が起こし直すまで pid が無い間があるので、出るまで最長 60 秒待つ
first=""
for _ in $(seq 1 12); do sleep 5; first="$(runner_pid)"; [ -n "$first" ] && break; done
sleep 30
if [ -n "$first" ] && [ "$(runner_pid)" = "$first" ]; then done_and_exit "新しい Runner が動いています（pid ${first}）"; fi
cp -p "$EXE.previous" "$EXE.restore" && mv -f "$EXE.restore" "$EXE"
launchctl kickstart -k "$RUNNER"
done_and_exit "新しい Runner が起動し続けないので、直前の物に戻しました"
