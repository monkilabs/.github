#!/bin/bash
# The pre-push hook's half of monkilabs/.github's checked-commit action, which
# says why. Copy it beside the hook as `.githooks/record-pass.sh` and call it
# at the hook's start and end:
#
#   . "$(dirname "$0")/record-pass.sh"
#   read_pushed_refs            # before anything else reads the hook's input
#   …the checks…
#   record_pass "$REMOTE"       # only reached when all of them passed
#
# It never fails the push: without a note, CI runs every check.

CHECKED_COMMIT=""
CHECKED_BRANCHES=""
CHECKED_CLEAN=""

# Git tells a pre-push hook on its input what is pushed, one line each: local
# ref, local commit, remote ref, remote commit. A hook started by hand gets
# none of that, pushes nothing, and so records nothing.
read_pushed_refs() {
  local commit ref
  CHECKED_COMMIT=$(git rev-parse HEAD)
  [ -n "$(git status --porcelain)" ] || CHECKED_CLEAN=1
  [ -t 0 ] && return 0
  # -t: an input that stays open and silent must not hold up the hook.
  while read -r -t 5 _ commit ref _; do
    case "$ref" in
      refs/heads/*) [ "$commit" = "$CHECKED_COMMIT" ] && CHECKED_BRANCHES="$CHECKED_BRANCHES ${ref#refs/heads/}" ;;
    esac
  done
  return 0
}

# The checks ran with what is in node_modules; the runner installs what the
# lockfile says. After a pull without `npm ci` those are two sets of packages,
# and a pass with the old one proves nothing about the commit. npm keeps its own
# record of what it installed, so nothing is installed or downloaded to compare.
# A package that is optional may be missing: it is for another platform.
packages_match_lockfile() {
  [ -f package-lock.json ] || return 0
  node -e '
    const { readFileSync } = require("node:fs");
    const read = (file) => JSON.parse(readFileSync(file, "utf8")).packages;
    const locked = read("package-lock.json"), installed = read("node_modules/.package-lock.json");
    const same = ([at, want]) => {
      if (!at.includes("node_modules/") || want.link) return true;
      const got = installed[at];
      return got ? got.version === want.version && got.integrity === want.integrity : want.optional === true;
    };
    const known = (at) => !at.includes("node_modules/") || at in locked;
    process.exit(Object.entries(locked).every(same) && Object.keys(installed).every(known) ? 0 : 1);
  ' 2>/dev/null
}

record_pass() {
  local remote="$1" branch refs ref
  [ -n "$CHECKED_BRANCHES" ] || return 0
  # The checks read the files on disk, so these must still be the commit's.
  if [ -z "$CHECKED_CLEAN" ] || [ "$(git rev-parse HEAD)" != "$CHECKED_COMMIT" ] || [ -n "$(git status --porcelain)" ]; then
    echo "pre-push: the files are not exactly the commit's, so CI runs these checks again."
    return 0
  fi
  if ! packages_match_lockfile; then
    echo "pre-push: node_modules is not what package-lock.json says, so CI runs these checks again. To save that, run npm ci."
    return 0
  fi
  refs=()
  for branch in $CHECKED_BRANCHES; do refs+=("+$CHECKED_COMMIT:refs/checked/$branch"); done
  # Notes of branches that are gone, deleted in the same push.
  while read -r ref; do
    case " $CHECKED_BRANCHES " in *" $ref "*) ;; *) refs+=(":refs/checked/$ref") ;; esac
  done < <(git ls-remote "$remote" 'refs/checked/*' 'refs/heads/*' 2>/dev/null | awk '
    $2 ~ /^refs\/heads\// { alive[substr($2, 12)] = 1 }
    $2 ~ /^refs\/checked\// { noted[substr($2, 14)] = 1 }
    END { for (name in noted) if (!(name in alive)) print name }')
  if git push --quiet --no-verify "$remote" "${refs[@]}" 2>/dev/null; then
    echo "pre-push: noted for CI that ${CHECKED_COMMIT:0:9} passed."
  else
    echo "pre-push: the note for CI could not be pushed, so CI runs these checks again."
  fi
  return 0
}
