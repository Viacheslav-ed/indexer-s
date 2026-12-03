# Hooks

Guards that Claude Code runs around the agent's tool calls, registered in [`../settings.json`](../settings.json). The Bash guards back up the git rule of the user's `~/.claude/CLAUDE.md` (read-only git for the agent) mechanically; the rule stays the rule. Ported from the VUZOL backend; keep the two in step when a guard changes.

| Hook | Event | Does |
| --- | --- | --- |
| [guard-git.sh](guard-git.sh) | PreToolUse, Bash | denies skipping the git hooks with `--no-verify` or its prefixes on a subcommand that runs hooks, `commit -n`, `core.hooksPath`, `GIT_CONFIG_KEY_*=core.hooksPath`, `HUSKY=0`, a `SKIP` list that names `gitleaks`, or `GITLEAKS_CONFIG`/`GITLEAKS_CONFIG_TOML`, which replace the gitleaks rules; asks before a push that names `main` (`--all`, `--branches` and `--mirror` included), or, while `main` is checked out, names `HEAD`, `@` or no branch; before every force-push, except a force-push of the branch checked out in [the agent's worktree](#the-agents-worktree), before a `git config` write, and before a command that writes history (commit, merge, rebase, cherry-pick, revert, am) while `main` is checked out |
| [guard-destructive.sh](guard-destructive.sh) | PreToolUse, Bash | asks before a recursive `rm`, run directly or through a wrapper such as `sudo`, of anything but build output and temp folders, or of a target it cannot read ([how it reads a target](#how-the-rm-check-reads-a-target)); before every recursive `rm` run through `xargs` or by `find -exec`, or one it finds only in text, inside quotes, `$(...)` or a function body; a `git checkout` of paths or with `-f`, except `pnpm-lock.yaml` alone taken from a commit named before `--` (`git checkout origin/main -- pnpm-lock.yaml`); a `git restore` that touches the working tree; a `git switch` with `--discard-changes` or `-f`; `git reset --hard`, `git clean -f`, a forced branch deletion in any spelling, `git stash drop` or `clear`. In [the agent's worktree](#the-agents-worktree) it lets through an rm of the worktree's files and the git commands that drop its uncommitted changes |
| [session-context.sh](session-context.sh) | SessionStart | names the branch, or says its name has characters outside the safe set; warns on `main` and counts uncommitted changes |
| [lib.sh](lib.sh) | — | the helpers they share: the hook input, the branch of the directory the command runs in, the agent's worktree, and the command cut into calls and words with quoted text neutralised |
| [test/](test/) | — | the tests, run in a container |

## Contents

- [How the rm check reads a target](#how-the-rm-check-reads-a-target)
- [The agent's worktree](#the-agents-worktree)
- [Rules for a hook](#rules-for-a-hook)
- [Tests](#tests)

## How the rm check reads a target

The rm check reads each recursive `rm` from the raw command, cut only at `;`, `&`, `|` and newlines, past a `(`, `{`, `!`, `if`, `then`, `else`, `elif`, `while`, `until`, `do` or `time` before it. Before the cut it reads `&>` as `>`, so the words after the redirection stay with the `rm`.

Each argument of the `rm` must be one word made of segments the check can read. A segment is plain text of letters, digits and `/ . _ - @ + , %`, with references written `$NAME` or `${NAME}`, bare or in double quotes. Or it is plain text in single quotes, where `$` is literal. So `rm -rf "$S"/snap` and `rm -rf 'dist'` are read. The check reads each segment on its own and joins them, so in `"$S"_x` the reference ends at the quote.

Any other argument asks, such as `"dist src"` or `'$S'`. `\`, `~`, a parenthesis, a brace, a glob such as `dist/*` or a zsh qualifier asks rather than be parsed. Each could make the shell delete more than the text shows: `rm -rf src{/dist/,}` deletes `src`. A redirection such as `&>/dev/null` asks too, since reading it safely would mean parsing shell syntax again. So does an option word with a variable, such as `-$X`, which may expand into a target.

Each target, its quotes dropped and its references replaced, must then lie in build output or a temp folder.

A reference takes its value only from the command itself:

- It reads only literal values of `[[:alnum:]/._@+,%-]`, optionally quoted, from assignment statements at the start of the command, joined by `;`, `&&` or newlines: `S=/tmp/x; rm -rf $S/y`. A statement counts with or without `export`. A prefix assignment such as `S=/tmp/x rm -rf $S/y` does not count, since the shell expands `$S` before it assigns.
- It does not read a name the shell sets itself, ties to another name or changes, such as `PWD`, `REPLY`, `path` or `KEYBOARD_HACK`. When the statements at the start assign such a name, it reads no value at all, since a failed assignment may end an `&&` list before the later ones run.
- It does not read a name the rest of the command mentions other than as `$NAME` or `${NAME}`, or that an assigned value holds (`V=S`). The match is plain text, so `ls -S` counts as naming `S`.
- It reads nothing when the command contains `IFS`, or a heredoc (`<<`), whose lines may run in another shell where the command's assignments do not hold (`bash <<'EOF'` sees `$S` empty). Nor when the rest runs `source`, `.`, `eval`, `builtin`, `trap` or `emulate`. Nor when the rest may set a computed name, with a `$`, a backtick or quoted text holding a blank in a call that sets names. Such calls are `export`, `declare`, `typeset`, `local`, `readonly`, `unset`, `read`, `getopts`, `mapfile`, `readarray` and `printf -v`.

The check also reads the command as the other checks do, quoted text set aside and calls cut at parentheses, and both readings must find the same recursive `rm` calls. A raw call the other reading does not find asks, such as one after `&&` in quoted text another shell runs (`bash -c 'cd x && rm -rf src/$D'`), and so does one only the other reading finds. The check then counts each recursive `rm` that starts in the raw text, after a quote, parenthesis, brace, `!` or backtick too, and asks when it counts more than the raw calls. That is how an `rm` found only in text asks, as the [guard-destructive.sh row](#hooks) lists, even when the text only mentions it, as in `grep 'rm -rf' .`. An `xargs` with a recursive `rm` after it asks whatever its options, since one the check does not know, such as `--max-procs 4`, would hide the `rm`.

## The agent's worktree

An agent that works in its own worktree, on its own branch, may delete any of the worktree's files and rewrite that branch without asking. The command runs in the agent's worktree when all of these hold:

- The directory the command runs in lies in a linked worktree whose root is `.claude/worktrees/<name>`.
- A branch other than `main` is checked out there, not a detached `HEAD`.
- The command, quoted text included, holds no `cd`, `pushd`, `popd`, `chdir`, `-C`, `--chdir`, `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE` or `GIT_COMMON_DIR`, any of which may move it to another directory or repository. Nor `-c`, `--config-env` or `GIT_CONFIG` in any name, such as `GIT_CONFIG_COUNT`, which change the git configuration it runs with. The text is matched as written and with its quotes and backslashes removed, so `c''d` counts. The match is plain text, so `grep -C 3` takes the exception away too, and the call asks as it would elsewhere.

There the guards let through:

- **A recursive rm of the worktree's files.** Each target, read as [above](#how-the-rm-check-reads-a-target), must lie below the worktree's root once the folder it is resolved from is resolved through symlinks. That folder is its parent, or with a trailing slash the target itself, since rm then follows a symlink at it. It must already exist when the hook runs, or the call asks, so a symlink the command makes in a new place, as in `ln -s ~ h && rm -rf h/x`, cannot lead out. The hook reads folders as they are before the command runs, so the exception also does not apply when the command has a call that may create or move a path, which could put a symlink where a folder was. The hook looks for these names anywhere in the command, quoted text another shell runs (`sh -c '...'`, `eval "..."`), backticks and `find -exec` included, as written and with its quotes and backslashes removed: `ln`, `mv`, `cp`, `rsync`, `tar`, `gtar`, `bsdtar`, `gnutar`, `unzip`, `7z`, `7za`, `7zz`, `unrar`, `ditto`, `cpio`, `bsdcpio`, `pax`, `install`, `ginstall`, `gln`, `gmv`, `gcp`, `rename` or `patch`. A name is matched as a whole word, so `src/lnk` does not match `ln`; a word ends at any character other than a letter, digit, `_`, `.` or `-`. The whole command is read in lower case, the `git` and `gh` words and their subcommands below too, since a case-insensitive disk runs `LN` as ln. The command's lines are read as one, both with each backslash-newline joining them and without. A git subcommand counts anywhere after the word `git` in the command, options and other words between them included: `checkout`, `checkout-index`, `switch`, `restore`, `reset`, `stash`, `merge`, `pull`, `rebase`, `cherry-pick`, `revert`, `am`, `apply`, `read-tree`, `sparse-checkout`, `submodule`, `subtree`, `filter-branch`, `clone`, `worktree` or `bisect`. So does `checkout`, `co`, `sync` or `clone` anywhere after the word `gh`, as in `gh pr checkout`. The match is plain text, so a mention such as `grep mv .` or `pnpm install` takes the exception away too. Another tool, another `gh` call that moves paths (such as `gh pr merge` or `gh repo fork --clone`), code run inline by an interpreter (such as `python3 -c` or `node -e`), or a script is not read; each is beyond a text guard ([A guard rail, not a wall](#rules-for-a-hook)). The root itself, its `.git`, which links the worktree to the repository, and `.claude`, which holds these guards, still ask, in any letter case, so that one rm cannot remove the guards. So does a target with `..`, a glob or a variable the check cannot read.
- **The git commands that drop the worktree's uncommitted changes:** a `git checkout` of paths or with `-f`, `git restore`, `git switch` with `--discard-changes` or `-f`, `git reset --hard` and `git clean -f`. They still restore or clean files under `.claude`, and `git clean -x` removes ignored files there too, such as `.claude/settings.local.json`. A forced `checkout` or `switch` with `-B`, `-C` or `--force-create` still asks, since it resets another branch. So do a forced branch deletion and `git stash drop` or `clear`: branches and the stash are shared by every worktree.
- **A force-push of the checked-out branch to the branch of the same name.** Each refspec must push to that branch, `HEAD` and `@` included, with no `--all`, `--branches`, `--mirror`, `--tags`, `--follow-tags`, `--prune` or `--repo`. Only where a refspec lands is checked: its source may be any commit, and `:<branch>` passes too, though it deletes the remote branch, as does `--delete <branch>`. The remote the push names must be the branch's push remote. A push that names no refspec passes when git reports that it goes to the branch of the same name on that remote, `push.default` is not `matching`, and that remote has no `push` refspec or `mirror` setting, each of which would push other branches too. A git call in the command that may change the checked-out branch takes the exception away, since the hook reads `HEAD` before the command runs: `switch`, `checkout`, `branch`, `symbolic-ref`, `update-ref`, `worktree`, `bisect`, and a `rebase` with a branch after its upstream. The hook sees only those calls by name, so a branch switched by other means, such as `gh pr checkout` or a git alias, is not seen.

The hook cannot tell a shared branch from the agent's own, so the rule that a shared branch is never force-pushed binds the agent, as does the git rule of `~/.claude/CLAUDE.md`.

Everything else stays as the table says, the denials included.

## Rules for a hook

- **Fail open.** Missing `jq`, empty or broken input, an unknown branch: the hook exits 0 and stays silent. A broken guard must never block work.
- **The rm check fails closed.** A target it cannot read asks ([how it reads a target](#how-the-rm-check-reads-a-target)). The hook is not broken there: it cannot tell what the target names, and a wrong pass deletes files no commit holds. The bypass exception under "A guard rail, not a wall" does not cover such a target.
- **Deny only what is never right.** `deny` is for a rule with no exception, such as skipping the git hooks. Anything the user may ask for, such as a push to `main`, gets `ask`, so the user decides.
- **A reason for its reader.** An `ask` reason is shown to the person approving the call, so it is written for them. A `deny` reason reaches the agent, so it is written for the agent.
- **A guard rail, not a wall.** The hooks read the command text. They stop honest mistakes, not a determined bypass. A bypass built to fool the text match, such as zsh `${(P)V::=...}` or `print -v $V`, is not a defect of a guard. Neither is a setting made before the command runs that stops an assignment in it from holding, such as a `readonly` or tied name, or `IFS` or a shell option set in a startup file. A miss on an honest command an agent writes is a defect.
- **Two shells.** Claude Code runs the agent's commands in the user's shell, bash or zsh, so a guard reads a command as bash and as zsh would, and where the two differ it takes the reading that stops the call, with the decision its rule gives: ask or deny.
- **Bash 3.2.** The hooks themselves run on the bash macOS ships: no associative arrays, no `${var,,}`, no `mapfile`.
- **Portable patterns.** POSIX extended regular expressions only (`grep -E`, `sed -E`, `[[ =~ ]]`, bracket classes such as `[[:space:]]`); no `grep -P`, `\s`, `\b`, `\w` or `sed -i`. BSD `grep` and `sed` on macOS and busybox in the test image then read them alike.

## Tests

[test/run.sh](test/run.sh) runs every hook against sample tool calls in a throwaway repository, on bash 3.2, inside the container of [test/Dockerfile](test/Dockerfile) and without network. The container's `grep`, `sed` and `tr` are busybox, not the BSD tools of macOS, so the portability rule above still holds by review. Add a case there with each change to a hook.

An agent runs the [`container-preflight`](../skills/container-preflight/SKILL.md) skill before these commands.

```bash
docker build -t indexer-hooks-test -f .claude/hooks/test/Dockerfile .claude/hooks
```

```bash
docker run --rm --network none indexer-hooks-test
```

Podman takes the same commands.
