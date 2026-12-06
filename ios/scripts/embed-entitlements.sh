#!/usr/bin/env bash
# 署名なし（CODE_SIGNING_ALLOWED=NO）で作ったアーカイブの .app を、証明書を使わない仮署名（ad-hoc）で
# 署名し直し、entitlements を埋め込む（#982。status-hub#789・#790 と同じ対処）。
#
#   ios/scripts/embed-entitlements.sh <AIDEios.xcarchive>
#
# なぜ要るか: 書き出し（xcodebuild -exportArchive）のクラウド署名は、アーカイブ内の署名にある
# entitlements を元に配布用の署名を作る。署名なしのアーカイブには entitlements が無いので、
# applinks:aide.gucchii.com（Universal Links）が成果物から黙って落ちる。
# 開発用証明書は作らない・使わない（使い捨てランナーが証明書を溜めないため）。
# 拡張は持たない（ios/CLAUDE.md）。PlugIns が現れたら、entitlementsの扱いを決めるまで止める。
#
# Mac の /bin/bash（3.2）でも動く書き方にしている。
set -euo pipefail

ARCHIVE="${1:?使い方: embed-entitlements.sh <xcarchive>}"
TEAM_ID="6AA3WFTR94"
IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ARCHIVE/Products/Applications/AIDEios.app"
SRC="$IOS_DIR/AIDEios/AIDEios.entitlements"

[ -d "$APP" ] || { echo "::error::$APP がありません" >&2; exit 1; }
if [ -d "$APP/PlugIns" ] && [ -n "$(ls -A "$APP/PlugIns")" ]; then
  echo "::error::$APP/PlugIns に拡張が入っています。embed-entitlements.sh は拡張に対応していません。拡張ごとのentitlementsを足してください" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")
ent="$WORK/app.entitlements"
sed "s/\$(AppIdentifierPrefix)/${TEAM_ID}./g" "$SRC" > "$ent"
/usr/libexec/PlistBuddy -c "Add :application-identifier string ${TEAM_ID}.${bundle_id}" "$ent" >/dev/null
/usr/libexec/PlistBuddy -c "Add :com.apple.developer.team-identifier string ${TEAM_ID}" "$ent" >/dev/null
if grep -q '\$(' "$ent"; then
  echo "::error::$SRC に展開できない変数が残っています" >&2
  exit 1
fi
codesign --force --sign - --timestamp=none --generate-entitlement-der --entitlements "$ent" "$APP"
echo "仮署名: AIDEios（${bundle_id}）"
