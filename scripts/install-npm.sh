#!/usr/bin/env bash
# Install dsh-team-dispatch into a DSH profile from the npm registry.
#
#   bash scripts/install-npm.sh [profile-name] [version]   # default: desktop, latest
#   bash scripts/uninstall-local.sh [profile-name]
#
# DSH loads a plugin through the profile it belongs to, so installing means:
# pnpm-add the published package into the profile, and append the bundle name
# to that profile dsh.profile.bundles list. Skipping the second step leaves the
# package in node_modules but invisible to Settings -> Plugins.
set -euo pipefail

PROFILE_NAME="${1:-desktop}"
VERSION="${2:-}"
PROFILE="$HOME/.dsh/profiles/$PROFILE_NAME"

winpath () { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

NODE="${DSH_NODE:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node}"
PNPM="${DSH_PNPM:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs}"

if [ ! -x "$NODE" ]; then echo "error: Node not found at $NODE (set DSH_NODE)" >&2; exit 1; fi
if [ ! -f "$PNPM" ]; then echo "error: pnpm not found at $PNPM (set DSH_PNPM)" >&2; exit 1; fi
if [ ! -d "$PROFILE" ]; then echo "error: profile not found: $PROFILE" >&2; exit 1; fi

if [ -z "$VERSION" ]; then
  SPEC="dsh-team-dispatch"
else
  SPEC="dsh-team-dispatch@$VERSION"
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
for f in package.json cordis.patch.yml pnpm-lock.yaml; do
  [ -f "$PROFILE/$f" ] && cp "$PROFILE/$f" "$PROFILE/$f.bak-$STAMP" && echo "backed up $f -> $f.bak-$STAMP"
done

echo "installing $SPEC"
"$NODE" "$PNPM" --dir "$PROFILE" add "$SPEC" --config.confirmModulesPurge=false

"$NODE" -e '
  const fs=require("node:fs");
  const p=process.argv[1];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  j.dsh=j.dsh||{}; j.dsh.profile=j.dsh.profile||{};
  const b=j.dsh.profile.bundles=j.dsh.profile.bundles||[];
  if(!b.includes("dsh-team-dispatch")) { b.push("dsh-team-dispatch"); fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n"); console.log("added dsh-team-dispatch to dsh.profile.bundles"); }
' "$(winpath "$PROFILE/package.json")"

INSTALLED="$("$NODE" -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version)' "$PROFILE/node_modules/dsh-team-dispatch/package.json")"
echo "installed dsh-team-dispatch@$INSTALLED into profile \"$PROFILE_NAME\""
echo "restart DeepSeek Harness, then check Settings -> Plugins"
