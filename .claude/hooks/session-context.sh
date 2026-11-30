#!/usr/bin/env bash
# SessionStart: names the branch, warns when it is the protected one and counts
# uncommitted changes.
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

readonly SAFE_BRANCH_NAME='^[A-Za-z0-9._/-]{1,80}$'

# Names the branch only when its characters are safe: a fork's author chooses
# it, and it lands in the agent's context.
branch_line() {
  local branch="$1"

  if LC_ALL=C grep -qE -- "$SAFE_BRANCH_NAME" <<<"$branch"; then
    printf '%s' "Branch: ${branch}."
    return 0
  fi

  printf '%s' 'Branch: a name with characters outside the safe set.'
}

protected_branch_note() {
  local branch="$1"

  [[ "$branch" == "$PROTECTED_BRANCH" ]] || return 0
  printf '\n%s' "This is ${PROTECTED_BRANCH}: the user cuts a branch before \
anything changes here."
}

uncommitted_note() {
  local directory="$1"
  local count

  count="$(git -C "$directory" status --porcelain 2>/dev/null \
    | grep -c '' || true)"
  [[ "${count:-0}" -gt 0 ]] || return 0
  printf '\n%s' "${count} uncommitted change(s) in the working tree."
}

main() {
  command -v jq >/dev/null 2>&1 || exit 0

  local input
  local directory
  local branch
  local context

  input="$(cat)"
  directory="$(directory_of "$input")"
  branch="$(current_branch "$directory")"
  [[ -n "$branch" ]] || exit 0

  context="$(branch_line "$branch")"
  context+="$(protected_branch_note "$branch")"
  context+="$(uncommitted_note "$directory")"

  jq -n --arg context "$context" '{
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: $context
    }
  }'
}

main
