# Writing

How an agent writes the documents, prompts and pull request descriptions of this repository. Code comments follow the comment rule of the user's `~/.claude/CLAUDE.md`.

## Where text lives

- A rule, name, number or decision is stated in one place. Other places link to it and do not repeat its conditions.
- A change to a rule, name or number changes, or links, every place that states it.
- A rule names the class, never today's members: "every reviewer", not a list of the current ones.

## Rules and their conditions

- One condition per sentence. A rule with several conditions or exceptions is a list.
- No pronoun with two possible referents, and no negation or modifier whose scope is unclear.
- A rule says whether it binds: no "should" or "may" that may or may not be a rule, and no open limit such as "large" or "soon".

## Claims

- A sentence about a file, code, a check or a document says only what that thing does now, checked by reading it.
- A figure about speed, latency or throughput names how it was measured, or says it is an estimate.

## Plain writing

- Short sentences in plain words. Each paragraph says one thing.
- No filler, no praise, no restating what a link already says.
- A rule says why when the why is not obvious.

## Links

Every relative link points at a file that exists and every anchor at a heading that exists.

## Prompts

Agent and skill instructions say who does what, in which order, with what input and output, and what is forbidden.
