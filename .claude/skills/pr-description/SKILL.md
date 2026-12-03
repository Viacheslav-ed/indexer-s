---
name: pr-description
description: Drafts a pull request's title and description for this repository, for the user to paste or pass to `gh pr create` themselves. Use it whenever drafting or rewriting a pull request's title or description, on its own or after pre-pr.
---

# Pull request title and description

The agent drafts the text and gives it to the user; it opens and edits no pull request itself (the git rule of `CLAUDE.md`). When the pull request is squash-merged, the title becomes the commit's subject and the description its body: two readers, the reviewer now and whoever runs `git log` in a year.

## Title

`<type>(<scope>)?: <summary>`. The type is one of `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `chore`. The summary is imperative, lower-case, without a full stop, at most 72 characters, and says what the change does: `feat(rpc): balance requests across all healthy providers`.

## Description

Plain Markdown that reads well both on GitHub and as a commit body. No `##` headings.

1. **Why**, in one or two sentences: what the change makes possible or fixes, readable without the diff.
2. **What changed**, as bullets: one observable change per bullet, the point first and the mechanism after it. The first bullet is the change in behaviour; moves, renames and wiring come later. Symbols and paths in backticks, never at the start of a bullet.
3. **Measured**, only when the change is about speed: the figure before and after, and how it was measured. An estimate is called an estimate.
4. **Notes**, only when a reviewer must know something: a deliberate limit, a follow-up, an open question.
5. **Tested:** followed by bullets naming each kind of check that actually ran — `Unit:`, `E2E:`, `Locally:`, `CI:` — with what it covered. Leave out what did not run. When nothing says how the change was tested, ask the user before writing this part.
6. The attribution line: `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## What to avoid

- A wall of text, or a bullet that joins unrelated changes with semicolons.
- File-by-file narration; the diff already shows the files.
- Praise of the change: "robust", "clean", "massively improves".
- The title said again as the first sentence.
- A testing or speed claim nobody witnessed; a thin honest line beats a padded one.
