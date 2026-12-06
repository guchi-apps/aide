#!/usr/bin/env bash
# .app（または .ipa）の署名に、Universal Links に要る entitlements が入っているかを確かめる（#982）。
#
#   ios/scripts/verify-entitlements.sh <AIDEios.app | AIDEios.ipa>
#
# 署名なしのアーカイブを書き出すと、associated-domains が黙って落ちたまま配布される。
# 結果は標準出力へ。GITHUB_STEP_SUMMARY があればサマリーにも書く。Mac の /bin/bash（3.2）でも動く。
set -euo pipefail

TARGET="${1:?使い方: verify-entitlements.sh <app|ipa>}"
DOMAIN="applinks:aide.gucchii.com"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

case "$TARGET" in
  *.ipa)
    ditto -x -k "$TARGET" "$WORK/ipa"
    APP="$(ls -d "$WORK"/ipa/Payload/*.app | head -n 1)"
    ;;
  *) APP="$TARGET" ;;
esac

# 署名の entitlements を plist で取り出す。署名が無ければ空
codesign -d --entitlements - --xml "$APP" 2>/dev/null > "$WORK/app.plist" || true
[ -s "$WORK/app.plist" ] || echo '<plist version="1.0"><dict/></plist>' > "$WORK/app.plist"
domains=$(/usr/libexec/PlistBuddy -c 'Print :com.apple.developer.associated-domains' "$WORK/app.plist" 2>/dev/null || true)

problems=""
if printf '%s\n' "$domains" | grep -qF "$DOMAIN"; then
  report="- 本体 associated-domains: \`${DOMAIN}\` あり
"
else
  report="- 本体 associated-domains: なし
"
  problems="本体の associated-domains に ${DOMAIN} がありません。"
fi

printf '%s' "$report"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "## iOS TestFlight: 署名のentitlements（$(basename "$TARGET")）"
    echo
    printf '%s' "$report"
  } >> "$GITHUB_STEP_SUMMARY"
fi
if [ -n "$problems" ]; then
  echo "::error::${problems}" >&2
  exit 1
fi
echo "OK: entitlements は期待どおりです（${DOMAIN}）"
