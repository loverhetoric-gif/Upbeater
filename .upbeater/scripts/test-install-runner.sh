#!/bin/bash
# Runner の入れ替え（runner-local.yml・install-runner.sh・watch-runner.sh）の確かめ。一時の HOME と偽の launchctl・go で動かす（実物には触れない）
set -euo pipefail
cd "$(dirname "$0")/../.."
ruby -ryaml -e 'y = YAML.load_file(ARGV[0]); push = (y["on"] || y[true])["push"]; abort "main への push で起きません" unless push["branches"].include?("main") && push["paths"].include?("runner/**")' .upbeater/runner-local.yml
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" STUB="$T"
STATE="$HOME/state"
EXE="$HOME/bin/upbeater-runner"
mkdir -p "$T/stub" "$HOME/Library/LaunchAgents" "$STATE/logs" "$HOME/bin"
printf '{"ProgramArguments":["%s","run","--config","%s"]}' "$EXE" "$STATE/config.json" > "$HOME/Library/LaunchAgents/com.upbeater.runner.plist"
# 偽の go は「version・service に答える新しい実行ファイル」を作る
cat > "$T/stub/go" <<'STUB'
#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" = -o ] && { printf '#!/bin/sh\n# new\nexit 0\n' > "$2"; chmod +x "$2"; }; shift; done
STUB
# 偽の launchctl：pid はファイルで持つ。CRASH があれば、起こし直した後は聞くたびに pid が変わる（起動し続けない）
cat > "$T/stub/launchctl" <<'STUB'
#!/bin/sh
echo "$@" >> "$STUB/launchctl.log"
case "$1" in
  print) n=$(cat "$STUB/pid"); if [ -f "$STUB/CRASH" ] && [ "$n" != 100 ]; then n=$((n + 1)); echo "$n" > "$STUB/pid"; fi; printf '\tpid = %s\n' "$n" ;;
  kickstart) echo 200 > "$STUB/pid" ;;
esac
STUB
printf '#!/bin/sh\nexit 1\n' > "$T/stub/pgrep"
printf '#!/bin/sh\nexit 0\n' > "$T/stub/sleep"
chmod +x "$T/stub/"*
export PATH="$T/stub:$PATH"

old_exe() { printf '#!/bin/sh\n# old\nexit 0\n' > "$EXE"; chmod +x "$EXE"; echo 100 > "$T/pid"; }

# 入れ替える（直前の物を残し、見張りを起こす）
old_exe
bash .upbeater/scripts/install-runner.sh > "$T/install.log"
grep -q "入れ替えが完了しました" "$T/install.log"
grep -q "# new" "$EXE"
grep -q "# old" "$EXE.previous"
grep -q "submit -l com.upbeater.runner-watch .* -- /bin/bash $STATE/watch-runner.sh 100 $EXE com.upbeater.runner-watch" "$T/launchctl.log"

# 見張り：古い Runner が自分で起こし直らなくても、ジョブが無ければ起こし直し、新しい物が動けばそのまま
bash "$STATE/watch-runner.sh" 100 "$EXE" com.upbeater.runner-watch > "$T/watch.log"
grep -q "新しい Runner が動いています" "$T/watch.log"
grep -q "# new" "$EXE"

# 見張り：新しい Runner が起動し続けなければ、直前の物に戻す
echo 100 > "$T/pid"
touch "$T/CRASH"
bash "$STATE/watch-runner.sh" 100 "$EXE" com.upbeater.runner-watch > "$T/watch.log"
grep -q "直前の物に戻しました" "$T/watch.log"
grep -q "# old" "$EXE"
echo "合格：Runner の入れ替え"
