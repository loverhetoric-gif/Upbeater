#!/bin/bash
# Runner の入れ替え（runner-local.yml・install-runner.sh）の確かめ。一時の HOME と偽の go で動かす（実物には触れない）
set -euo pipefail
cd "$(dirname "$0")/../.."
ruby -ryaml -e 'y = YAML.load_file(ARGV[0]); push = (y["on"] || y[true])["push"]; abort "main への push で起きません" unless push["branches"].include?("main") && push["paths"].include?("runner/**")' .upbeater/runner-local.yml
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"
STATE="$HOME/state"
EXE="$HOME/bin/upbeater-runner"
mkdir -p "$T/stub" "$HOME/Library/LaunchAgents" "$STATE" "$HOME/bin"
printf '{"ProgramArguments":["%s","run","--config","%s"]}' "$EXE" "$STATE/config.json" > "$HOME/Library/LaunchAgents/com.upbeater.runner.plist"
# 偽の go は「version・service に答える新しい実行ファイル」を作る
cat > "$T/stub/go" <<'STUB'
#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" = -o ] && { printf '#!/bin/sh\n# new\nexit 0\n' > "$2"; chmod +x "$2"; }; shift; done
STUB
chmod +x "$T/stub/"*
export PATH="$T/stub:$PATH"

printf '#!/bin/sh\n# old\nexit 0\n' > "$EXE"
chmod +x "$EXE"
# 入れ替える（直前の物を残し、未確認の印を置く）
bash .upbeater/scripts/install-runner.sh > "$T/install.log"
grep -q "入れ替えが完了しました" "$T/install.log"
grep -q "# new" "$EXE"
grep -q "# old" "$EXE.previous"
[ "$(cat "$EXE.unconfirmed")" = 0 ]
# 確かめる前にもう一度入れ替えても、直前の物は確かめ済みの物のまま
bash .upbeater/scripts/install-runner.sh > "$T/install.log"
grep -q "# old" "$EXE.previous"
echo "合格：Runner の入れ替え"
