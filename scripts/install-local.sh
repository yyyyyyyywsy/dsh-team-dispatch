#!/usr/bin/env bash
# Install dsh-team-dispatch into a DSH profile.
#
#   bash scripts/install-local.sh [profile-name]     # default: desktop
#   bash scripts/uninstall-local.sh [profile-name]
#
# DSH loads a plugin through the profile it belongs to, so installing means:
# pack this directory into a tarball, pnpm-add it into the profile, and append
# the bundle name to that profile's dsh.profile.bundles list.
set -euo pipefail

PROFILE_NAME="${1:-desktop}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="$HOME/.dsh/profiles/$PROFILE_NAME"

# Node on Windows cannot read MSYS paths (/d/...), so hand it native paths.
winpath () { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }
REPO_WIN="$(winpath "$REPO_ROOT")"

NODE="${DSH_NODE:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node}"
PNPM="${DSH_PNPM:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs}"

if [ ! -x "$NODE" ]; then echo "error: Node not found at $NODE (set DSH_NODE)" >&2; exit 1; fi
if [ ! -f "$PNPM" ]; then echo "error: pnpm not found at $PNPM (set DSH_PNPM)" >&2; exit 1; fi
if [ ! -d "$PROFILE" ]; then echo "error: profile not found: $PROFILE" >&2; exit 1; fi
if [ ! -f "$REPO_ROOT/package.json" ]; then echo "error: package.json missing at $REPO_ROOT" >&2; exit 1; fi

VERSION="$("$NODE" -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version)' "$REPO_ROOT/package.json")"
TARBALL="$PROFILE/dsh-team-dispatch-$VERSION.tgz"

STAMP="$(date +%Y%m%d-%H%M%S)"
for f in package.json cordis.patch.yml pnpm-lock.yaml; do
  [ -f "$PROFILE/$f" ] && cp "$PROFILE/$f" "$PROFILE/$f.bak-$STAMP" && echo "backed up $f → $f.bak-$STAMP"
done

# pnpm pack writes <name>-<version>.tgz into the destination directory.
echo "packing → $TARBALL"
( cd "$REPO_ROOT" && "$NODE" "$PNPM" pack --pack-destination "$PROFILE" --config.confirmModulesPurge=false >/dev/null )

# A previously installed copy must be removed first: the lockfile pins the old
# tarball's integrity, and a rebuilt tarball has different bytes.
if "$NODE" "$PNPM" --dir "$PROFILE" list --depth 0 2>/dev/null | grep -q "dsh-team-dispatch"; then
  echo "removing the previously installed copy"
  "$NODE" "$PNPM" --dir "$PROFILE" remove dsh-team-dispatch --config.confirmModulesPurge=false
fi

"$NODE" "$PNPM" --dir "$PROFILE" add "file:$TARBALL" --config.confirmModulesPurge=false

"$NODE" -e '
  const fs=require("node:fs");
  const p=process.argv[1];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  j.dsh=j.dsh||{}; j.dsh.profile=j.dsh.profile||{};
  const b=j.dsh.profile.bundles=j.dsh.profile.bundles||[];
  if(!b.includes("dsh-team-dispatch")) { b.push("dsh-team-dispatch"); fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n"); console.log("added dsh-team-dispatch to dsh.profile.bundles"); }
' "$(winpath "$PROFILE/package.json")"

echo "installed dsh-team-dispatch@$VERSION into profile \"$PROFILE_NAME\""
echo "restart DeepSeek Harness, then check Settings → Plugins"
