#!/bin/bash
# 完了通知（APNs）を受け取れる Mac アプリをビルドする。
# 既定の flutter build macos（署名なし）には aps-environment を入れない（署名が要るため。入れるとビルドが通らなくなる）。
# このスクリプトは、開発チームの署名（Xcode の自動署名・Apple Development）つきでビルドする。
# 使い方：app/ で scripts/build-macos-push.sh [--dart-define=…]
# 成果物：build/macos-push/Build/Products/Release/upbeater.app
set -euo pipefail
cd "$(dirname "$0")/.."
TEAM="${UPBEATER_APPLE_TEAM:-8NQ4F22H32}"
KEY_ID="${ASC_KEY_ID:-TGT37VBUY9}"
ISSUER="${ASC_ISSUER_ID:-bd737835-c327-48a7-a397-8e8993d4f593}"
KEY_PATH="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${KEY_ID}.p8}"
AUTH=()
[ -f "$KEY_PATH" ] && AUTH=(-authenticationKeyPath "$KEY_PATH" -authenticationKeyID "$KEY_ID" -authenticationKeyIssuerID "$ISSUER")
flutter build macos --release --config-only "$@"
ok=0
xcodebuild -workspace macos/Runner.xcworkspace -scheme Runner -configuration Release \
  -derivedDataPath build/macos-push -allowProvisioningUpdates "${AUTH[@]}" \
  DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" \
  UPBEATER_MAC_ENTITLEMENTS=ReleasePush build > build/macos-push.log 2>&1 || ok=$?
grep -E "error:|BUILD (SUCCEEDED|FAILED)" build/macos-push.log | sort -u | head -n 30 || true
[ $ok -eq 0 ] || exit $ok
test -d build/macos-push/Build/Products/Release/upbeater.app
echo "ビルドできました：build/macos-push/Build/Products/Release/upbeater.app"
