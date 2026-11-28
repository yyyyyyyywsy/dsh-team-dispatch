#!/usr/bin/env bash
# Remove dsh-team-dispatch from a DSH profile.
#
#   bash scripts/uninstall-local.sh [profile-name]     # default: desktop
set -euo pipefail

PROFILE_NAME="${1:-desktop}"
PROFILE="$HOME/.dsh/profiles/$PROFILE_NAME"

winpath () { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

NODE="${DSH_NODE:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node}"
PNPM="${DSH_PNPM:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs}"

[ -d "$PROFILE" ] || { echo "error: profile not found: $PROFILE" >&2; exit 1; }

"$NODE" "$PNPM" --dir "$PROFILE" remove dsh-team-dispatch --config.confirmModulesPurge=false || true

"$NODE" -e '
  const fs=require("node:fs");
  const p=process.argv[1];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  const b=(j.dsh&&j.dsh.profile&&j.dsh.profile.bundles)||[];
  const next=b.filter(x=>x!=="dsh-team-dispatch");
  if(next.length!==b.length){ j.dsh.profile.bundles=next; fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n"); console.log("removed from dsh.profile.bundles"); }
' "$(winpath "$PROFILE/package.json")"

rm -f "$PROFILE"/dsh-team-dispatch-*.tgz
echo "uninstalled dsh-team-dispatch from profile \"$PROFILE_NAME\""
