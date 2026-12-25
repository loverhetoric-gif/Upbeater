#!/bin/bash
# TestFlight の送信の手順が、やり直しで同じビルド番号を二重に送らないことの試験。
# testflight.yml の手順の本文を取り出し、Apple への問い合わせ（curl）と組み立ての道具を偽物にして動かす
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

python3 - "$ROOT/.upbeater/testflight.yml" > "$TMP/step.sh" <<'PY'
import sys
lines = open(sys.argv[1], encoding="utf-8").read().split("\n")
i = next(n for n, l in enumerate(lines) if l.strip() == "- name: 署名してビルド、TestFlight へ送る")
i = next(n for n in range(i, len(lines)) if lines[n].strip() == "run: |") + 1
pad = len(lines[i]) - len(lines[i].lstrip())
for l in lines[i:]:
    if l.strip() and len(l) - len(l.lstrip()) < pad: break
    print(l[pad:])
PY

mkdir -p "$TMP/bin" "$TMP/home/.appstoreconnect/private_keys" "$TMP/app/ios"
: > "$TMP/home/.appstoreconnect/private_keys/AuthKey_TGT37VBUY9.p8"
# 偽物：openssl は形の正しい署名を返す。curl は FAKE_BUILDS（送信済みのビルドの一覧）を返す
cat > "$TMP/bin/openssl" <<'SH'
#!/bin/bash
cat > /dev/null
printf '\x30\x06\x02\x01\x01\x02\x01\x01'
SH
cat > "$TMP/bin/curl" <<'SH'
#!/bin/bash
[ "$FAKE_BUILDS" != error ] || exit 22
case "${@: -1}" in
  */v1/apps?*) echo '{"data":[{"id":"app1"}]}' ;;
  *) echo "{\"data\":$FAKE_BUILDS}" ;;
esac
SH
printf '#!/bin/bash\nexit 0\n' > "$TMP/bin/flutter"
printf '#!/bin/bash\necho called >> "$CALLS"\nexit 70\n' > "$TMP/bin/xcodebuild"
chmod +x "$TMP"/bin/*

run() {
  : > "$TMP/calls"
  code=0
  (cd "$TMP/app" && env PATH="$TMP/bin:$PATH" HOME="$TMP/home" CALLS="$TMP/calls" FAKE_BUILDS="$1" \
    GITHUB_WORKSPACE="$ROOT" GITHUB_RUN_NUMBER=745 HUB_PUBLIC_KEYS='{}' HUB_REVOKED_GENERATIONS= \
    bash "$TMP/step.sh") > "$TMP/out" 2>&1 || code=$?
}
fail() { echo "不合格：$1"; cat "$TMP/out"; exit 1; }

run '[{"attributes":{"processingState":"PROCESSING"}}]'
[ "$code" -eq 0 ] && [ ! -s "$TMP/calls" ] || fail "送信済みの番号なのに、組み立て直した（終了コード ${code}）"
run '[]'
[ -s "$TMP/calls" ] || fail "まだ送っていない番号なのに、組み立てなかった"
run error
[ -s "$TMP/calls" ] || fail "問い合わせに失敗した時に、組み立てなかった"

echo "合格：TestFlight のやり直し"
