#!/usr/bin/env bash
# Lands one pull request on main, so that main stays green while several sessions merge at once.
#
#   scripts/land.sh <pr-number>
#
# The script takes a lock that every session shares (the branch land-lock on origin), so only one
# pull request lands at a time. Holding it, the script rebases the pull request onto the current main,
# pushes it, and waits for CI on that exact head commit. If main moved while CI ran, it rebases and
# waits again. It then merges only that head commit (gh --match-head-commit), waits for main's own CI
# run on the merge commit, and releases the lock. A green run on an older base never counts.
#
# Exit codes: 0 landed and main is green; 10 the rebase conflicts (the worktree is kept, resolve the
# conflict there, push the branch, and run the script again); 11 main kept moving; 12 the pull request's
# CI failed; 13 main's CI failed on the merge commit; 2 usage.
set -euo pipefail

PR=${1:?usage: scripts/land.sh <pr-number>}
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
LOCK=land-lock
STALE_SECONDS=${LAND_STALE_SECONDS:-3600}
EMPTY_TREE=$(git hash-object -t tree -w /dev/null)

say() { printf '[land #%s] %s\n' "$PR" "$*" >&2; }

state=$(gh pr view "$PR" --json state -q .state)
[ "$state" = OPEN ] || { say "pull request is $state, not OPEN"; exit 2; }
branch=$(gh pr view "$PR" --json headRefName -q .headRefName)

# Wait for a CI run of the given event on the given commit, then return its conclusion.
ci_on() {
  local sha=$1 event=$2 run=""
  for _ in $(seq 1 90); do
    run=$(gh run list -R "$REPO" --workflow ci --commit "$sha" --event "$event" --json databaseId -q '.[0].databaseId // empty')
    [ -n "$run" ] && break
    sleep 10
  done
  [ -n "$run" ] || { echo missing; return; }
  gh run watch -R "$REPO" "$run" --exit-status >/dev/null 2>&1 || true
  gh run view -R "$REPO" "$run" --json conclusion -q .conclusion
}

take_lock() {
  local c
  c=$(git commit-tree "$EMPTY_TREE" -m "landing #$PR ($branch)")
  until git push -q origin "$c:refs/heads/$LOCK" --force-with-lease="refs/heads/$LOCK:" 2>/dev/null; do
    if git fetch -q origin "$LOCK" 2>/dev/null; then
      local held age
      held=$(git log -1 --format=%s FETCH_HEAD)
      age=$(( $(date +%s) - $(git log -1 --format=%ct FETCH_HEAD) ))
      if [ "$age" -gt "$STALE_SECONDS" ]; then
        say "lock is ${age}s old ($held); taking it over"
        git push -q origin "$c:refs/heads/$LOCK" --force-with-lease="refs/heads/$LOCK:$(git rev-parse FETCH_HEAD)" && return 0
      else
        say "waiting for the lock: $held"
      fi
    fi
    sleep 30
  done
  LOCK_SHA=$c
}

release_lock() {
  [ -n "${LOCK_SHA:-}" ] && git push -q origin --delete "$LOCK" --force-with-lease="refs/heads/$LOCK:$LOCK_SHA" 2>/dev/null || true
}

WT=$(mktemp -d)/land-$PR
KEEP_WT=""
cleanup() {
  release_lock
  if [ -z "$KEEP_WT" ]; then git worktree remove --force "$WT" 2>/dev/null || true; fi
}
trap cleanup EXIT

take_lock
say "holding the lock"
git fetch -q origin main "$branch"
git worktree add -q --detach "$WT" "origin/$branch"

for _ in 1 2 3; do
  git -C "$WT" fetch -q origin main
  base=$(git -C "$WT" rev-parse origin/main)
  if ! git -C "$WT" merge-base --is-ancestor "$base" HEAD; then
    say "rebasing onto main at ${base:0:7}"
    if ! git -C "$WT" rebase -q "$base"; then
      KEEP_WT=1
      say "the rebase conflicts; resolve it in $WT (git rebase --continue), push to $branch, then rerun"
      exit 10
    fi
    git -C "$WT" push -q --force-with-lease="$branch:$(git rev-parse "origin/$branch")" origin "HEAD:refs/heads/$branch"
  fi
  head=$(git -C "$WT" rev-parse HEAD)
  say "waiting for CI on ${head:0:7}"
  result=$(ci_on "$head" pull_request)
  [ "$result" = success ] || { say "CI on ${head:0:7} ended: $result"; exit 12; }
  git -C "$WT" fetch -q origin main
  if [ "$(git -C "$WT" rev-parse origin/main)" != "$base" ]; then
    say "main moved while CI ran; going again"
    continue
  fi
  gh pr merge -R "$REPO" "$PR" --squash --match-head-commit "$head"
  merged=$(gh pr view -R "$REPO" "$PR" --json mergeCommit -q .mergeCommit.oid)
  say "merged as ${merged:0:7}; waiting for main's CI"
  git push -q origin --delete "$branch" 2>/dev/null || true
  result=$(ci_on "$merged" push)
  [ "$result" = success ] || { say "main's CI on ${merged:0:7} ended: $result"; exit 13; }
  say "landed; main is green at ${merged:0:7}"
  exit 0
done
say "main kept moving; giving up after three tries"
exit 11
