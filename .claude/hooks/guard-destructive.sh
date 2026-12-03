#!/usr/bin/env bash
# PreToolUse(Bash): asks before a command that destroys files, uncommitted
# changes, a branch or a stash, since no commit holds that work to bring back.
# In the agent's worktree the files and changes there are its own to drop.
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

readonly RM_WORD='(^|/)rm$'
# Where text may hold an rm command word, as in `/bin/rm`, `\rm` or `$(rm`.
readonly RM_IN_TEXT='(^|[^[:alnum:]_-])rm([^[:alnum:]_.-]|$)'
readonly XARGS_WORD='(^|/)xargs$'
readonly FIND_EXEC='^-(exec|execdir|ok|okdir)$'
readonly RECURSIVE_OPTION='^(-[[:alnum:]]*[rR][[:alnum:]]*|--recursive)$'
readonly OPTION='^-'
readonly OPTION_WITH_REFERENCE='^-.*[$]'
# The worktree's link to the repository and its guards, by first entry.
readonly WORKTREE_KEPT_ENTRY='^(\.|\.git|\.claude)$'
# Text that may run a call that creates or moves a path, such as a symlink in
# place of a folder, as a command or as a later word after `git` or `gh`.
readonly LATER_WORD="${NAME_EDGE}(.*${NAME_EDGE})?"
readonly PATH_MOVING_COMMAND='ln|mv|cp|rsync|tar|gtar|bsdtar|gnutar|unzip|7z|7za|7zz|unrar|ditto|cpio|bsdcpio|pax|install|ginstall|gln|gmv|gcp|rename|patch'
readonly PATH_MOVING_GIT_CALL="git${LATER_WORD}(checkout|checkout-index|switch|restore|reset|stash|merge|pull|rebase|cherry-pick|revert|am|apply|read-tree|sparse-checkout|submodule|subtree|filter-branch|clone|worktree|bisect)"
readonly PATH_MOVING_GH_CALL="gh${LATER_WORD}(checkout|co|sync|clone)"
readonly PATH_MOVING_TEXT="(^|${NAME_EDGE})(${PATH_MOVING_COMMAND}|${PATH_MOVING_GIT_CALL}|${PATH_MOVING_GH_CALL})(${NAME_EDGE}|\$)"
readonly DISPOSABLE_PATH='(^|/)(dist|build|coverage|node_modules|\.cache|test-results|__pycache__)(/|$)|\.tsbuildinfo$|^(/private)?/tmp/|^/var/folders/'
readonly FORCE_OPTION='^(--force|-[[:alpha:]]*f[[:alpha:]]*)$'
readonly PATHS_SEPARATOR='^--$'
readonly CHECKOUT_OPTION_WITH_VALUE='^(-b|-B|--orphan|--conflict)$'
readonly LOCKFILE='(^|/)pnpm-lock\.yaml$'
readonly DISCARD_CHANGES='^--discard-changes$'
readonly BRANCH_SWITCH='^(checkout|switch)$'
readonly BRANCH_RESET_OPTION='^(-[[:alpha:]]*[BC][[:alpha:]]*|--force-create)$'
readonly STAGED_OPTION='^(--staged|-[[:alpha:]]*S[[:alpha:]]*)$'
readonly WORKTREE_OPTION='^(--worktree|-[[:alpha:]]*W[[:alpha:]]*)$'
readonly DELETE_OPTION='^(--delete|-[[:alpha:]]*d[[:alpha:]]*)$'
readonly FORCE_DELETE_OPTION='^-[[:alpha:]]*D[[:alpha:]]*$'
readonly HARD_RESET='^--hard$'
readonly STASH_DISCARD='^(drop|clear)$'
readonly VARIABLE_NAME='[[:alpha:]_][[:alnum:]_]*'
# `@`, `+`, `,` and `%` expand nothing without a parenthesis or brace.
readonly PLAIN_VALUE='[[:alnum:]/._@+,%-]+'
readonly ASSIGNMENT_WORD="${VARIABLE_NAME}=(${PLAIN_VALUE}|'${PLAIN_VALUE}'|\"${PLAIN_VALUE}\")"
readonly STATEMENT_END="[[:blank:]]*(;|&&|"$'\n'")"
readonly ASSIGNMENT_STATEMENT="^[[:space:]]*(export[[:blank:]]+)?${ASSIGNMENT_WORD}([[:blank:]]+${ASSIGNMENT_WORD})*${STATEMENT_END}"
readonly VARIABLE_REFERENCE="^([^\$]*)[\$]([{](${VARIABLE_NAME})[}]|(${VARIABLE_NAME}))(.*)\$"
readonly REFERENCE="[\$]${VARIABLE_NAME}|[\$][{]${VARIABLE_NAME}[}]"
readonly EXPANDING_TEXT="(${PLAIN_VALUE}|${REFERENCE})+"
# Plain text and references, bare or in double quotes, or plain text in single
# quotes, where `$` is literal. Any other character, such as `\`, a brace, a
# glob or `:`, could make bash or zsh delete more than the text shows.
readonly WORD_SEGMENTS="'${PLAIN_VALUE}'|\"${EXPANDING_TEXT}\"|${EXPANDING_TEXT}"
readonly WORD_SEGMENT="^(${WORD_SEGMENTS})"
readonly PLAIN_ARGUMENT="^(${WORD_SEGMENTS})+\$"
readonly SINGLE_QUOTED="^'(.*)'\$"
readonly DOUBLE_QUOTED="^\"(.*)\"\$"
readonly CALL_OPENER='^([[:blank:]]|[({!]|(if|then|else|elif|while|until|do|time)[[:blank:]])+'
# Where a call may start inside raw text, as `sh -c 'rm -rf x'` or `$(rm x)`.
readonly CALL_START=$'[(){}`\'"!]'
readonly CALL_CLOSER='([[:blank:])]|[[:blank:]][}])+$'
readonly UNRESOLVED='[$`]'
# Lower-case names whose assignment does not hold, since bash or zsh set them,
# tie them to another name, load them from a module or change the value given.
readonly SHELL_SET_NAME="^(_|argc|argv|cdpath|columns|coproc|dirstack|egid|\
errno|euid|fignore|fpath|gid|groups|histchars|histcmd|hostname|lineno|lines|\
mailpath|manpath|match|mbegin|mend|module_path|oldpwd|optarg|optind|\
path|pipestatus|ppid|prompt[1-4]?|ps[1-4]|psvar|pwd|random|reply|rprompt2?|\
rps[12]|seconds|shlvl|srandom|status|ttyidle|uid|username|watch|aliases|\
builtins|commands|galiases|history|historywords|jobdirs|jobstates|jobtexts|\
mapfile|modules|nameddirs|options|parameters|patchars|reswords|saliases|\
userdirs|usergroups|signals|shellopts|keyboard_hack|histsize|savehist|tmout|\
keytimeout|listmax|mailcheck|period|logcheck|\
(bash|zsh|epoch|func|dis_|try_block_)[[:alnum:]_]*)\$"
# Calls that run code the hook cannot read, or a wrapper that may hide one.
readonly CODE_LOADER='^(source|[.]|eval|builtin|trap|emulate)$'
readonly NAME_SETTER='^(export|declare|typeset|local|readonly|unset|read|getopts|mapfile|readarray)$'
readonly PRINTF_TO_VARIABLE='^-v'

readonly RM_REASON="The hook could not confirm that this recursive rm deletes \
only build output or temp folders. Approve only if you want it deleted."
readonly GIT_REASON="This git command drops work no commit holds: uncommitted \
changes, an unmerged branch or a stash. Approve only if you want to drop it."

# A path with a variable left in it could name anything, so it is never
# disposable.
is_disposable() {
  local path="$1"

  [[ "$path" != *..* && ! "$path" =~ $UNRESOLVED ]] \
    && grep -qE -- "$DISPOSABLE_PATH" <<<"$path"
}

# Prints the path with the folder it is resolved from read physically, so that
# no symlink on the way leads out: its parent, or the target itself with a
# trailing slash, as rm then follows a symlink at it. Prints nothing when that
# folder does not exist yet, since the command may make it a symlink first.
physical_path() {
  local path
  local folder
  local name=''
  local physical_folder

  path="$(tr -s '/' <<<"$1")"
  folder="${path%/}"
  if [[ "$path" != */ ]]; then
    name="/${folder##*/}"
    folder="${folder%/*}"
  fi
  physical_folder="$(cd -P -- "${folder:-/}" 2>/dev/null && pwd -P)" || return 0

  printf '%s%s\n' "$physical_folder" "$name"
}

# Succeeds when the physical path lies below the worktree's root and outside
# its kept entries, compared in lower case for a case-insensitive disk; never
# for an empty path.
is_in_worktree() {
  local path="$1"
  local worktree="$2"
  local entry

  [[ "$path" == "$worktree"/?* ]] || return 1
  entry="${path#"$worktree"/}"
  entry="$(tr '[:upper:]' '[:lower:]' <<<"${entry%%/*}")"

  [[ ! "$entry" =~ $WORKTREE_KEPT_ENTRY ]]
}

# Succeeds when the path, read from the directory the command runs in, lies in
# the agent's worktree; never without one, or with `..` or a variable left in.
is_worktree_target() {
  local path="$1"
  local directory="$2"
  local worktree="$3"

  [[ -n "$worktree" && -n "$path" && "$path" != *..* ]] || return 1
  [[ ! "$path" =~ $UNRESOLVED ]] || return 1
  [[ "$path" == /* ]] || path="$directory/$path"

  is_in_worktree "$(physical_path "$path")" "$worktree"
}

# Prints the assignment-only statements the command starts with, such as
# `S=/tmp/x;` or `export A=/tmp/a B=dist &&`, up to the first other statement;
# only these surely run, in order, before what follows.
leading_run() {
  local command="$1"
  local rest="$command"
  local run=''

  while [[ "$rest" =~ $ASSIGNMENT_STATEMENT ]]; do
    run+="${BASH_REMATCH[0]}"
    rest="${rest#"${BASH_REMATCH[0]}"}"
  done

  printf '%s' "$run"
}

# Prints NAME=VALUE, quotes dropped, for each variable the leading run
# assigns, with the last value it gives the name.
run_assignments() {
  local run="$1"

  words_of "$(tr ';&' '  ' <<<"$run")" \
    | grep -F -- '=' \
    | sed -E "s/=[\"']?([^\"']*)[\"']?\$/=\1/" \
    | awk -F= '{ last[$1] = $0 } END { for (name in last) print last[name] }'
}

# Succeeds when the text names the variable other than by a $NAME or ${NAME}
# reference, as an assignment, `unset`, `read` or a `for` loop does.
names_variable() {
  local name="$1"
  local text="$2"
  local without_references

  without_references="$(sed -E -e "s/[$][{]${name}[}]/ /g" \
    -e "s/[$]${name}/ /g" <<<"$text")"
  grep -qE -- "(^|[^[:alnum:]_])${name}([^[:alnum:]_]|\$)" \
    <<<"$without_references"
}

# Succeeds when the shell sets the variable itself, in any letter case, since
# zsh ties lower-case arrays to upper-case scalars such as path and PATH.
is_shell_set() {
  local name="$1"

  [[ "$(tr '[:upper:]' '[:lower:]' <<<"$name")" =~ $SHELL_SET_NAME ]]
}

# Succeeds when one of the assignments, NAME=VALUE one per line, sets a name
# the shell sets itself. Such an assignment may fail and end an `&&` list
# before the later assignments run.
sets_shell_set_name() {
  local assignments="$1"
  local assignment

  while IFS= read -r assignment; do
    is_shell_set "${assignment%%=*}" && return 0
  done <<<"$assignments"

  return 1
}

# Succeeds when the call sets a variable whose name it computes, as
# `declare "$T=x"` or `printf -v $V` do, so the name may be any. Quoted text
# with a blank counts too: the unquoted call shows it as a placeholder, which
# may hide a `$`.
sets_computed_name() {
  local call="$1"
  local words
  local name

  [[ "$call" =~ $UNRESOLVED || "$call" == *"$QUOTED_TEXT"* ]] || return 1
  words="$(command_words "$call")"
  name="$(head -n 1 <<<"$words")"

  [[ "$name" =~ $NAME_SETTER ]] \
    || { [[ "$name" == printf ]] && has_word "$PRINTF_TO_VARIABLE" "$words"; }
}

# Succeeds when a call of the text runs code that could set any variable.
loads_code() {
  local text="$1"
  local call

  while IFS= read -r call; do
    [[ "$(command_name "$call")" =~ $CODE_LOADER ]] && return 0
    sets_computed_name "$call" && return 0
  done < <(split_calls "$text")

  return 1
}

# Succeeds when the rest of the command may change the variable: it names it,
# or an assigned value holds its name for an indirect one (`V=S; printf -v $V`).
is_touched() {
  local name="$1"
  local rest="$2"
  local values="$3"

  names_variable "$name" "$rest" || grep -qxF -- "$name" <<<"$values"
}

# Prints NAME=VALUE for each variable the leading run assigns and the rest of
# the command only reads. Prints nothing when the command touches IFS, which
# changes how every reference splits, holds a heredoc, which may run in another
# shell, loads code or sets a name the shell sets.
expandable_assignments() {
  local command="$1"
  local run
  local rest
  local assignments
  local values
  local assignment
  local name

  [[ "$command" != *IFS* && "$command" != *'<<'* ]] || return 0
  run="$(leading_run "$command")"
  [[ -n "$run" ]] || return 0

  rest="${command#"$run"}"
  loads_code "$rest" && return 0
  assignments="$(run_assignments "$run")"
  sets_shell_set_name "$assignments" && return 0
  # shellcheck disable=SC2001 # cuts every line, which ${//} cannot anchor
  values="$(sed 's/^[^=]*=//' <<<"$assignments")"
  while IFS= read -r assignment; do
    name="${assignment%%=*}"
    if ! is_touched "$name" "$rest" "$values"; then
      printf '%s\n' "$assignment"
    fi
  done <<<"$assignments"
}

# Prints the value the assignments give the variable; nothing when they give
# it none.
assigned_value() {
  local name="$1"
  local assignments="$2"

  sed -n "s/^${name}=//p" <<<"$assignments"
}

# Prints the target with each $NAME or ${NAME} the assignments give a value
# replaced by it; any other reference stays as written.
expand_target() {
  local target="$1"
  local assignments="$2"
  local rest="$target"
  local expanded=''
  local before
  local reference
  local name
  local value

  while [[ "$rest" =~ $VARIABLE_REFERENCE ]]; do
    before="${BASH_REMATCH[1]}"
    reference="\$${BASH_REMATCH[2]}"
    name="${BASH_REMATCH[3]}${BASH_REMATCH[4]}"
    rest="${BASH_REMATCH[5]}"
    value="$(assigned_value "$name" "$assignments")"
    expanded+="$before${value:-$reference}"
  done

  printf '%s\n' "$expanded$rest"
}

# Prints the text one segment of a target word names: the quotes around it
# dropped and, unless they are single quotes, its references replaced.
segment_path() {
  local segment="$1"
  local assignments="$2"

  if [[ "$segment" =~ $SINGLE_QUOTED ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  elif [[ "$segment" =~ $DOUBLE_QUOTED ]]; then
    expand_target "${BASH_REMATCH[1]}" "$assignments"
  else
    expand_target "$segment" "$assignments"
  fi
}

# Prints the path the target word names, read segment by segment, so that in
# `"$S"_x` the reference ends at the quote; nothing for a word it cannot read.
target_path() {
  local rest="$1"
  local assignments="$2"
  local path=''
  local segment

  while [[ "$rest" =~ $WORD_SEGMENT ]]; do
    segment="${BASH_REMATCH[0]}"
    rest="${rest#"$segment"}"
    path+="$(segment_path "$segment" "$assignments")"
  done

  [[ -n "$rest" ]] || printf '%s\n' "$path"
}

# Succeeds when the rm words name a target that is neither disposable nor in
# the agent's worktree, or none, as when xargs passes the targets from its
# input.
removes_kept_path() {
  local words="$1"
  local assignments="$2"
  local directory="$3"
  local worktree="$4"
  local targets
  local target
  local path

  targets="$(grep -vE -- "$OPTION" <<<"$words" || true)"
  [[ -n "$targets" ]] || return 0

  while IFS= read -r target; do
    path="$(target_path "$target" "$assignments")"
    is_disposable "$path" \
      || is_worktree_target "$path" "$directory" "$worktree" \
      || return 0
  done <<<"$targets"

  return 1
}

# Succeeds when the call runs its rm through xargs, which adds targets from
# its input to the written ones.
runs_through_xargs() {
  local call="$1"
  local word

  while IFS= read -r word; do
    word="$(strip_command_prefix "$word")"
    [[ "$word" =~ $RM_WORD ]] && return 1
    [[ "$word" =~ $XARGS_WORD ]] && return 0
  done < <(words_of "$call")

  return 1
}

# Prints the arguments of the rm the call runs, itself or through find -exec;
# nothing when it runs none, as with `git rm` or `echo rm`. Through xargs it
# prints only the options, as the written targets are not all it deletes.
rm_arguments() {
  local call="$1"
  local words
  local arguments

  words="$(command_words "$call")"
  [[ "$(head -n 1 <<<"$words")" =~ $RM_WORD ]] \
    || words="$(command_words "$(words_after "$FIND_EXEC" "$call")")"
  [[ "$(head -n 1 <<<"$words")" =~ $RM_WORD ]] || return 0

  arguments="$(tail -n +2 <<<"$words")"
  if runs_through_xargs "$call"; then
    arguments="$(grep -E -- "$OPTION" <<<"$arguments" || true)"
  fi
  printf '%s\n' "$arguments"
}

# Prints the arguments of the rm the call runs on one line, if the rm is
# recursive.
recursive_arguments_of() {
  local call="$1"
  local words

  words="$(rm_arguments "$call")"
  if has_word "$RECURSIVE_OPTION" "$words"; then
    printf '%s\n' "$(tr '\n' ' ' <<<"$words")"
  fi
}

# Prints the arguments of each recursive rm the calls run, one rm per line.
recursive_rm_arguments() {
  local calls="$1"
  local call

  while IFS= read -r call; do
    [[ "$call" == *rm* ]] || continue
    recursive_arguments_of "$call"
  done <<<"$calls"
}

# Prints the segment without the `(`, `{`, `!` or reserved word before its
# command and the `)` or `}` after it.
bare_call() {
  local segment="$1"

  [[ "$segment" =~ $CALL_OPENER ]] && segment="${segment#"${BASH_REMATCH[0]}"}"
  [[ "$segment" =~ $CALL_CLOSER ]] && segment="${segment%"${BASH_REMATCH[0]}"}"
  printf '%s\n' "$segment"
}

# Prints the raw command cut only at `;`, `&`, `|` and newlines, one segment per
# line, so a call keeps every character the shell reads in it; `&>` turns into
# `>` first, as the words after it are still the call's.
raw_segments() {
  local command="$1"

  # shellcheck disable=SC2020 # every separator becomes a newline
  tr ';&|' '\n\n\n' <<<"${command//&>/>}"
}

# Prints each call of the raw command that runs a recursive rm.
raw_rm_calls() {
  local command="$1"
  local segment
  local call

  while IFS= read -r segment; do
    [[ "$segment" =~ $RM_IN_TEXT ]] || continue
    call="$(bare_call "$segment")"
    if [[ -n "$(recursive_arguments_of "$call")" ]]; then
      printf '%s\n' "$call"
    fi
  done < <(raw_segments "$command")
}

# Prints how many recursive rm calls start in the raw segment, at its start or
# after a quote, parenthesis, brace, `!` or backtick. Each takes the rest of the
# segment, those characters blanked, as its words.
segment_rm_count() {
  local rest="$1"
  local count=0
  local piece

  while [[ -n "$rest" ]]; do
    # shellcheck disable=SC2295 # CALL_START is a bracket pattern
    piece="${rest%%$CALL_START*}"
    if [[ "$piece" =~ $RM_IN_TEXT &&
      -n "$(recursive_arguments_of "${rest//$CALL_START/ }")" ]]; then
      count=$((count + 1))
    fi
    rest="${rest:${#piece}+1}"
  done

  printf '%s\n' "$count"
}

# Succeeds when the raw text starts more recursive rm calls than the raw cut
# reads, as quoted text, `$(...)` or a function body may hold.
has_unread_rm() {
  local command="$1"
  local raw_calls="$2"
  local text_count=0
  local read_count=0
  local segment

  while IFS= read -r segment; do
    [[ "$segment" =~ $RM_IN_TEXT ]] || continue
    text_count=$((text_count + $(segment_rm_count "$segment")))
  done < <(raw_segments "$command")

  [[ -z "$raw_calls" ]] || read_count="$(wc -l <<<"$raw_calls")"
  ((text_count > read_count))
}

# Succeeds when the raw segment has an xargs word with an rm word and then a
# recursive option after it. An xargs option command_words does not know, such
# as `--max-procs 4` or BSD `-J %`, makes its value the command.
xargs_runs_recursive_rm() {
  local segment="$1"
  local word
  local after_xargs=false
  local after_rm=false

  while IFS= read -r word; do
    word="$(strip_command_prefix "$word")"
    if [[ "$after_rm" == true && "$word" =~ $RECURSIVE_OPTION ]]; then
      return 0
    elif [[ "$after_xargs" == true && "$word" =~ $RM_WORD ]]; then
      after_rm=true
    elif [[ "$word" =~ $XARGS_WORD ]]; then
      after_xargs=true
    fi
  done < <(words_of "$segment")

  return 1
}

# Succeeds when a raw segment of the command runs a recursive rm through
# xargs, whatever options xargs takes.
has_xargs_rm() {
  local command="$1"
  local segment

  while IFS= read -r segment; do
    [[ "$segment" == *xargs* && "$segment" =~ $RM_IN_TEXT ]] || continue
    xargs_runs_recursive_rm "$segment" && return 0
  done < <(raw_segments "$command")

  return 1
}

# Succeeds when each of the arguments, given one per line, is a plain word.
are_plain() {
  local arguments="$1"
  local argument

  while IFS= read -r argument; do
    [[ "$argument" =~ $PLAIN_ARGUMENT ]] || return 1
  done <<<"$arguments"

  return 0
}

# Succeeds when the rm of the raw call has only plain words in its arguments,
# no reference in an option word, which may expand into a target, and deletes
# only disposable targets or ones in the agent's worktree. Through xargs it
# never clears, since rm_arguments then keeps no target.
clears_rm() {
  local call="$1"
  local assignments="$2"
  local directory="$3"
  local worktree="$4"
  local arguments

  arguments="$(rm_arguments "$call")"
  are_plain "$arguments" \
    && ! has_word "$OPTION_WITH_REFERENCE" "$arguments" \
    && ! removes_kept_path "$arguments" "$assignments" "$directory" "$worktree"
}

# Succeeds when the command text may run a call that creates or moves a path,
# in quoted text another shell runs, backticks or `find -exec` too, so a folder
# the hook resolves before the command runs may lead elsewhere by the rm. The
# text is read in lower case, since a case-insensitive disk runs `LN` as ln.
may_move_paths() {
  local command="$1"

  text_matches "$PATH_MOVING_TEXT" "$(tr '[:upper:]' '[:lower:]' <<<"$command")"
}

# Succeeds when each of the raw rm calls clears, with the values the command
# gives its variables. The agent's worktree costs several git calls, so it is
# found only when there is an rm to clear and no call that may move a path.
clears_all() {
  local calls="$1"
  local command="$2"
  local directory="$3"
  local assignments
  local worktree=''
  local call

  [[ -n "$calls" ]] || return 0
  assignments="$(expandable_assignments "$command")"
  if ! may_move_paths "$command"; then
    worktree="$(agent_worktree_of "$directory" "$command")"
  fi
  while IFS= read -r call; do
    clears_rm "$call" "$assignments" "$directory" "$worktree" || return 1
  done <<<"$calls"

  return 0
}

# Succeeds when the raw calls, each unquoted, run the same recursive rm calls
# as the unquoted command. An rm the raw cut reads inside quoted text, which
# another shell may run, or one in `$(...)` it does not read breaks the match.
same_rm_calls() {
  local raw_calls="$1"
  local found="$2"
  local unquoted=''
  local call

  while IFS= read -r call; do
    unquoted+="$(unquote "$call")"$'\n'
  done <<<"$raw_calls"

  [[ "$(recursive_rm_arguments "$unquoted" | sort)" == "$(sort <<<"$found")" ]]
}

# The raw calls decide what may pass; the other readings make sure the outer
# shell runs each of them and no other. Only text with an r before an m, as
# even `r''m` has, can run an rm.
check_recursive_rm() {
  local command="$1"
  local directory="$2"
  local raw_calls
  local found

  [[ "$command" == *r*m* ]] || return 0
  raw_calls="$(raw_rm_calls "$command")"
  found="$(recursive_rm_arguments "$(split_calls "$command")")"

  if ! same_rm_calls "$raw_calls" "$found" \
    || has_unread_rm "$command" "$raw_calls" \
    || has_xargs_rm "$command" \
    || ! clears_all "$raw_calls" "$command" "$directory"; then
    decide ask "$RM_REASON"
  fi
}

names_commit() {
  local word="$1"
  local directory="$2"

  git -C "$directory" rev-parse --verify -q "$word^{commit}" >/dev/null 2>&1
}

# Succeeds when the word is a path in the directory and names no commit, so a
# checkout reads it as files to overwrite.
is_worktree_path() {
  local word="$1"
  local directory="$2"
  local path="$directory/$word"

  [[ "$word" == /* ]] && path="$word"
  [[ -e "$path" ]] && ! names_commit "$word" "$directory"
}

# Succeeds when an operand before -- names the commit the paths are taken from.
names_source_commit() {
  local words="$1"
  local directory="$2"
  local word

  while IFS= read -r word; do
    names_commit "$word" "$directory" && return 0
  done < <(awk '/^--$/ { exit } { print }' <<<"$words" \
    | drop_options "$CHECKOUT_OPTION_WITH_VALUE")

  return 1
}

# Prints the paths a checkout overwrites: the words after --, or else the
# operands that are paths in the directory.
checkout_paths() {
  local words="$1"
  local directory="$2"
  local word

  if has_word "$PATHS_SEPARATOR" "$words"; then
    awk 'after { print } /^--$/ { after = 1 }' <<<"$words"
    return 0
  fi

  while IFS= read -r word; do
    if is_worktree_path "$word" "$directory"; then
      printf '%s\n' "$word"
    fi
  done < <(drop_options "$CHECKOUT_OPTION_WITH_VALUE" <<<"$words")
}

# Succeeds when the checkout overwrites files, except the lockfile alone taken
# from a commit, which resolves a lockfile conflict without a hand edit.
checkout_discards() {
  local words="$1"
  local directory="$2"
  local paths

  has_word "$FORCE_OPTION" "$words" && return 0
  paths="$(checkout_paths "$words" "$directory")"
  [[ -n "$paths" ]] || return 1

  grep -qvE -- "$LOCKFILE" <<<"$paths" \
    || ! names_source_commit "$words" "$directory"
}

# Succeeds when the restore words touch the working tree, which is the default
# unless only --staged is given.
restore_discards() {
  local words="$1"

  has_word "$WORKTREE_OPTION" "$words" || ! has_word "$STAGED_OPTION" "$words"
}

branch_force_deletes() {
  local words="$1"

  has_word "$FORCE_DELETE_OPTION" "$words" \
    || { has_word "$DELETE_OPTION" "$words" && has_word "$FORCE_OPTION" "$words"; }
}

# Succeeds when the git call drops uncommitted changes of the working tree.
discards_changes() {
  local call="$1"
  local directory="$2"
  local words

  words="$(git_subcommand_words "$call")"
  case "$(git_subcommand "$call")" in
    checkout) checkout_discards "$words" "$directory" ;;
    restore) restore_discards "$words" ;;
    switch)
      has_word "$DISCARD_CHANGES" "$words" || has_word "$FORCE_OPTION" "$words"
      ;;
    reset) has_word "$HARD_RESET" "$words" ;;
    clean) has_word "$FORCE_OPTION" "$words" ;;
    *) return 1 ;;
  esac
}

# Succeeds when the git call drops work all worktrees share: a branch or a
# stash.
discards_shared_work() {
  local call="$1"
  local words

  words="$(git_subcommand_words "$call")"
  case "$(git_subcommand "$call")" in
    branch) branch_force_deletes "$words" ;;
    stash) has_word "$STASH_DISCARD" "$(head -n 1 <<<"$words")" ;;
    *) return 1 ;;
  esac
}

# Succeeds when the git call is a checkout or switch that also resets a branch
# to a commit, which drops that branch's commits, not only uncommitted changes.
resets_branch() {
  local call="$1"

  [[ "$(git_subcommand "$call")" =~ $BRANCH_SWITCH ]] \
    && has_word "$BRANCH_RESET_OPTION" "$(git_subcommand_words "$call")"
}

# Succeeds when the discarding git call drops only the agent's own changes: it
# runs in the agent's worktree and resets no branch.
drops_own_changes() {
  local call="$1"
  local command="$2"
  local directory="$3"

  ! resets_branch "$call" \
    && [[ -n "$(agent_worktree_of "$directory" "$command")" ]]
}

check_discarding_git() {
  local command="$1"
  local directory="$2"
  local call

  while IFS= read -r call; do
    if discards_shared_work "$call" \
      || { discards_changes "$call" "$directory" \
        && ! drops_own_changes "$call" "$command" "$directory"; }; then
      decide ask "$GIT_REASON"
    fi
  done < <(git_calls "$command")
}

main() {
  command -v jq >/dev/null 2>&1 || exit 0

  local input
  local command
  local directory

  input="$(cat)"
  command="$(command_of "$input")"
  [[ -n "$command" ]] || exit 0
  directory="$(directory_of "$input")"

  check_recursive_rm "$command" "$directory"
  check_discarding_git "$command" "$directory"
}

main
