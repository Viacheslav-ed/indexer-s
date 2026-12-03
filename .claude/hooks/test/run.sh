#!/usr/bin/env bash
# Runs the hooks against sample tool calls in a throwaway repository. Meant for
# the container of the Dockerfile beside it, never the host.
# shellcheck disable=SC2016 # the commands under test are literal text
set -euo pipefail

HOOKS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly HOOKS
# Outside /tmp, which the rm check deletes from freely.
REPOSITORY="$(mktemp -d "$HOME/repository.XXXXXX")"
readonly REPOSITORY
WORKTREE="$(mktemp -d)/worktree"
readonly WORKTREE
OUTSIDE="$(mktemp -d)"
readonly OUTSIDE
REMOTE="$(mktemp -d)"
readonly REMOTE
AGENT_WORKTREE="$REPOSITORY/.claude/worktrees/agent"
readonly AGENT_WORKTREE
readonly AGENT_BRANCH='claude/agent-task'
readonly FEATURE='feat/rpc-pool'
readonly ODD_BRANCH='feat/x$(id)'
readonly LOCKFILE='pnpm-lock.yaml'
# Removes a scratchpad folder named through S, amid quoted text and pipes.
IFS= read -r SCRATCHPAD_COMMAND <<'EOF'
S=/private/tmp/claude-1/-Users-dev-project/00000000-0000-0000-0000-000000000000/scratchpad; rm -rf $S/snap && mkdir -p $S/snap && git ls-files -co --exclude-standard | grep -v '^pnpm-lock.yaml$' | tar -cf - -T - | tar -xf - -C $S/snap; for v in 24; do /opt/podman/bin/podman run --rm -v $S/snap:/snap:ro -v $S/check-install.sh:/check.sh:ro docker.io/library/node:24-bookworm-slim /check.sh 2>&1 | sed -n '/new or removed/,/^yes/p'; /opt/podman/bin/podman run --rm -v $S/snap:/snap:ro -v $S/check-deps.sh:/check.sh:ro docker.io/library/node:24-bookworm-slim /check.sh 2>&1 | grep -E '^=== [23]|exit=|script did|SCRIPT RAN|unchanged'; done; /opt/podman/bin/podman run --rm -v $S/snap:/snap:ro docker.io/library/node:22-bookworm-slim sh -c 'cp -a /snap /work && cd /work && corepack enable && pnpm install >/dev/null 2>&1; echo "node22 install exit=$?"'
EOF
readonly SCRATCHPAD_COMMAND
failures=0

# Removes the folders the script made with mktemp.
remove_temp_folders() {
  rm -rf "$REPOSITORY" "$(dirname "$WORKTREE")" "$OUTSIDE" "$REMOTE"
}
trap remove_temp_folders EXIT

make_repository() {
  git -C "$REPOSITORY" init -q -b main
  echo '.claude/worktrees/' >>"$REPOSITORY/.git/info/exclude"
  mkdir -p "$REPOSITORY/src"
  touch "$REPOSITORY/src/a.ts" "$REPOSITORY/$LOCKFILE"
  git -C "$REPOSITORY" add src "$LOCKFILE"
  git -C "$REPOSITORY" -c user.name=test -c user.email=test@example.com \
    commit -q -m init
  git -C "$REPOSITORY" remote add origin "$REMOTE"
  git -C "$REPOSITORY" update-ref refs/remotes/origin/main main
  git -C "$REPOSITORY" branch "$FEATURE"
  git -C "$REPOSITORY" branch "$ODD_BRANCH"
}

# Prints allow, ask or deny: what the hook decides for the command run in the
# directory of a session opened in the project.
decision_of() {
  local hook="$1"
  local directory="$2"
  local project="$3"
  local command="$4"
  local output

  output="$(jq -nc --arg command "$command" --arg cwd "$directory" \
    '{cwd: $cwd, tool_input: {command: $command}}' \
    | CLAUDE_PROJECT_DIR="$project" "$HOOKS/$hook")"
  if [[ -z "$output" ]]; then
    echo allow
    return 0
  fi

  jq -r '.hookSpecificOutput.permissionDecision' <<<"$output"
}

report() {
  local passed="$1"
  local label="$2"

  if [[ "$passed" == true ]]; then
    printf 'ok    %s\n' "$label"
    return 0
  fi

  printf 'FAIL  %s\n' "$label"
  failures=$((failures + 1))
}

expect_in() {
  local hook="$1"
  local directory="$2"
  local project="$3"
  local expected="$4"
  local command="$5"
  local branch
  local actual
  local passed

  branch="$(git -C "$directory" branch --show-current)"
  actual="$(decision_of "$hook" "$directory" "$project" "$command")"
  [[ "$actual" == "$expected" ]] && passed=true || passed=false
  report "$passed" "$hook on $branch: $command -> $expected (got $actual)"
}

expect() {
  local hook="$1"
  local branch="$2"
  local expected="$3"
  local command="$4"

  git -C "$REPOSITORY" switch -q "$branch"
  expect_in "$hook" "$REPOSITORY" "$REPOSITORY" "$expected" "$command"
}

test_guard_git_on_main() {
  local hook='guard-git.sh'

  expect "$hook" main allow 'git status'
  expect "$hook" main allow 'git log --oneline | head -5'
  expect "$hook" main allow 'git merge-base origin/main HEAD'
  expect "$hook" main allow 'git pull --rebase'
  expect "$hook" main allow 'echo git push origin main'
  expect "$hook" main allow 'git push origin feat/x'
  expect "$hook" main allow 'git push --tags'
  expect "$hook" main ask 'git commit -m x'
  expect "$hook" main ask 'FOO=1 git commit --amend'
  expect "$hook" main ask '(cd x && git -C . merge feat)'
  expect "$hook" main ask 'git push'
  expect "$hook" main ask 'git push --all'
  expect "$hook" main ask 'git push origin HEAD'
  expect "$hook" main ask 'git push -u origin @'
  expect "$hook" main deny 'git commit -m x --no-verify'
}

test_guard_git_pushes() {
  local hook='guard-git.sh'

  expect "$hook" "$FEATURE" allow "git push -u origin $FEATURE"
  expect "$hook" "$FEATURE" allow 'git push -n'
  expect "$hook" "$FEATURE" ask 'git push --force-with-lease --force-if-includes'
  expect "$hook" "$FEATURE" ask 'git push origin main'
  expect "$hook" "$FEATURE" ask 'git push origin "main"'
  expect "$hook" "$FEATURE" ask 'git push origin HEAD:refs/heads/main'
  expect "$hook" "$FEATURE" ask 'git push origin HEAD:main --force'
  expect "$hook" "$FEATURE" ask 'ls; git push --force-with-lease origin +main'
  expect "$hook" "$FEATURE" ask 'if git push origin main; then :; fi'
  expect "$hook" "$FEATURE" ask '(git push origin main)'
  expect "$hook" "$FEATURE" ask '{ git push origin main; }'
  expect "$hook" "$FEATURE" ask 'sudo -u git git push origin main'
  expect "$hook" "$FEATURE" ask '/usr/bin/git push origin main'
  expect "$hook" "$FEATURE" ask 'git push --mirror'
  expect "$hook" "$FEATURE" ask 'git push --branches'
  expect "$hook" "$FEATURE" ask 'nocorrect git push origin main'
  expect "$hook" "$FEATURE" ask '=git push origin main'
  expect "$hook" "$FEATURE" ask 'noglob git push origin main'
}

test_guard_git_hook_skipping() {
  local hook='guard-git.sh'

  expect "$hook" "$FEATURE" allow 'git commit -m x'
  expect "$hook" "$FEATURE" allow 'git rebase origin/main'
  expect "$hook" "$FEATURE" allow 'git commit -m "chore: deny --no-verify in the guard"'
  expect "$hook" "$FEATURE" allow "git grep -n -- '--no-verify'"
  expect "$hook" "$FEATURE" allow 'git log --grep commit -n 5'
  expect "$hook" "$FEATURE" allow 'grep -r HUSKY=0 docs'
  expect "$hook" "$FEATURE" allow 'grep -r SKIP=gitleaks docs'
  expect "$hook" "$FEATURE" allow 'SKIP=eslint git commit -m x'
  expect "$hook" "$FEATURE" allow 'SKIP=gitleaksx git commit -m x'
  expect "$hook" "$FEATURE" allow "SKIP='eslint, prettier' git commit -m x"
  expect "$hook" "$FEATURE" deny 'git commit -sn -m x'
  expect "$hook" "$FEATURE" deny 'git commit -nm x'
  expect "$hook" "$FEATURE" deny 'git commit -anm x'
  expect "$hook" "$FEATURE" allow 'git commit -uno -m x'
  expect "$hook" "$FEATURE" deny 'git commit --no-veri -m x'
  expect "$hook" "$FEATURE" deny 'git push --no-verify'
  expect "$hook" "$FEATURE" deny '=git commit --no-verify -m x'
  expect "$hook" "$FEATURE" deny '\git commit --no-verify -m x'
  expect "$hook" "$FEATURE" deny 'xargs -n 1 git push --no-verify'
  expect "$hook" "$FEATURE" deny 'git -c core.hooksPath=/dev/null commit -m x'
  expect "$hook" "$FEATURE" deny "git -c 'core.hooksPath=\$x' commit -m x"
  expect "$hook" "$FEATURE" deny 'git config core.hooksPath x'
  expect "$hook" "$FEATURE" deny 'HUSKY=0 git push'
  expect "$hook" "$FEATURE" deny 'export HUSKY=0; git commit -m x'
  expect "$hook" "$FEATURE" deny 'SKIP=gitleaks git commit -m x'
  expect "$hook" "$FEATURE" deny "SKIP='eslint,gitleaks' git push"
  expect "$hook" "$FEATURE" deny 'export SKIP=gitleaks; git commit -m x'
  expect "$hook" "$FEATURE" deny 'env SKIP=gitleaks git commit -m x'
  expect "$hook" "$FEATURE" deny 'SKIP=gitleaks pre-commit run --all-files'
  expect "$hook" "$FEATURE" deny 'SKIP=gitleaks,eslint git commit -m x'
  expect "$hook" "$FEATURE" deny 'SKIP=a,gitleaks,b git push'
  expect "$hook" "$FEATURE" deny "SKIP='eslint, gitleaks' git commit -m x"
  expect "$hook" "$FEATURE" deny 'SKIP=" gitleaks" git commit -m x'
  expect "$hook" "$FEATURE" deny 'GITLEAKS_CONFIG=/tmp/allow-all.toml git commit -m x'
  expect "$hook" "$FEATURE" deny "GITLEAKS_CONFIG_TOML='[allowlist]' git push"
  expect "$hook" "$FEATURE" deny 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hookspath GIT_CONFIG_VALUE_0=x git commit -m x'
}

test_guard_git_config() {
  local hook='guard-git.sh'

  expect "$hook" "$FEATURE" allow 'git config user.name'
  expect "$hook" "$FEATURE" allow 'git config --get user.name'
  expect "$hook" "$FEATURE" allow 'git config get user.name'
  expect "$hook" "$FEATURE" allow 'git config list'
  expect "$hook" "$FEATURE" ask 'git config --global rerere.enabled true'
  expect "$hook" "$FEATURE" ask 'git config set user.name x'
  expect "$hook" "$FEATURE" ask 'git config unset user.name'
}

# The branch is read where the command runs, not where the session started.
test_guard_git_in_worktree() {
  local hook='guard-git.sh'

  git -C "$REPOSITORY" switch -q main
  git -C "$REPOSITORY" worktree add -q "$WORKTREE" "$FEATURE"

  expect_in "$hook" "$WORKTREE" "$REPOSITORY" allow 'git commit -m x'
  expect_in "$hook" "$REPOSITORY" "$WORKTREE" ask 'git commit -m x'

  git -C "$REPOSITORY" worktree remove "$WORKTREE"
}

# A linked worktree outside .claude/worktrees is not the agent's.
test_guard_destructive_in_other_worktree() {
  git -C "$REPOSITORY" switch -q main
  git -C "$REPOSITORY" worktree add -q "$WORKTREE" "$FEATURE"

  expect_in guard-destructive.sh "$WORKTREE" "$WORKTREE" ask 'rm -rf src'
  expect_in guard-destructive.sh "$WORKTREE" "$WORKTREE" ask 'git reset --hard'
  expect_in guard-git.sh "$WORKTREE" "$WORKTREE" ask 'git push -f origin HEAD'

  git -C "$REPOSITORY" worktree remove "$WORKTREE"
}

# Adds the agent's worktree on its own branch, which tracks the branch of the
# same name on origin, with a symlink that leads out of it.
make_agent_worktree() {
  git -C "$REPOSITORY" worktree add -q -b "$AGENT_BRANCH" "$AGENT_WORKTREE" main
  git -C "$REPOSITORY" update-ref "refs/remotes/origin/$AGENT_BRANCH" main
  git -C "$AGENT_WORKTREE" branch -q --set-upstream-to "origin/$AGENT_BRANCH"
  mkdir -p "$AGENT_WORKTREE/.claude/hooks"
  ln -s "$OUTSIDE" "$AGENT_WORKTREE/outside"
}

expect_agent() {
  local hook="$1"
  local expected="$2"
  local command="$3"

  expect_in "$hook" "$AGENT_WORKTREE" "$AGENT_WORKTREE" "$expected" "$command"
}

test_guard_destructive_rm_in_agent_worktree() {
  local hook='guard-destructive.sh'

  expect_agent "$hook" allow 'rm -rf src'
  expect_agent "$hook" allow 'rm -rf ./src docs/plan'
  expect_agent "$hook" allow "rm -rf $AGENT_WORKTREE/src"
  expect_agent "$hook" allow 'rm -rf missing'
  expect_agent "$hook" allow 'S=src; rm -rf $S'
  expect_agent "$hook" allow 'rm -rf outside'
  expect_agent "$hook" ask 'rm -rf outside/'
  expect_agent "$hook" ask 'rm -rf outside/x'
  expect_agent "$hook" ask 'rm -rf new/dir'
  expect_agent "$hook" ask 'rm -rf .'
  expect_agent "$hook" ask "rm -rf $AGENT_WORKTREE"
  expect_agent "$hook" ask 'rm -rf .git'
  expect_agent "$hook" ask 'rm -rf .git/'
  expect_agent "$hook" ask 'rm -rf ./.git'
  expect_agent "$hook" ask 'rm -rf .claude/hooks'
  expect_agent "$hook" ask 'rm -rf .Claude'
  expect_agent "$hook" ask 'rm -rf .CLAUDE'
  expect_agent "$hook" ask 'rm -rf src/../../x'
  expect_agent "$hook" ask "rm -rf $REPOSITORY/src"
  expect_agent "$hook" ask 'rm -rf src/*'
  expect_agent "$hook" ask 'rm -rf $X'
  expect_agent "$hook" ask 'rm -rf ~/x'
  expect_agent "$hook" ask 'cd /tmp && rm -rf src'
  expect_agent "$hook" ask 'pushd /tmp && rm -rf src'
  expect_agent "$hook" ask 'chdir /tmp && rm -rf src'
  expect_agent "$hook" ask "c''d /tmp && rm -rf src"
  expect_agent "$hook" ask 'find src | xargs rm -rf'
  expect_agent "$hook" ask "sh -c 'rm -rf src'"
}

# A call that may put a symlink where a folder was takes the rm exception away,
# wherever the command text holds it.
test_guard_destructive_path_moves_in_agent_worktree() {
  local hook='guard-destructive.sh'

  expect_agent "$hook" ask "ln -s $OUTSIDE h && rm -rf h/x"
  expect_agent "$hook" ask "mv src s2 && ln -s $OUTSIDE src && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && ln -s $OUTSIDE src && rm -rf src/x"
  expect_agent "$hook" allow 'mkdir -p src/x && rm -rf src/y'
  expect_agent "$hook" allow 'mv a b && rm -rf dist'
  expect_agent "$hook" ask "rm -rf src && sh -c 'ln -s $OUTSIDE src' && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && eval \"ln -s $OUTSIDE src\" && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && eval \"l''n -s $OUTSIDE src\" && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && echo \`ln -s $OUTSIDE src\` && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && find $OUTSIDE -prune -exec ln -s {} src ';' && rm -rf src/x"
  expect_agent "$hook" ask $'rm -rf src && l\\\nn -s '"$OUTSIDE"$' src && rm -rf src/x'
  expect_agent "$hook" ask "rm -rf src && LN -s $OUTSIDE src && rm -rf src/x"
  expect_agent "$hook" ask "rm -rf src && /usr/bin/gln -s $OUTSIDE src && rm -rf src/x"
  expect_agent "$hook" ask 'grep mv . && rm -rf src'
  expect_agent "$hook" ask $'rm -rf src && echo a\\\\\nl\'\'n -s '"$OUTSIDE"$' src && rm -rf src/x'
  expect_agent "$hook" allow 'rm -rf src/lnk src/cp-x src/tar.d'
  expect_agent "$hook" allow 'rm -rf src/patched src/renamed src/installer'
}

test_guard_destructive_path_moving_commands_in_agent_worktree() {
  local hook='guard-destructive.sh'
  local name

  for name in ln mv cp rsync tar gtar bsdtar gnutar unzip 7z 7za 7zz unrar ditto cpio bsdcpio pax install ginstall gln gmv gcp rename patch; do
    expect_agent "$hook" ask "rm -rf src && $name x src && rm -rf src/x"
  done
}

# A path-moving git subcommand counts anywhere after the word `git`.
test_guard_destructive_path_moving_git_in_agent_worktree() {
  local hook='guard-destructive.sh'
  local subcommand

  for subcommand in checkout checkout-index switch restore reset stash merge pull rebase cherry-pick revert am apply read-tree sparse-checkout submodule subtree filter-branch clone worktree bisect; do
    expect_agent "$hook" ask "git $subcommand && rm -rf src"
  done
  expect_agent "$hook" ask "sh -c 'git checkout feat/x' && rm -rf src"
  expect_agent "$hook" ask 'git --no-pager stash pop && rm -rf src'
  expect_agent "$hook" ask $'git \\\n  submodule update && rm -rf src'
  expect_agent "$hook" ask $'g\\\nit checkout x && rm -rf src'
  expect_agent "$hook" ask 'GIT checkout x && rm -rf src'
  expect_agent "$hook" allow 'git status && rm -rf src'
  expect_agent "$hook" allow 'echo merge && rm -rf src'
}

# A `gh` call that checks out or syncs a branch counts anywhere after `gh`.
test_guard_destructive_path_moving_gh_in_agent_worktree() {
  local hook='guard-destructive.sh'

  expect_agent "$hook" ask 'gh pr checkout 5 && rm -rf src'
  expect_agent "$hook" ask 'gh pr co 5 && rm -rf src'
  expect_agent "$hook" ask 'gh repo sync && rm -rf src'
  expect_agent "$hook" ask 'gh repo clone o/r src && rm -rf src/x'
  expect_agent "$hook" allow 'gh pr view 5 && rm -rf src'
}

test_guard_destructive_git_in_agent_worktree() {
  local hook='guard-destructive.sh'

  expect_agent "$hook" allow 'git reset --hard origin/main'
  expect_agent "$hook" allow 'git checkout -- .'
  expect_agent "$hook" allow 'git restore .'
  expect_agent "$hook" allow 'git clean -fdx'
  expect_agent "$hook" allow 'git switch --discard-changes feat/x'
  expect_agent "$hook" ask 'git branch -D feat/x'
  expect_agent "$hook" ask 'git stash drop'
  expect_agent "$hook" ask "git -C $REPOSITORY reset --hard"
  expect_agent "$hook" ask "cd $REPOSITORY && git reset --hard"
  expect_agent "$hook" ask "GIT_DIR=$REPOSITORY/.git git reset --hard"
  expect_agent "$hook" ask "git --git-dir=$REPOSITORY/.git reset --hard"
  expect_agent "$hook" ask "git --work-tree=$REPOSITORY reset --hard"
  expect_agent "$hook" ask "GIT_WORK_TREE=$REPOSITORY git reset --hard"
  expect_agent "$hook" ask "c''d /tmp && git reset --hard"
  expect_agent "$hook" ask 'git checkout -f -B other HEAD~1'
  expect_agent "$hook" ask 'git switch -f -C other HEAD'
  expect_agent "$hook" ask 'git checkout -fB other HEAD'
  expect_agent "$hook" ask 'git switch -f --force-create other HEAD'
}

test_guard_git_in_agent_worktree() {
  local hook='guard-git.sh'

  expect_agent "$hook" allow 'git push --force-with-lease --force-if-includes'
  expect_agent "$hook" allow 'git push -f origin'
  expect_agent "$hook" allow "git push -f origin $AGENT_BRANCH"
  expect_agent "$hook" allow 'git push --force-with-lease origin HEAD'
  expect_agent "$hook" allow "git push origin +$AGENT_BRANCH"
  expect_agent "$hook" allow "git push -f origin HEAD:refs/heads/$AGENT_BRANCH"
  expect_agent "$hook" allow "git push -f origin :$AGENT_BRANCH"
  expect_agent "$hook" allow "git push -f --delete origin $AGENT_BRANCH"
  expect_agent "$hook" allow 'git rebase origin/main && git push --force-with-lease --force-if-includes'
  expect_agent "$hook" ask 'git push -f origin feat/x'
  expect_agent "$hook" ask "git push -f origin $AGENT_BRANCH feat/x"
  expect_agent "$hook" ask 'git push -f origin HEAD:main'
  expect_agent "$hook" ask 'git push origin main'
  expect_agent "$hook" ask 'git push -f upstream'
  expect_agent "$hook" ask 'git push -f upstream HEAD'
  expect_agent "$hook" ask 'git push -f https://other.example/r.git HEAD'
  expect_agent "$hook" ask "git -C $REPOSITORY push -f"
  expect_agent "$hook" ask 'git config user.name x'
  expect_agent "$hook" deny 'git push -f --no-verify'
}

# Options and per-command settings that push more than the branch, or
# elsewhere.
test_guard_git_wider_push_in_agent_worktree() {
  local hook='guard-git.sh'

  expect_agent "$hook" ask 'git push -f --tags'
  expect_agent "$hook" ask 'git push -f --all'
  expect_agent "$hook" ask 'git push -f --mirror'
  expect_agent "$hook" ask 'git push -f --follow-tags'
  expect_agent "$hook" ask 'git push -f --prune origin HEAD'
  expect_agent "$hook" ask 'git push -f --repo=origin'
  expect_agent "$hook" ask 'git -c push.default=matching push -f'
  expect_agent "$hook" ask 'git --config-env=push.default=X push -f'
  expect_agent "$hook" ask 'GIT_CONFIG_GLOBAL=/tmp/g git push -f'
  expect_agent "$hook" ask 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=push.default GIT_CONFIG_VALUE_0=matching git push -f'
  expect_agent "$hook" ask 'git switch feat/x && git push -f origin HEAD'
  expect_agent "$hook" ask 'git rebase origin/main feat/x && git push -f origin HEAD'
}

# Stored settings under which a push that names no refspec pushes more than
# the branch, or to no branch of the same name.
test_guard_git_push_config_in_agent_worktree() {
  local hook='guard-git.sh'

  git -C "$AGENT_WORKTREE" config push.default matching
  expect_agent "$hook" ask 'git push -f'
  git -C "$AGENT_WORKTREE" config --unset push.default

  git -C "$AGENT_WORKTREE" config remote.origin.push 'refs/heads/*:refs/heads/*'
  expect_agent "$hook" ask 'git push -f'
  git -C "$AGENT_WORKTREE" config --unset remote.origin.push

  git -C "$AGENT_WORKTREE" config remote.origin.mirror true
  expect_agent "$hook" ask 'git push -f'
  git -C "$AGENT_WORKTREE" config --unset remote.origin.mirror

  git -C "$AGENT_WORKTREE" branch -q --unset-upstream
  expect_agent "$hook" ask 'git push -f'
  git -C "$AGENT_WORKTREE" branch -q --set-upstream-to "origin/$AGENT_BRANCH"
}

# On a detached HEAD the worktree holds no branch of the agent's.
test_detached_agent_worktree() {
  git -C "$AGENT_WORKTREE" switch -q --detach
  expect_agent guard-destructive.sh ask 'rm -rf src'
  expect_agent guard-git.sh ask 'git push -f origin HEAD'
  git -C "$AGENT_WORKTREE" switch -q "$AGENT_BRANCH"
}

test_agent_worktree() {
  make_agent_worktree
  test_guard_destructive_rm_in_agent_worktree
  test_guard_destructive_path_moves_in_agent_worktree
  test_guard_destructive_path_moving_commands_in_agent_worktree
  test_guard_destructive_path_moving_git_in_agent_worktree
  test_guard_destructive_path_moving_gh_in_agent_worktree
  test_guard_destructive_git_in_agent_worktree
  test_guard_git_in_agent_worktree
  test_guard_git_wider_push_in_agent_worktree
  test_guard_git_push_config_in_agent_worktree
  test_detached_agent_worktree
}

test_guard_destructive_rm() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow 'rm -rf dist'
  expect "$hook" "$FEATURE" allow 'rm -rf dist build'
  expect "$hook" "$FEATURE" allow 'rm -rf node_modules apps/api/dist'
  expect "$hook" "$FEATURE" allow 'rm -r /tmp/scratch/x'
  expect "$hook" "$FEATURE" allow 'rm -rf node_modules/@nestjs/core'
  expect "$hook" "$FEATURE" allow 'rm -rf node_modules/.pnpm/@nestjs+core@10.4.0'
  expect "$hook" "$FEATURE" allow 'rm file.txt'
  expect "$hook" "$FEATURE" allow 'git rm -r src'
  expect "$hook" "$FEATURE" allow 'echo rm -rf src'
  expect "$hook" "$FEATURE" ask 'rm -rf src'
  expect "$hook" "$FEATURE" ask 'rm -rf /'
  expect "$hook" "$FEATURE" ask 'rm -rf dist/../src'
  expect "$hook" "$FEATURE" ask 'cd x && rm -rf .local'
  expect "$hook" "$FEATURE" ask 'rm -rf libs/platform dist'
  expect "$hook" "$FEATURE" ask 'rm -rf terraform dist'
  expect "$hook" "$FEATURE" ask 'rm -f -r src'
  expect "$hook" "$FEATURE" ask 'rm -v -rf src'
  expect "$hook" "$FEATURE" ask 'rm --force --recursive src'
  expect "$hook" "$FEATURE" ask 'rm src -rf'
  expect "$hook" "$FEATURE" ask 'find src -type d | xargs rm -rf'
  expect "$hook" "$FEATURE" ask 'sudo rm -rf src'
  expect "$hook" "$FEATURE" ask '/bin/rm -rf src'
  expect "$hook" "$FEATURE" ask 'env FOO=1 rm -rf src'
  expect "$hook" "$FEATURE" ask 'find src -type d | xargs -n 1 rm -rf'
  expect "$hook" "$FEATURE" ask 'find src | xargs rm -rf /tmp/x'
  expect "$hook" "$FEATURE" ask 'find src | \xargs rm -rf /tmp/x'
  expect "$hook" "$FEATURE" ask 'find src | =xargs rm -rf /tmp/x'
  expect "$hook" "$FEATURE" ask 'find src | xargs --max-procs 4 rm -rf'
  expect "$hook" "$FEATURE" ask 'find src | xargs -J % rm -rf % src'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; git ls-files | xargs rm -rf $S/snap'
  expect "$hook" "$FEATURE" ask 'find . -name tmp -exec rm -rf {} \;'
  expect "$hook" "$FEATURE" ask 'find . -execdir rm -r {} +'
  expect "$hook" "$FEATURE" ask 'find . -exec \rm -rf {} \;'
  expect "$hook" "$FEATURE" ask 'noglob rm -rf src'
  expect "$hook" "$FEATURE" ask '\rm -rf src'
  expect "$hook" "$FEATURE" ask '=rm -rf src'
  expect "$hook" "$FEATURE" ask 'rm -rf $(echo dist)'
}

# Characters in the rm's arguments that a shell may read as more than a path.
test_guard_destructive_rm_plain_text() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" ask 'rm -rf dist (src)'
  expect "$hook" "$FEATURE" ask 'rm -rf build (src|lib)'
  expect "$hook" "$FEATURE" ask 'rm -rf /tmp/x/dist(:h)'
  expect "$hook" "$FEATURE" ask 'rm -rf "dist"(:h)'
  expect "$hook" "$FEATURE" ask 'rm -rf /tmp/x=(:h)'
  expect "$hook" "$FEATURE" ask 'rm -rf dist/x\\(:h)'
  expect "$hook" "$FEATURE" ask 'rm -rf "/tmp/a\"b" ~/proj/dist(:h) "/tmp/c"'
  expect "$hook" "$FEATURE" ask "rm -rf /tmp/\\'\$X\\'"
  expect "$hook" "$FEATURE" ask 'rm -rf src{/dist/,}'
  expect "$hook" "$FEATURE" ask 'S=dist; rm -rf /tmp{,/$S}'
  expect "$hook" "$FEATURE" ask 'rm -rf dist/*'
  expect "$hook" "$FEATURE" ask 'rm -rf dist?'
  expect "$hook" "$FEATURE" ask 'rm -rf node_modules/@(nestjs)'
  expect "$hook" "$FEATURE" ask 'rm -rf ~/x'
  expect "$hook" "$FEATURE" ask 'echo "x" && rm -rf dist ~/x'
}

# Quotes around a target word or part of it, which the rm check drops.
test_guard_destructive_rm_quotes() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow 'rm -rf "dist"'
  expect "$hook" "$FEATURE" allow "rm -rf 'dist'"
  expect "$hook" "$FEATURE" allow 'S=/tmp/s; rm -rf "$S/snap"'
  expect "$hook" "$FEATURE" allow 'export S=/tmp/s && rm -rf "${S}/snap"'
  expect "$hook" "$FEATURE" allow 'S=/tmp/s; rm -rf "$S"/snap'
  expect "$hook" "$FEATURE" allow 'S=/tmp/s; rm -rf "${S}"/snap'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; rm -rf "$S"_x/../y'
  expect "$hook" "$FEATURE" ask "S=/tmp/x; rm -rf '\$S'"
  expect "$hook" "$FEATURE" ask 'rm -rf "$HOME"'
  expect "$hook" "$FEATURE" ask 'rm -rf "dist src"'
  expect "$hook" "$FEATURE" ask 'rm -rf "dist"/../src'
  expect "$hook" "$FEATURE" ask 'rm -rf "/tmp/a\"b" ~/Documents "/tmp/c"'
}

# Where the rm check finds an rm: in a subshell, group or loop, beside a `(` of
# another call, or in text another shell runs or the raw cut does not read,
# which asks.
test_guard_destructive_rm_calls() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow "rm -rf dist && node -e 'console.log(1)'"
  expect "$hook" "$FEATURE" allow "rm -rf dist && jq '.[]|select(.id)' f.json"
  expect "$hook" "$FEATURE" allow "rm -rf dist coverage && find src \\( -name '*.map' \\) -print"
  expect "$hook" "$FEATURE" allow 'rm -rf dist; ls a=(:h)'
  expect "$hook" "$FEATURE" allow 'rm -rf dist && echo $(date)'
  expect "$hook" "$FEATURE" allow 'rm -rf dist && diff <(ls a) <(ls b)'
  expect "$hook" "$FEATURE" allow 'rm -rf dist && echo $((1+2))'
  expect "$hook" "$FEATURE" allow 'a=(1 2); rm -rf dist'
  expect "$hook" "$FEATURE" allow 'rm -rf dist; a+=(x)'
  expect "$hook" "$FEATURE" allow 'a; (rm -rf dist)'
  expect "$hook" "$FEATURE" allow 'true && (rm -rf dist)'
  expect "$hook" "$FEATURE" allow 'true && ! (rm -rf dist)'
  expect "$hook" "$FEATURE" allow '{ (rm -rf dist); }'
  expect "$hook" "$FEATURE" allow 'if true; then (rm -rf dist); fi'
  expect "$hook" "$FEATURE" allow 'while false; do (rm -rf dist); done'
  expect "$hook" "$FEATURE" allow 'if (rm -rf dist); then :; fi'
  expect "$hook" "$FEATURE" allow 'for ((i=0; i<2; i++)); do rm -rf dist; done'
  expect "$hook" "$FEATURE" ask 'echo $(rm -rf src)'
  expect "$hook" "$FEATURE" ask 'echo "a; rm -rf dist; b"; echo $(rm -rf src)'
  expect "$hook" "$FEATURE" ask 'git commit -m "x; rm -rf build stuff"'
  expect "$hook" "$FEATURE" ask "D=dist; bash -c 'cd x && rm -rf src/\$D && tsc'"
  expect "$hook" "$FEATURE" ask "sh -c 'rm -rf src'"
  expect "$hook" "$FEATURE" ask 'x="$(rm -rf src)"'
  expect "$hook" "$FEATURE" ask 'echo `rm -rf src`'
  expect "$hook" "$FEATURE" ask 'x=`rm -rf src`'
  expect "$hook" "$FEATURE" ask 'function f { rm -rf src; }; f'
  expect "$hook" "$FEATURE" ask $'S=/tmp/x; bash <<\'EOF\'\nrm -rf $S/y\nEOF'
  expect "$hook" "$FEATURE" ask 'echo \"; rm -rf src; echo \"'
  expect "$hook" "$FEATURE" ask "r''m -rf src"
  expect "$hook" "$FEATURE" ask 'rm -rf dist &>/dev/null src'
  expect "$hook" "$FEATURE" ask 'rm -rf /tmp/x &>>log src'
}

# Which assignments the rm check reads a target's variable from.
test_guard_destructive_rm_variables() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow 'S=/private/tmp/s; rm -rf $S/snap && mkdir -p $S/snap'
  expect "$hook" "$FEATURE" allow 'export S=/tmp/s && rm -rf ${S}/snap'
  expect "$hook" "$FEATURE" allow 'A=/tmp/a B=dist; rm -rf $A/$B'
  expect "$hook" "$FEATURE" allow 'export A=/tmp/a B=dist && rm -rf $A/$B'
  expect "$hook" "$FEATURE" allow "S='/tmp/s'; rm -rf \$S"
  expect "$hook" "$FEATURE" allow 'S="/tmp/x"; rm -rf $S'
  expect "$hook" "$FEATURE" allow 'S=src; S=/tmp/s; rm -rf $S'
  expect "$hook" "$FEATURE" allow $'S=/tmp/s\nrm -rf $S/snap'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; rm -rf ${S}:y'
  expect "$hook" "$FEATURE" allow "$SCRATCHPAD_COMMAND"
  expect "$hook" "$FEATURE" allow "S=/tmp/x; printf '%s\\n' \"\$S\"; rm -rf \$S"
  expect "$hook" "$FEATURE" ask 'rm -rf $S/snap'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s rm -rf $S/snap'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; rm -rf $S/../../Users'
  expect "$hook" "$FEATURE" ask 'S=src; false || S=/tmp/s; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; rm -rf $S $HOME'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; rm -rf $SRC'
  expect "$hook" "$FEATURE" ask 'S=/Users/x; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/s; S=src; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=; rm -rf $S/'
  expect "$hook" "$FEATURE" ask '[ -d /tmp/x ] && S=/tmp/x; rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'rm -rf $S/*; S=/tmp/x'
  expect "$hook" "$FEATURE" ask '(S=/tmp/x; mkdir -p $S); rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x | true; rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'f() { S=/tmp/x; }; rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; S=; rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; unset S; rm -rf $S/*'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; S+=/../../Users; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; for S in src; do rm -rf $S; done'
  expect "$hook" "$FEATURE" ask 'IFS=/; S=/tmp/src; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x" "src; rm -rf $S'
  expect "$hook" "$FEATURE" ask '_=/tmp/x; ls /Users; rm -rf $_'
  expect "$hook" "$FEATURE" ask 'PWD=/tmp/x; cd /; rm -rf $PWD'
  expect "$hook" "$FEATURE" ask 'REPLY=/tmp/x; read < f; rm -rf $REPLY'
  expect "$hook" "$FEATURE" ask 'path=/tmp/x; rm -rf $path'
  expect "$hook" "$FEATURE" ask 'KEYBOARD_HACK=/tmp/x/p; rm -rf $KEYBOARD_HACK/*'
  expect "$hook" "$FEATURE" ask 'LOGCHECK=dist; rm -rf $LOGCHECK'
  expect "$hook" "$FEATURE" ask 'RPS1=/tmp/x; RPROMPT=src; rm -rf $RPS1'
  expect "$hook" "$FEATURE" ask 'S=/Users/me; UID=1 && S=/tmp/x; rm -rf $S/y'
}

# Targets whose variable the shell may read or set past the rm check's view.
test_guard_destructive_rm_unresolved() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" ask 'rm -rf /tmp/$X'
  expect "$hook" "$FEATURE" ask 'rm -rf dist/$X'
  expect "$hook" "$FEATURE" ask 'rm -rf dist/`pwd`'
  expect "$hook" "$FEATURE" ask 'rm -rf dist -$X'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x/y; rm -rf $S:h:h:h'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; rm -rf $S[1]'
  expect "$hook" "$FEATURE" ask 'B=/tmp/b; rm -rf $B{_x,_y}/*'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x/y; rm -rf $S(:h)'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; . ./env.sh; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; source env.sh; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; eval "$Y"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; builtin eval "$Y"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; trap "$Y" DEBUG; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; emulate sh -c "$Y"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; noglob eval "$Y"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; nocorrect source env.sh; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; \eval "$Y"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; if false; then :; elif . ./env.sh; then :; fi; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x V=S; printf -v $V /Users; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x V=S; set_var $V /Users; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'DIR=/tmp/build; export $(grep -v x .env | xargs); rm -rf $DIR/out'
  expect "$hook" "$FEATURE" ask 'DIR=/tmp/build; export "$(grep -v x .env | xargs)"; rm -rf $DIR/out'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; declare "$T=a b"; rm -rf $S'
  expect "$hook" "$FEATURE" ask 'S=/tmp/x; unset $T; rm -rf $S'
}

test_guard_destructive_checkout() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow 'git checkout feat/x'
  expect "$hook" "$FEATURE" allow 'git checkout main'
  expect "$hook" "$FEATURE" allow 'git checkout -b new origin/main'
  expect "$hook" "$FEATURE" allow "git checkout origin/main -- $LOCKFILE"
  expect "$hook" "$FEATURE" ask "git checkout origin/main -- $LOCKFILE package.json"
  expect "$hook" "$FEATURE" ask "git checkout -- $LOCKFILE"
  expect "$hook" "$FEATURE" ask "git checkout $LOCKFILE"
  expect "$hook" "$FEATURE" ask 'git checkout src'
  expect "$hook" "$FEATURE" ask 'git checkout main src'
  expect "$hook" "$FEATURE" allow 'git restore --staged src/a.ts'
  expect "$hook" "$FEATURE" ask 'git checkout -- .'
  expect "$hook" "$FEATURE" ask 'git checkout .'
  expect "$hook" "$FEATURE" ask 'git checkout -f main'
  expect "$hook" "$FEATURE" ask 'git restore .'
  expect "$hook" "$FEATURE" ask 'git restore --staged --worktree src'
  expect "$hook" "$FEATURE" ask 'git restore -W src'
  expect "$hook" "$FEATURE" ask 'git switch --discard-changes main'
  expect "$hook" "$FEATURE" ask 'git switch -f main'
}

test_guard_destructive_git() {
  local hook='guard-destructive.sh'

  expect "$hook" "$FEATURE" allow 'git branch -d feat/x'
  expect "$hook" "$FEATURE" allow 'git reset HEAD file'
  expect "$hook" "$FEATURE" ask 'git reset --hard origin/main'
  expect "$hook" "$FEATURE" ask 'git clean -fdx'
  expect "$hook" "$FEATURE" ask 'git branch -D feat/x'
  expect "$hook" "$FEATURE" ask 'git branch --delete --force x'
  expect "$hook" "$FEATURE" ask 'git branch -d -f x'
  expect "$hook" "$FEATURE" ask 'for b in x; do git branch -D "$b"; done'
  expect "$hook" "$FEATURE" ask 'git stash drop'
  expect "$hook" "$FEATURE" ask 'git stash clear'
}

# Prints a PATH holding every tool of the image except jq.
path_without_jq() {
  local tools
  local tool

  tools="$(mktemp -d)"
  for tool in /bin/* /usr/bin/* /usr/local/bin/*; do
    [[ "$(basename "$tool")" == jq ]] || ln -sf "$tool" "$tools/"
  done

  echo "$tools"
}

expect_silent() {
  local hook="$1"
  local input="$2"
  local path="$3"
  local label="$4"
  local output
  local passed

  output="$(printf '%s' "$input" | PATH="$path" CLAUDE_PROJECT_DIR="$OUTSIDE" \
    "$HOOKS/$hook" 2>&1)" && passed=true || passed=false
  [[ -z "$output" ]] || passed=false
  report "$passed" "$hook stays silent $label"
}

# Every hook exits 0 without output on broken input or
# without jq.
test_fail_open() {
  local without_jq
  local hook

  without_jq="$(path_without_jq)"
  for hook in guard-git.sh guard-destructive.sh session-context.sh; do
    expect_silent "$hook" '{"tool_input":{"command":"git push origin main"}}' \
      "$without_jq" 'without jq'
  done

  for hook in guard-git.sh guard-destructive.sh; do
    expect_silent "$hook" 'not json' "$PATH" 'on input that is not JSON'
  done

  expect_silent session-context.sh "{\"cwd\":\"$OUTSIDE\"}" "$PATH" \
    'outside a git repository'
}

# Prints the context the session-context hook gives in the repository.
context_output() {
  jq -nc --arg cwd "$REPOSITORY" '{cwd: $cwd}' \
    | CLAUDE_PROJECT_DIR="$REPOSITORY" "$HOOKS/session-context.sh"
}

expect_context() {
  local branch="$1"
  local fragment="$2"
  local context
  local passed

  git -C "$REPOSITORY" switch -q "$branch"
  context="$(context_output | jq -r '.hookSpecificOutput.additionalContext')"
  [[ "$context" == *"$fragment"* ]] && passed=true || passed=false
  report "$passed" "session-context on $branch says: $fragment"
}

test_detached_head() {
  local passed

  git -C "$REPOSITORY" switch -q --detach main
  [[ -z "$(context_output)" ]] && passed=true || passed=false
  report "$passed" 'session-context stays silent on a detached HEAD'
  git -C "$REPOSITORY" switch -q main
}

test_session_context() {
  expect_context main 'This is main'
  expect_context "$FEATURE" "Branch: $FEATURE."
  expect_context "$ODD_BRANCH" 'Branch: a name with characters outside the safe set.'

  echo change >>"$REPOSITORY/src/a.ts"
  expect_context "$FEATURE" '1 uncommitted change(s) in the working tree.'
  : >"$REPOSITORY/src/a.ts"

  test_detached_head
}

main() {
  make_repository
  test_guard_git_on_main
  test_guard_git_pushes
  test_guard_git_hook_skipping
  test_guard_git_config
  test_guard_git_in_worktree
  test_guard_destructive_rm
  test_guard_destructive_rm_plain_text
  test_guard_destructive_rm_quotes
  test_guard_destructive_rm_calls
  test_guard_destructive_rm_variables
  test_guard_destructive_rm_unresolved
  test_guard_destructive_checkout
  test_guard_destructive_git
  test_guard_destructive_in_other_worktree
  test_agent_worktree
  test_fail_open
  test_session_context

  printf '\n%s failure(s), bash %s\n' "$failures" "$BASH_VERSION"
  [[ "$failures" -eq 0 ]]
}

main
