#!/usr/bin/env bash
# Publish files to an orphan branch as ONE parentless commit, force-moving the
# ref each run, so the branch never grows history. Made through the GitHub API
# with the workflow's token, so GitHub signs the commit as github-actions.
#   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo scripts/diagram/publish.sh stats file...
set -euo pipefail
branch="$1"; shift
repo="${GITHUB_REPOSITORY:?set GITHUB_REPOSITORY}"

entries="[]"
for f in "$@"; do
  sha=$(base64 < "$f" | tr -d '\n' | jq -Rs '{content: ., encoding: "base64"}' \
    | gh api "repos/$repo/git/blobs" --input - --jq .sha)
  entries=$(jq -c --arg p "$(basename "$f")" --arg s "$sha" \
    '. + [{path: $p, mode: "100644", type: "blob", sha: $s}]' <<<"$entries")
done
tree=$(jq -n --argjson t "$entries" '{tree: $t}' | gh api "repos/$repo/git/trees" --input - --jq .sha)
commit=$(jq -n --arg t "$tree" --arg m "chore(stats): refresh $(date -u +%FT%TZ)" '{message: $m, tree: $t, parents: []}' \
  | gh api "repos/$repo/git/commits" --input - --jq .sha)

if gh api "repos/$repo/git/ref/heads/$branch" >/dev/null 2>&1; then
  gh api -X PATCH "repos/$repo/git/refs/heads/$branch" -f sha="$commit" -F force=true >/dev/null
else
  gh api "repos/$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$commit" >/dev/null
fi
echo "$branch -> $commit"
gh api "repos/$repo/commits/$commit" --jq '"verified=\(.commit.verification.verified) reason=\(.commit.verification.reason)"'
