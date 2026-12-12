#!/usr/bin/env bash
# Maintainer helper: regenerate studio/patches and studio/overlay from a patched upstream worktree.
#   usage: studio/scripts/export-from-worktree.sh <path-to-upstream-worktree>
# The worktree is a checkout of the pinned upstream commit (studio/UPSTREAM_SHA) with the edits made.
# Modified upstream files become patches (git diff); new files are copied to the overlay.
set -euo pipefail

wt="${1:?path to the patched upstream worktree}"
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$wt"

patches="$here/patches"
overlay="$here/overlay"
rm -rf "$patches" "$overlay"
mkdir -p "$patches" "$overlay"

# one patch per concern; keep each small so an upstream rebase conflicts in one place
git diff --no-color -- \
  apps/studio/lib/api/apiWrapper.ts \
  apps/studio/lib/api/self-hosted/query.ts \
  apps/studio/lib/api/self-hosted/api-keys.ts \
  apps/studio/lib/api/self-hosted-admin.ts > "$patches/0001-multibase-project-context.patch"

git diff --no-color -- 'apps/studio/routes/api/platform' > "$patches/0002-multibase-platform-routes.patch"

git diff --no-color -- \
  apps/studio/routes/index.tsx \
  apps/studio/redirects.shared.ts \
  apps/studio/components/interfaces/App/RouteValidationWrapper.tsx \
  apps/studio/components/layouts/DefaultLayout.tsx \
  apps/studio/components/layouts/AccountLayout/AccountLayout.tsx \
  apps/studio/components/layouts/Navigation/LayoutHeader/HomeIcon.tsx \
  'apps/studio/routes/project/$ref/index.tsx' > "$patches/0003-multibase-navigation.patch"

git diff --no-color -- \
  apps/studio/lib/api/self-hosted/generate-types.ts \
  apps/studio/routes/api/ai/code/complete.ts \
  apps/studio/routes/api/ai/sql/generate-v4.ts \
  apps/studio/routes/api/mcp/index.ts > "$patches/0004-multibase-typegen-ai-mcp.patch"

# Invite / magic link / OTP / recover: target the selected project (its URL + service key, through the gateway) instead of SUPABASE_URL / SUPABASE_SERVICE_KEY
git diff --no-color -- apps/studio/lib/api/self-hosted/auth-senders.ts > "$patches/0005-multibase-auth-senders.patch"

# new files (overlay): everything untracked
git ls-files --others --exclude-standard | while IFS= read -r f; do
  mkdir -p "$overlay/$(dirname "$f")"
  cp "$f" "$overlay/$f"
done

# anything modified but not in a patch above would be lost: fail loudly
covered="$(cat "$patches"/*.patch | grep -c '^diff --git' || true)"
modified="$(git diff --name-only | wc -l)"
[ "$covered" = "$modified" ] || { echo "patch count $covered != modified files $modified" >&2; exit 1; }
echo "exported $covered modified files into patches, $(git ls-files --others --exclude-standard | wc -l) new files into overlay"
