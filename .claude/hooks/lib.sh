#!/usr/bin/env bash
# Shared helpers of the guard hooks. Broken input fails open: the hook stays
# silent and the call goes on.

readonly GIT_COMMAND='(^|/)git$'
# Kept after the first command, so the directive covers this line, not the file.
# shellcheck disable=SC2034 # read by the hooks that source this file
readonly PROTECTED_BRANCH='main'
readonly GIT_OPTION_WITH_VALUE='^(-C|-c|--git-dir|--work-tree|--namespace|--config-env)$'
readonly SUBCOMMAND_NAME='^[[:lower:]][[:lower:]-]*$'
readonly COMMAND_PREFIX='^([[:alpha:]_][[:alnum:]_]*=.*|[{]|command|env|exec|time|do|then|elif|else|if|while|until|!|nohup|noglob|nocorrect|sudo|xargs)$'
readonly PREFIX_OPTION_WITH_VALUE='^(-u|-g|-n|-I|-L|-P|-s|-d|-E|-a)$'
readonly NEXT_QUOTE="^([^\"']*)([\"'])(.*)$"
readonly WHITESPACE='[[:space:]]'
readonly QUOTED_TEXT='_quoted_'
readonly AGENT_WORKTREE_ROOT='/\.claude/worktrees/[^/]+$'
# A character that cannot be part of a command name, so one is matched whole.
readonly NAME_EDGE='[^[:alnum:]_.-]'
# Text that may move a command to another directory or repository, or change
# the git configuration it runs with. It is matched in the raw command, quoted
# text included, so it errs towards asking.
readonly CONTEXT_OVERRIDE="(^|${NAME_EDGE})(cd|pushd|popd|chdir)(${NAME_EDGE}|\$)|(^|[[:space:]])(-C|-c|--chdir|--git-dir|--work-tree|--config-env)([=[:space:]]|\$)|GIT_(DIR|WORK_TREE|COMMON_DIR|CONFIG)"
# Characters a shell drops from a word, as in `c''d` or `c\d`.
readonly WORD_QUOTES="'\"\\\\"
# A backslash-newline, which the shell drops to join two lines.
readonly LINE_CONTINUATION=$'\\\n'

# Prints the command of the Bash tool call in the hook input; nothing when it
# has none.
command_of() {
  local input="$1"

  jq -r '.tool_input.command // empty' <<<"$input" 2>/dev/null || true
}

# Prints the directory the hook input runs in, or the project's when it names
# none.
directory_of() {
  local input="$1"
  local directory

  directory="$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null || true)"
  printf '%s\n' "${directory:-${CLAUDE_PROJECT_DIR:-.}}"
}

# Prints the branch checked out in the directory; nothing when it is unknown.
current_branch() {
  local directory="$1"

  git -C "$directory" branch --show-current 2>/dev/null || true
}

# Succeeds when the directory lies in a linked worktree, whose git directory
# differs from the one the repository's worktrees share.
is_linked_worktree() {
  local directory="$1"
  local git_directories

  git_directories="$(git -C "$directory" rev-parse --path-format=absolute \
    --git-dir --git-common-dir 2>/dev/null)" || return 1

  [[ "$(sed -n 1p <<<"$git_directories")" != "$(sed -n 2p <<<"$git_directories")" ]]
}

# Succeeds when the text matches the pattern, read as written or with its
# quotes and backslashes dropped, since `c''d` still runs cd.
either_reading_matches() {
  local pattern="$1"
  local text="$2"

  grep -qE -- "$pattern" <<<"$text" \
    || grep -qE -- "$pattern" <<<"$(tr -d "$WORD_QUOTES" <<<"$text")"
}

# Succeeds when the command text matches the pattern. Its lines are read as
# one, with each line continuation joining them and without, since after an
# escaped backslash a newline still ends the line.
text_matches() {
  local pattern="$1"
  local command="$2"
  local text

  for text in "$command" "${command//"$LINE_CONTINUATION"/}"; do
    either_reading_matches "$pattern" "$(tr '\n' ' ' <<<"$text")" && return 0
  done

  return 1
}

# Succeeds when the command may run in another directory or repository, or
# with another git configuration.
overrides_context() {
  local command="$1"

  text_matches "$CONTEXT_OVERRIDE" "$command"
}

# Prints the physical root of the agent's worktree the command runs in: a
# linked worktree under .claude/worktrees with a branch other than the
# protected one checked out, whose directory and configuration the command
# keeps. Prints nothing otherwise.
agent_worktree_of() {
  local directory="$1"
  local command="$2"
  local branch
  local root

  overrides_context "$command" && return 0
  branch="$(current_branch "$directory")"
  [[ -n "$branch" && "$branch" != "$PROTECTED_BRANCH" ]] || return 0
  root="$(git -C "$directory" rev-parse --show-toplevel 2>/dev/null)" || return 0
  [[ "$root" =~ $AGENT_WORKTREE_ROOT ]] || return 0
  is_linked_worktree "$directory" || return 0

  (cd -P -- "$root" 2>/dev/null && pwd -P) || true
}

# Prints the command with each quoted string that holds whitespace replaced by
# one placeholder word and the other quote characters dropped, so that quoted
# text is never read as options or separators.
unquote() {
  local rest="$1"
  local result=''
  local quote
  local quoted

  while [[ "$rest" =~ $NEXT_QUOTE ]]; do
    result+="${BASH_REMATCH[1]}"
    quote="${BASH_REMATCH[2]}"
    rest="${BASH_REMATCH[3]}"
    [[ "$rest" == *"$quote"* ]] || continue

    quoted="${rest%%"$quote"*}"
    rest="${rest#*"$quote"}"
    if [[ "$quoted" =~ $WHITESPACE ]]; then
      quoted="$QUOTED_TEXT"
    fi
    result+="$quoted"
  done

  printf '%s\n' "$result$rest"
}

# Prints each call of the command on its own line, cut at the shell separators
# and parentheses so that one call's arguments are never read as another's.
split_calls() {
  local command="$1"

  # shellcheck disable=SC2020 # every separator becomes a newline
  unquote "$command" | tr ';&|()\n' '\n\n\n\n\n\n'
}

# Prints each call of the command that runs git, one per line.
git_calls() {
  local command="$1"
  local call

  while IFS= read -r call; do
    if [[ "$(command_name "$call")" =~ $GIT_COMMAND ]]; then
      printf '%s\n' "$call"
    fi
  done < <(split_calls "$command")
}

# Succeeds when one of the git calls of the command matches the pattern.
any_git_call_matches() {
  local command="$1"
  local pattern="$2"

  grep -qE -- "$pattern" <<<"$(git_calls "$command")"
}

# Prints the words of the call one per line.
words_of() {
  local call="$1"

  tr -s '[:space:]' '\n' <<<"$call" | sed '/^$/d'
}

# Prints the word as the command it runs: a leading `\` only skips aliases
# (`\rm` still runs rm), and zsh runs `=rm` as the path of rm.
strip_command_prefix() {
  local word="$1"

  word="${word#\\}"
  printf '%s\n' "${word#=}"
}

# Prints the words of the call from the command it runs on, past the shell
# words, assignments and wrappers such as sudo or xargs, with their options.
command_words() {
  local call="$1"
  local word
  local in_prefix=true
  local value_follows=false

  while IFS= read -r word; do
    if [[ "$in_prefix" == false ]]; then
      printf '%s\n' "$word"
      continue
    fi

    # Stripped first, since a word starting with `=` is never an assignment.
    word="$(strip_command_prefix "$word")"
    if [[ "$value_follows" == true ]]; then
      value_follows=false
    elif [[ "$word" =~ $PREFIX_OPTION_WITH_VALUE ]]; then
      value_follows=true
    elif [[ "$word" =~ $COMMAND_PREFIX || "$word" == -* ]]; then
      continue
    else
      in_prefix=false
      printf '%s\n' "$word"
    fi
  done < <(words_of "$call")
}

# Prints the command the call runs, past its shell words and wrappers.
command_name() {
  local call="$1"

  head -n 1 <<<"$(command_words "$call")"
}

# Prints the words of the call after the first word that matches the pattern,
# one per line; nothing when no word matches.
words_after() {
  local pattern="$1"
  local call="$2"
  local word
  local found=false

  while IFS= read -r word; do
    if [[ "$found" == true ]]; then
      printf '%s\n' "$word"
    elif [[ "$word" =~ $pattern ]]; then
      found=true
    fi
  done < <(words_of "$call")
}

# Prints the words read from stdin that are not options, leaving out the word
# after an option that matches the pattern, since it is that option's value.
drop_options() {
  local option_with_value="$1"
  local word
  local value_follows=false

  while IFS= read -r word; do
    if [[ "$value_follows" == true ]]; then
      value_follows=false
    elif [[ "$word" =~ $option_with_value ]]; then
      value_follows=true
    elif [[ -n "$word" && "$word" != -* ]]; then
      printf '%s\n' "$word"
    fi
  done
}

# Succeeds when one of the words, given one per line, matches the pattern.
has_word() {
  local pattern="$1"
  local words="$2"

  grep -qE -- "$pattern" <<<"$words"
}

# Succeeds when the words, given one per line, are more than one.
has_several_words() {
  local words="$1"

  [[ -n "$(sed -n 2p <<<"$words")" ]]
}

# Prints the subcommand of the git call, then the words after it, one per
# line; nothing when the call names no subcommand.
git_arguments() {
  local call="$1"
  local git_words
  local operands
  local subcommand

  git_words="$(command_words "$call" | tail -n +2)"
  operands="$(drop_options "$GIT_OPTION_WITH_VALUE" <<<"$git_words")"
  subcommand="$(head -n 1 <<<"$operands")"
  [[ "$subcommand" =~ $SUBCOMMAND_NAME ]] || return 0

  printf '%s\n' "$subcommand"
  words_after "^${subcommand}\$" "$git_words"
}

# Prints the subcommand of the git call; nothing when it names none.
git_subcommand() {
  local call="$1"

  head -n 1 <<<"$(git_arguments "$call")"
}

# Prints the words after the subcommand of the git call, one per line.
git_subcommand_words() {
  local call="$1"

  tail -n +2 <<<"$(git_arguments "$call")"
}

# Emits a PreToolUse decision, ask or deny, with its reason, and stops.
decide() {
  local decision="$1"
  local reason="$2"

  jq -n --arg decision "$decision" --arg reason "$reason" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: $decision,
      permissionDecisionReason: $reason
    }
  }'
  exit 0
}
