#!/usr/bin/env bash
# Lands one pull request on main, so that main stays green while several sessions merge at once.
#
#   scripts/land.sh <pr-number>
#
# The script takes a lock that every session shares (the branch land-lock on origin), so only one
# pull request lands at a time. Holding it, the script merges the current main into the pull request's
# branch, pushes it, and waits for CI on that exact head commit. If main moved while CI ran, it merges and
# waits again. It then merges only that head commit (gh --match-head-commit), waits for main's own CI
# run on the merge commit, and releases the lock. A green run on an older base never counts.
#
# Exit codes: 0 landed and main is green; 14 another session took over the lock; 10 the merge of main conflicts (the worktree is kept, resolve the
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
target=$(gh pr view "$PR" --json baseRefName -q .baseRefName)
[ "$target" = main ] || { say "pull request targets $target, not main"; exit 2; }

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

# A fresh lock commit for every push, so the lock's age counts from when it was taken or renewed.
lock_commit() { git commit-tree "$EMPTY_TREE" -m "landing #$PR ($branch)"; }

take_lock() {
  local c fails=0
  c=$(lock_commit)
  until git push -q origin "$c:refs/heads/$LOCK" --force-with-lease="refs/heads/$LOCK:" 2>/dev/null; do
    if git fetch -q origin "$LOCK" 2>/dev/null; then
      fails=0
      local held age
      held=$(git log -1 --format=%s FETCH_HEAD)
      age=$(( $(date +%s) - $(git log -1 --format=%ct FETCH_HEAD) ))
      if [ "$age" -gt "$STALE_SECONDS" ]; then
        say "lock is ${age}s old ($held); taking it over"
        c=$(lock_commit)
        if git push -q origin "$c:refs/heads/$LOCK" --force-with-lease="refs/heads/$LOCK:$(git rev-parse FETCH_HEAD)"; then
          LOCK_SHA=$c
          return 0
        fi
      else
        say "waiting for the lock: $held"
      fi
    else
      fails=$((fails + 1))
      [ "$fails" -lt 10 ] || { say "cannot push or read $LOCK on origin; check access"; exit 2; }
    fi
    sleep 30
    c=$(lock_commit)
  done
  LOCK_SHA=$c
}

# Renew the lock with a fresh commit, and stop if another session took it over.
renew_lock() {
  local c
  c=$(lock_commit)
  git push -q origin "$c:refs/heads/$LOCK" --force-with-lease="refs/heads/$LOCK:$LOCK_SHA" 2>/dev/null \
    || { LOCK_SHA=""; say "lost the lock to another session; stopping"; exit 14; }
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
trap 'exit 130' INT TERM HUP

take_lock
say "holding the lock"
git fetch -q origin main "$branch"
git worktree add -q --detach "$WT" "origin/$branch"

for _ in 1 2 3; do
  renew_lock
  git -C "$WT" fetch -q origin main
  base=$(git -C "$WT" rev-parse origin/main)
  if ! git -C "$WT" merge-base --is-ancestor "$base" HEAD; then
    # A merge, not a rebase: the landing squashes anyway, and a merge meets each conflict once, where a
    # rebase replays every commit of the branch and can meet the same conflict again and again.
    say "merging main at ${base:0:7} into $branch"
    # A stacked pull request already holds its parent's commits, but its parent lands on main as one
    # squash commit, so git sees the same changes twice and reports conflicts. When a commit on main has
    # exactly the tree of a commit in this branch, everything main held up to it is already here: record
    # it as merged without taking its content, so the real merge below starts after it.
    mb=$(git -C "$WT" merge-base HEAD "$base")
    trees=$(git -C "$WT" log --format=%T "$mb..HEAD")
    for c in $(git -C "$WT" rev-list --first-parent "$mb..$base"); do
      if printf '%s\n' "$trees" | grep -qx "$(git -C "$WT" rev-parse "$c^{tree}")"; then
        say "main's ${c:0:7} has the tree of a commit already in $branch; recording it as merged"
        git -C "$WT" merge -q --no-edit -s ours "$c"
        break
      fi
    done
    if ! git -C "$WT" merge -q --no-edit "$base"; then
      KEEP_WT=1
      say "merging main conflicts; resolve it in $WT (git commit), push to $branch, then rerun"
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
  renew_lock
  gh pr merge -R "$REPO" "$PR" --squash --match-head-commit "$head"
  merged=$(gh pr view -R "$REPO" "$PR" --json mergeCommit -q '.mergeCommit.oid // empty')
  [ -n "$merged" ] || { say "merged, but GitHub gave no merge commit; check main's CI by hand"; exit 13; }
  say "merged as ${merged:0:7}; waiting for main's CI"
  git push -q origin --delete "$branch" 2>/dev/null || true
  result=$(ci_on "$merged" push)
  [ "$result" = success ] || { say "main's CI on ${merged:0:7} ended: $result"; exit 13; }
  say "landed; main is green at ${merged:0:7}"
  exit 0
done
say "main kept moving; giving up after three tries"
exit 11
