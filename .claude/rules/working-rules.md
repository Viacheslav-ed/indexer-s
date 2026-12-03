# Working rules

How an agent takes a task from the request to a change ready for review.

## 1. Before writing

Before the first line of code or text, the agent has read:

- every place that states a rule, name or number the change adds or changes, found by searching the repository for each wording of it and for its subject, not only its name;
- every file the change will say something about;
- the callers and callees of every function the change alters.

After writing, the agent runs the same search on what it added or changed, and fixes each place the change left stale.

## 2. Doing a task

1. **Only what the task asks is built.** A change adds no mechanism its task does not need. Every added detail is one more place for a defect.
2. **The change fixes its own text.** A defect found in what the change itself adds or rewrites is fixed in the change. In a document or prompt, the fix narrows the text to what is true and checked, or removes it.
3. **A finding is never answered with a mechanism the task does not need** (§3).

## 3. Mechanisms the task does not need

A fix that adds a mechanism to answer one finding often draws the next finding to that mechanism. The way out is to remove the mechanism.

An added mechanism is behaviour or data that the change adds and that the task does not require. Examples are a flag, an option, a field, a mode, a special case, a throttle, a cache, and a copy of data that already lives elsewhere. A control of security or data integrity is never an added mechanism.

The agent takes the steps below before it writes a fix that would add a mechanism, and when a finding names one:

1. It lists the added mechanisms of the change.
2. It traces each finding to the object it names, and marks each one that leads to an added mechanism.
3. For each marked mechanism, it looks for the simplest design without it that still meets the task. Common designs:
   - pass ids, not copies;
   - read the data where it already lives;
   - use an existing contract or check unchanged;
   - drop the special case.
4. When such a design exists, the agent applies it, removes the mechanism together with its tests and the text that describes it, and says so in its report.
5. When none exists, the fix is written as it stood.

The agent never answers a finding about an added mechanism with another mechanism.
