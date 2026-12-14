#!/usr/bin/env bash
# Deploy the packed tarball into the Desktop profile and verify by hash.
#
# Three releases were called "deployed" while the running app served 1.0.17, so
# read this before changing the script.
#
# The profile installs this plugin from a **fixed-filename tarball**:
#
#   "dsh-webchat-bridge-plus": "file:.../dist/dsh-webchat-bridge-plus-1.0.0.tgz"
#
# That name never changes, so `npm run pack` alone does not update what the
# profile will install. Copying a fresh build into node_modules/dsh-webchat-bridge-plus
# looked correct and hash-verified correctly — and was then wiped the next time
# pnpm re-extracted that tarball (which restarting a plugin triggers), putting
# 1.0.17 back. A hash check of node_modules cannot catch this, because the wrong
# thing was the *source of truth*.
#
# So a deploy is now four steps, and none of them is optional:
#   1. overwrite dist/dsh-webchat-bridge-plus-1.0.0.tgz with the fresh build;
#   2. sync the lockfile's integrity hash AND version for that entry;
#   3. unpack the tarball into the profile;
#   4. verify the deployed tree really is this version.
#
# Two smaller traps, both met while writing this:
#  - `cut -d' ' -f1` with no file argument reads STDIN, which in a `while read`
#    loop fed by process substitution is the loop's own input — the loop silently
#    ran once and the script reported "files=1 diff=0". Hashes are taken by
#    parameter expansion now.
#  - a bare `[ -n "$x" ] && echo` as the second-to-last command makes the script's
#    exit status that test, so a clean deploy reported failure. Every check ends in
#    an explicit `if`.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1
VERSION=$(node -p "require('./package.json').version")
TARBALL="dist/dsh-webchat-bridge-plus-${VERSION}.tgz"
INSTALL_TARBALL="dist/dsh-webchat-bridge-plus-1.0.0.tgz"
PROFILE="${2:-$HOME/.dsh/profiles/desktop}"
TARGET="${1:-$PROFILE/node_modules/dsh-webchat-bridge-plus}"

if [ ! -f "$TARBALL" ]; then echo "missing $TARBALL — run npm run pack first" >&2; exit 1; fi

# ---- Step 1: the tarball the profile actually installs from.
cp "$TARBALL" "$INSTALL_TARBALL" || exit 1
packed=$(tar -xzOf "$INSTALL_TARBALL" package/package.json 2>/dev/null | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).version" 2>/dev/null)
if [ "$packed" != "$VERSION" ]; then
  echo "install tarball reports version '$packed', expected '$VERSION'" >&2
  exit 1
fi
echo "install tarball -> $INSTALL_TARBALL ($VERSION)"

# ---- Step 2: the lockfile, so pnpm does not re-fetch the old bytes.
LOCK="$PROFILE/pnpm-lock.yaml"
if [ -f "$LOCK" ]; then
  integrity=$(node -e "const{createHash}=require('crypto');const fs=require('fs');console.log('sha512-'+createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64'))" "$INSTALL_TARBALL")
  key="dsh-webchat-bridge-plus@file:"
  if grep -q "$key" "$LOCK"; then
    cp "$LOCK" "$LOCK.bak-$(date +%Y%m%d-%H%M%S)"
    # Rewrite only this entry: its resolution line and its version line.
    node -e '
      const fs = require("fs")
      const [path, key, integrity, version] = process.argv.slice(1)
      const lines = fs.readFileSync(path, "utf8").split("\n")
      let inEntry = false
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (line.startsWith("  " + key)) { inEntry = true; continue }
        if (inEntry && line.trim() === "") { inEntry = false; continue }
        if (!inEntry) continue
        if (line.includes("integrity: sha512-")) {
          lines[i] = line.replace(/integrity: sha512-[^,]+/, "integrity: " + integrity)
        } else if (/^\s+version: /.test(line)) {
          lines[i] = line.replace(/version: .*/, "version: " + version)
        }
      }
      fs.writeFileSync(path, lines.join("\n"))
    ' "$LOCK" "$key" "$integrity" "$VERSION" || exit 1
    echo "lockfile entry synced ($integrity)"
  fi
fi

STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP="dist/deploy-backup-${STAMP}"
if [ -d "$TARGET" ]; then
  mkdir -p "$BACKUP"
  cp -a "$TARGET" "$BACKUP/dsh-webchat-bridge-plus"
  echo "backed up current deployment to $BACKUP"
fi

STAGE=$(mktemp -d) || exit 1
tar -xzf "$TARBALL" -C "$STAGE" || exit 1

rm -rf "$TARGET"
mkdir -p "$TARGET" || exit 1
cp -a "$STAGE/package/." "$TARGET/" || exit 1

echo "=== hash comparison ==="
diffcount=0
total=0
while read -r rel; do
  total=$((total + 1))
  a=$(sha256sum "$STAGE/package/$rel" </dev/null)
  a=${a%% *}
  b=$(sha256sum "$TARGET/$rel" </dev/null)
  b=${b%% *}
  if [ "$a" != "$b" ]; then echo "DIFF $rel"; diffcount=$((diffcount + 1)); fi
done < <(cd "$STAGE/package" && find . -type f | sed 's|^\./||')

while read -r rel; do
  if [ ! -f "$STAGE/package/$rel" ]; then echo "EXTRA $rel"; diffcount=$((diffcount + 1)); fi
done < <(cd "$TARGET" && find . -type f | sed 's|^\./||')

rm -rf "$STAGE"
echo "files=$total diff=$diffcount"
if [ "$total" -lt 50 ]; then echo "staged tree looks truncated — refusing to call this a deploy" >&2; exit 1; fi
if [ "$diffcount" -ne 0 ]; then echo "deployment is NOT current" >&2; exit 1; fi

# ---- Step 4: the deployed tree must actually BE this version.
#
# This is the check that would have caught three false "deployed" reports. The
# copy verified fine every time; what was wrong was that the profile re-extracted
# the stale install tarball afterwards. Comparing node_modules against the fresh
# tarball cannot see that, so the version is read back from what is now on disk,
# and from the tarball the profile installs from, and both must equal $VERSION.
deployed=$(node -pe "require('$TARGET/package.json').version" 2>/dev/null)
installed=$(tar -xzOf "$INSTALL_TARBALL" package/package.json 2>/dev/null \
  | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).version" 2>/dev/null)
echo "version check: on disk=$deployed install tarball=$installed expected=$VERSION"
if [ "$deployed" != "$VERSION" ]; then echo "deployed tree is $deployed, not $VERSION" >&2; exit 1; fi
if [ "$installed" != "$VERSION" ]; then echo "install tarball is $installed, not $VERSION" >&2; exit 1; fi

echo "deployed dsh-webchat-bridge-plus ${VERSION} -> ${TARGET}"
