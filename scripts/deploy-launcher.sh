#!/usr/bin/env bash
# Publish plugins/remote-relay/launcher/ to https://blog.shabi.id/orca/ (pcmid/pcmid.github.io, branch master).
set -euo pipefail
MSG="${1:-Orca remote launcher: update}"
SRC="$(cd "$(dirname "$0")/../plugins/remote-relay/launcher" && pwd)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
gh repo clone pcmid/pcmid.github.io "$TMP/site" -- --depth=1 -q
cd "$TMP/site"
git config user.name pcmid; git config user.email 25559561+pcmid@users.noreply.github.com
rm -rf orca && mkdir -p orca
cp -R "$SRC"/. orca/
rm -f orca/*.d.ts
git add -A orca
git diff --cached --quiet && { echo "nothing to deploy"; exit 0; }
git commit -qm "$MSG" && git push -q origin master && git rev-parse --short HEAD
