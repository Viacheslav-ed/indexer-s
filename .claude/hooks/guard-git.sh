#!/usr/bin/env bash
# PreToolUse(Bash): a second line behind the git rule of CLAUDE.md, which keeps
# the agent to read-only git. It catches what one command shows by itself:
# skipped hooks, a write to main, a rewrite of remote history, a config write.
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

readonly VERIFYING_SUBCOMMAND='^(commit|merge|push|rebase|am|cherry-pick|revert|pull)$'
readonly NO_VERIFY_OPTION='^--no-veri[[:lower:]]*(=.*)?$'
readonly COMMIT_NO_VERIFY_CLUSTER='^-[^-mFCctu]*n'
readonly HOOKS_PATH='[[:space:]]core\.hooks[pP]ath(=|[[:space:]]+[^[:space:]])'
readonly HOOK_SKIPPING_ASSIGNMENT='^(HUSKY=0|GIT_CONFIG_KEY_[0-9]+=core\.hooks[pP]ath|GITLEAKS_CONFIG(_TOML)?=.*|SKIP=([^[:space:]]*,)?gitleaks(,[^[:space:]]*)?)$'
readonly QUOTED_SKIP_ASSIGNMENT="^SKIP=${QUOTED_TEXT}\$"
readonly QUOTED_GITLEAKS_SKIP="SKIP=[\"']([^\"']*[,[:space:]])?gitleaks[[:space:]]*[,\"']"
readonly PROTECTED_TARGET="^(\\+?${PROTECTED_BRANCH}|[^:]*:${PROTECTED_BRANCH}|.*refs/heads/${PROTECTED_BRANCH}|--all|--branches|--mirror)\$"
readonly CURRENT_BRANCH_REFSPEC='^\+?(HEAD|@)$'
readonly FORCE_PUSH='^(--force.*|-[[:alpha:]]*f[[:alpha:]]*|\+.+)$'
readonly PUSH_OPTION_WITH_VALUE='^(-o|--push-option|--repo|--receive-pack|--exec)$'
readonly ONLY_TAGS='^--tags$'
# Options that push more than the named branches, or to another repository.
readonly WIDER_PUSH_OPTION='^(--all|--branches|--mirror|--tags|--follow-tags|--prune|--repo.*)$'
readonly BRANCH_CHANGING_SUBCOMMAND='^(switch|checkout|branch|symbolic-ref|update-ref|worktree|bisect)$'
readonly REBASE_OPTION_WITH_VALUE='^(--onto|-s|--strategy|-X|--strategy-option|-x|--exec)$'
readonly CONFIG_READ='^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$'
readonly CONFIG_READ_SUBCOMMAND='^(get|list)$'
readonly CONFIG_WRITE_SUBCOMMAND='^(set|unset|rename-section|remove-section|edit)$'
readonly CONFIG_WRITE='^(--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|--edit|-e)$'
readonly CONFIG_OPTION_WITH_VALUE='^(-f|--file|--blob|--type|--default)$'
readonly HISTORY_WRITE='[[:space:]](commit|merge|rebase|cherry-pick|revert|am)([[:space:]]|$)'

readonly NO_VERIFY_REASON="Hooks are never skipped or weakened with \
--no-verify, commit -n, core.hooksPath, HUSKY=0, SKIP=gitleaks or \
GITLEAKS_CONFIG (the git rule of CLAUDE.md). Fix what the hook reports instead."
readonly PROTECTED_FORCE_PUSH_REASON="This force-pushes ${PROTECTED_BRANCH} \
and replaces its history on the remote, so commits others rely on may be lost \
(the git rule of CLAUDE.md). Approve only if you want the history of \
${PROTECTED_BRANCH} rewritten."
readonly FORCE_PUSH_REASON="This force-pushes and replaces the branch's \
history on the remote, so commits pushed there that the local branch lacks \
may be lost (the git rule of CLAUDE.md). Approve only if you want that \
history replaced."
readonly PUSH_REASON="This pushes straight to ${PROTECTED_BRANCH}, which \
otherwise changes only through pull requests (the git rule of CLAUDE.md). \
Approve only if you want these commits on ${PROTECTED_BRANCH} without a pull \
request."
readonly CONFIG_REASON="This writes git configuration, which is yours to set \
and changes how later git commands behave (the git rule of CLAUDE.md). \
Approve only if you want this setting changed."
readonly WRITE_REASON="${PROTECTED_BRANCH} is checked out and this command \
writes to its history, where changes otherwise arrive from a branch (the git \
rule of CLAUDE.md). Approve only if you want this change made on \
${PROTECTED_BRANCH} itself."

# Prints the pattern of the assignments that skip the hooks in the command; a
# SKIP list quoted with spaces is unquoted to a placeholder, so its raw text
# decides whether it names gitleaks.
hook_skipping_pattern() {
  local command="$1"

  if grep -qE -- "$QUOTED_GITLEAKS_SKIP" <<<"$command"; then
    printf '%s|%s\n' "$HOOK_SKIPPING_ASSIGNMENT" "$QUOTED_SKIP_ASSIGNMENT"
    return 0
  fi

  printf '%s\n' "$HOOK_SKIPPING_ASSIGNMENT"
}

# Succeeds when the call assigns a variable that skips the hooks, before the
# command it runs or through export; an argument of another command is text.
assigns_hook_skipping() {
  local call="$1"
  local pattern="$2"
  local words

  has_word "$pattern" "$(words_of "$call")" || return 1
  words="$(command_words "$call")"

  [[ "$(head -n 1 <<<"$words")" == export ]] || ! has_word "$pattern" "$words"
}

# Succeeds when the git call skips the hooks with an option of a subcommand
# that runs them; -n means it only for commit, before any option with a value.
skips_hooks() {
  local call="$1"
  local subcommand
  local words

  subcommand="$(git_subcommand "$call")"
  [[ "$subcommand" =~ $VERIFYING_SUBCOMMAND ]] || return 1
  words="$(git_subcommand_words "$call")"

  has_word "$NO_VERIFY_OPTION" "$words" \
    || { [[ "$subcommand" == commit ]] \
      && has_word "$COMMIT_NO_VERIFY_CLUSTER" "$words"; }
}

check_hook_skipping() {
  local command="$1"
  local pattern
  local call

  pattern="$(hook_skipping_pattern "$command")"
  while IFS= read -r call; do
    if assigns_hook_skipping "$call" "$pattern"; then
      decide deny "$NO_VERIFY_REASON"
    fi
  done < <(split_calls "$command")

  if any_git_call_matches "$command" "$HOOKS_PATH"; then
    decide deny "$NO_VERIFY_REASON"
  fi

  while IFS= read -r call; do
    if skips_hooks "$call"; then
      decide deny "$NO_VERIFY_REASON"
    fi
  done < <(git_calls "$command")
}

# Succeeds when the push words name what to push, so the checked-out branch
# does not decide it.
names_refspec() {
  local words="$1"

  has_word "$ONLY_TAGS" "$words" \
    || has_several_words "$(drop_options "$PUSH_OPTION_WITH_VALUE" <<<"$words")"
}

# Succeeds when the push words name the protected branch, or, while it is
# checked out, name HEAD or nothing.
targets_protected_branch() {
  local words="$1"
  local branch="$2"

  has_word "$PROTECTED_TARGET" "$words" && return 0
  [[ "$branch" == "$PROTECTED_BRANCH" ]] || return 1

  has_word "$CURRENT_BRANCH_REFSPEC" "$words" || ! names_refspec "$words"
}

# Prints the branch the refspec pushes to: the part after `:`, or else the
# source itself, where HEAD and @ stand for the checked-out branch.
refspec_destination() {
  local refspec="${1#+}"
  local branch="$2"

  refspec="${refspec#*:}"
  if [[ "$refspec" =~ $CURRENT_BRANCH_REFSPEC ]]; then
    refspec="$branch"
  fi

  printf '%s\n' "${refspec#refs/heads/}"
}

# Prints the remote the branch pushes to by default; nothing when it has none.
push_remote_of() {
  local branch="$1"
  local worktree="$2"

  git -C "$worktree" for-each-ref --format='%(push:remotename)' \
    "refs/heads/$branch" 2>/dev/null || true
}

# Succeeds when the configuration lets a push to the remote that names no
# refspec push one branch: push.default is not matching, and the remote has
# no push refspec or mirror setting.
pushes_one_branch() {
  local remote="$1"
  local worktree="$2"

  [[ "$(git -C "$worktree" config --get push.default)" != matching ]] \
    && [[ -z "$(git -C "$worktree" config --get-all "remote.$remote.push")" ]] \
    && [[ "$(git -C "$worktree" config --bool --get "remote.$remote.mirror")" != true ]]
}

# Succeeds when a push to the branch's push remote that names no refspec
# pushes the branch to the branch of the same name.
pushes_branch_by_default() {
  local branch="$1"
  local remote="$2"
  local worktree="$3"
  local destination

  pushes_one_branch "$remote" "$worktree" || return 1
  destination="$(git -C "$worktree" for-each-ref \
    --format='%(push)' "refs/heads/$branch" 2>/dev/null)"

  [[ "$destination" == "refs/remotes/$remote/$branch" ]]
}

# Succeeds when the push words push nothing but the checked-out branch, to
# the branch of the same name on its push remote. Only where each refspec
# lands counts, so its source may be any commit.
pushes_only_branch() {
  local words="$1"
  local branch="$2"
  local worktree="$3"
  local operands
  local named_remote
  local remote
  local refspec

  has_word "$WIDER_PUSH_OPTION" "$words" && return 1
  operands="$(drop_options "$PUSH_OPTION_WITH_VALUE" <<<"$words")"
  named_remote="$(head -n 1 <<<"$operands")"
  remote="$(push_remote_of "$branch" "$worktree")"
  [[ -n "$remote" && "${named_remote:-$remote}" == "$remote" ]] || return 1
  if ! has_several_words "$operands"; then
    pushes_branch_by_default "$branch" "$remote" "$worktree"
    return
  fi

  while IFS= read -r refspec; do
    [[ "$(refspec_destination "$refspec" "$branch")" == "$branch" ]] || return 1
  done < <(tail -n +2 <<<"$operands")
}

# Succeeds when a git call of the command may check out another branch, so
# that HEAD, read before the command runs, may not be the branch it pushes. A
# rebase with a second operand checks that branch out.
switches_branch() {
  local command="$1"
  local call
  local subcommand
  local operands

  while IFS= read -r call; do
    subcommand="$(git_subcommand "$call")"
    [[ "$subcommand" =~ $BRANCH_CHANGING_SUBCOMMAND ]] && return 0
    [[ "$subcommand" == rebase ]] || continue
    operands="$(git_subcommand_words "$call" \
      | drop_options "$REBASE_OPTION_WITH_VALUE")"
    has_several_words "$operands" && return 0
  done < <(git_calls "$command")

  return 1
}

# Succeeds when the force-push words push only the branch checked out in the
# agent's worktree. The worktree costs several git calls, so only a force-push
# that passes the other checks looks for it.
force_pushes_own_branch() {
  local words="$1"
  local branch="$2"
  local command="$3"
  local directory="$4"
  local worktree

  switches_branch "$command" && return 1
  worktree="$(agent_worktree_of "$directory" "$command")"

  [[ -n "$worktree" ]] && pushes_only_branch "$words" "$branch" "$worktree"
}

check_push() {
  local call="$1"
  local branch="$2"
  local command="$3"
  local directory="$4"
  local words

  [[ "$(git_subcommand "$call")" == push ]] || return 0
  words="$(git_subcommand_words "$call")"

  if has_word "$FORCE_PUSH" "$words"; then
    if targets_protected_branch "$words" "$branch"; then
      decide ask "$PROTECTED_FORCE_PUSH_REASON"
    fi
    if force_pushes_own_branch "$words" "$branch" "$command" "$directory"; then
      return 0
    fi
    decide ask "$FORCE_PUSH_REASON"
  fi

  if targets_protected_branch "$words" "$branch"; then
    decide ask "$PUSH_REASON"
  fi
}

# Succeeds when the config words read a value: through the get or list
# subcommand of newer git, with a read option, or with one name and no option
# that writes.
reads_config() {
  local words="$1"
  local operands
  local first

  operands="$(drop_options "$CONFIG_OPTION_WITH_VALUE" <<<"$words")"
  first="$(head -n 1 <<<"$operands")"
  [[ "$first" =~ $CONFIG_READ_SUBCOMMAND ]] && return 0
  [[ "$first" =~ $CONFIG_WRITE_SUBCOMMAND ]] && return 1

  has_word "$CONFIG_READ" "$words" \
    || { ! has_word "$CONFIG_WRITE" "$words" && ! has_several_words "$operands"; }
}

check_config_write() {
  local call="$1"

  [[ "$(git_subcommand "$call")" == config ]] || return 0

  if ! reads_config "$(git_subcommand_words "$call")"; then
    decide ask "$CONFIG_REASON"
  fi
}

check_write_on_protected_branch() {
  local command="$1"
  local branch="$2"

  [[ "$branch" == "$PROTECTED_BRANCH" ]] || return 0

  if any_git_call_matches "$command" "$HISTORY_WRITE"; then
    decide ask "$WRITE_REASON"
  fi
}

main() {
  command -v jq >/dev/null 2>&1 || exit 0

  local input
  local command
  local directory
  local branch
  local call

  input="$(cat)"
  command="$(command_of "$input")"
  [[ -n "$command" ]] || exit 0
  directory="$(directory_of "$input")"
  branch="$(current_branch "$directory")"

  check_hook_skipping "$command"

  while IFS= read -r call; do
    check_push "$call" "$branch" "$command" "$directory"
    check_config_write "$call"
  done < <(git_calls "$command")

  check_write_on_protected_branch "$command" "$branch"
}

main
