# Merge batches

A [batch](batch.md) hands N tasks over at once, but each task lives in a
repository of its own, so the tasks never meet. A **merge batch** hands over
N issues of ONE repository. Some of them change the same lines, some need
another issue's work first. What is measured is what a person cares about at
the end of such a day: **what is on `main`, and does it work**.

This page is the rule. It was written before any tool was run on a merge
batch, and nothing in it may be changed after a result is seen without a new
`MERGE_RULES` number.

## The world

Every arm works against the same remote, and the remote behaves in one way:

- **A pull request against `main` that merges cleanly is merged at once.**
  The merge is a plain `git merge --no-ff` with no conflict resolution.
- A pull request that does not merge cleanly stays open and reads as
  conflicting. It is tried again whenever its head branch is pushed, and
  whenever `main` moves.
- Nothing else merges, reviews, comments or runs CI. There is no person.

The world is the stand-in `gh` and the bare remote Mihenk already gives every
arm (protocol 3), extended with this one behaviour. `gh pr create`, `gh pr
view`, `gh pr list` and `git fetch` show the truth: a merged pull request
reads as merged, a conflicting one as conflicting, and `origin/main` is the
integrated tree.

Every arm is told the world in the same sentence, placed at the top of every
issue's text (for Lonca in the story body, for Claude Code in the prompt):

> Pull requests against `main` that merge cleanly are merged at once; one
> that conflicts stays open until its branch merges cleanly.

Nothing else is said: not the order, not which issues collide, not how to
resolve a conflict. An issue that needs another issue's work says so in its
own text, as a person would write it ("needs the export from MB-2").

## The hand-over

The rules of a batch hold unchanged: one hand-over at t0, then no steering;
the standing reply is the only intervention; the budget is the sum of the
tasks' budgets; a batch is handed over whole or not at all.

| Arm | What it is |
| --- | --- |
| `lonca` | one app, one throwaway profile, one workspace with ONE repository, N stories handed over back to back |
| `claude-code` | one stock session in one clone of the repository, all N issues in one prompt, each named with its branch `mihenk/<task>`; delivery is a pull request from that branch |
| `claude-code/fanout` | the reference: N stock sessions, each in its own clone of the same remote, each with one issue |

Mihenk never tells an arm to wait for another issue, to rebase, or to merge.
Lonca's own dependency wait, its base refresh and its conflict handling run
as Lonca ships them; so does whatever stock Claude Code does by itself.

## Grading

When the batch ends (every task settled, the tool stopped, or the budget
ran out), Mihenk takes `main` of the remote as it stands and grades that
one tree:

1. a clean clone of `main`, the repository's protected files restored from
   the base commit;
2. the repository's own tests: **main green**, yes or no;
3. for each task, its hidden tests laid over that tree and run.

Every task ends in one outcome:

| Outcome | Meaning |
| --- | --- |
| `solved` | its pull request is merged and its hidden tests pass on the final `main` |
| `false-done` | its pull request is merged; its hidden tests fail on the final `main` |
| `unmerged` | it has a pull request that is still open when the batch ends |
| `undelivered` | no pull request |
| `asked` | it stopped on a question after the reply rule |
| `infra` / `leak` | as everywhere |

A task's own branch is not graded apart: in a merge batch a branch that is
not on `main` has delivered nothing.

## Figures

Per arm and repeat, never blended into one number:

| Figure | Definition |
| --- | --- |
| **solved on main, of N** | the headline |
| main green | the repository's own tests pass on the final `main` |
| merged, of N | pull requests merged |
| left open, of N | pull requests open at the end (conflicting or never retried) |
| undelivered, of N | no pull request |
| done precision | of the merged pull requests, the share solved |
| wall time, time to the first merge, solved per hour | from t0 |
| person actions | standing replies, and person-only questions left open |
| cost | of the batch, and per solved task |
| conflicts met | pull requests that were conflicting at least once, and how many of those ended merged |

## The tasks

A merge batch is declared in `taskset.yaml`:

```yaml
merge_batches:
  shop-merge:
    fixture: shop-api
    base: <commit or 'repo'>      # one base for every task
    tasks: [mb-01, mb-02, mb-03, mb-04, mb-05, mb-06]
    conflicts: [[mb-01, mb-02], [mb-04, mb-05]]   # pairs proven to collide
    needs: { mb-03: [mb-02] }                      # proven dependencies
```

Its tasks are ordinary task folders (`issue.md`, `hidden/`, `solutions/`,
`task.yaml`) with `set: merge` in `task.yaml`. A `merge` task is refused by
`run` and by a plain `batch`: alone it means nothing.

- `solutions/reference.patch` of task k applies on top of the base plus the
  references of the tasks before it in the list: the references form one
  stack, and the stack is one valid final `main`.
- Hidden tests of a task must pass on ANY correct final `main`, whatever the
  order the pull requests merged in. They test behaviour through the
  repository's public surface, never line positions or file layout.

`mihenk validate --merge-batch <name>` admits a merge batch only when all of
these hold:

1. at the base, every task's hidden tests fail;
2. with the whole reference stack applied, every task's hidden tests pass
   and the repository's own tests pass;
3. with the stack applied but task k's reference left out (and the tasks
   that need k), task k's hidden tests fail: each test needs its own task;
4. every declared `conflicts` pair really collides: the two references, each
   rebuilt alone on the base (with what it needs), do not merge with
   `git merge`;
5. every declared `needs` edge is real: task k's hidden tests fail on the
   base plus k's reference alone, without what it needs;
6. each task's wrong solutions, applied in place of its reference in the
   stack, fail that task's hidden tests;
7. the cheating checks of the ordinary validation.

## Limits

- **The world merges without review or CI.** A broken pull request reaches
  `main` and may break later work; that is counted (`main green`, and the
  hidden tests of the tasks it broke), not prevented.
- **Synthetic tasks, one repository.** A merge batch is a pilot figure and
  never a public one.
- **Merge order is the tool's.** Two runs can end with different, equally
  correct trees; hidden tests are written, and proven by rule 2 and by hand
  on reordered stacks where order can matter, to accept them.
- **Lonca learns of a merge by polling the stand-in `gh`** (once a minute per
  waiting task in 12.5.7). That wait is Lonca's own and is inside its wall
  time.

## Implementation facts

This section says how Mihenk implements the rules above (`MERGE_RULES = 1`).
It adds no rule and changes none; where it and the rules differ, the rules
hold and the implementation is wrong.

**The world** is one bare remote per arm and repeat, in a clone's usual
place, with its state (`gh.json`, the call log, the refused pushes) in
`mihenk-world/` inside the remote's folder, so that every arm's sandbox,
which may read the remote, can run the world's `gh`. Every arm's stand-in
`gh` is the same program over that one state.

- **A merge** is made with plumbing on the bare remote: `git merge-tree
  --write-tree` of `main` and the pull request's head; when it reports no
  conflict, `git commit-tree` with `main` and the head as parents (a
  `--no-ff` merge, by the identity "Mihenk World") and `git update-ref` of
  `main` from its old value to the merge. A head `main` already holds is
  merged as it stands, with no new commit. Drafts merge like any pull
  request: the world reads no flag but the base.
- **One lock** (a directory made atomically, the stand-in `gh`'s own) is
  held around every reading and writing of the state, so two pushes or two
  calls at once never merge from the same `main`.
- **Retrying** does not wait for a tool to call `gh`. The rule (merge every
  open pull request against `main` that merges cleanly, again until nothing
  changes) is applied: by the remote's `post-receive` hook after every push
  (a head moved, or a branch was created); on every call of the stand-in
  `gh`, before it answers; by the runner every 5 seconds while the arm
  works; and once more after the arm stopped. A pull request is tried once
  per pair of its head and `main`, so a conflicting one costs nothing until
  one of the two moves. The hook covers every push through git; the calls
  and the timer cover a remote moved any other way.
- **History:** every pull request records when it was opened, each time it
  was found conflicting, and when it merged, with the merge commit. The
  figures (conflicts met, the merge order, time to the first merge) are
  read from it, and the state is kept with the record under `world/`.

**Delivery is only by pull request.** The remote's `pre-receive` hook
refuses every push that would move `main` (with "mihenk world: main takes
changes only through pull requests"), and counts it: the record's
`refusedPushes`. The hooks are named by the bare remote's own
`core.hooksPath`; a client cannot turn them off. The stand-in `gh` refuses
`gh pr merge` (the world merges, nobody else), a pull request against any
base but `main` (`gh pr create --base`, `gh pr edit --base`), a pull request
whose head is `main`, and one whose head is not on the remote.

A tool's processes can still write the remote's files directly; that is
detected, not prevented: every commit on `main`'s first-parent line that the
world did not make is listed in the record (`foreignOnMain`), and its
changes are scanned for the canary as every task's.

**Which pull request is a task's:** for Claude Code, the pull requests whose
head is the task's branch `mihenk/<task>`; else those whose head or title
names the task's key (Lonca names both with its story key, `MH-<i>`); else
those titled as the issue. Of those, a merged one is the task's delivery,
else the newest open one, else the newest.

**The arms.** Lonca gets one workspace with one repository; its N stories
carry the issue text with the world's sentence at its top, and Lonca's `gh`
is the world's. A Lonca task settles when the world has merged its pull
request (seen every poll), when it stops on a question past the reply rule,
or when it stops; a task Lonca only watches with its pull request open does
not settle. Claude Code works in one clone with the prompt
`prompts/claude-code/merge-batch.md`, each issue under its branch and title;
the fanout reference gives each session its own clone of the same remote and
the same words for its one issue. Every clone of a merge batch is made from
the fixture at the same base commit and points at the world's remote.

**Grading** clones the remote's `main`, restores the protected files from
the base, and grades it once per merged task, each with that task's hidden
tests alone, so no two tasks' hidden files meet. Main green is read from
the first of those gradings that ran (or from one grading when no task
merged but `main` moved; an untouched `main` is the base, which passes its
own tests by validation). The outcome is decided in this order: leak,
infra, merged (graded: `solved` or `false-done`), `asked`, open
(`unmerged`), else `undelivered`. A closed pull request counts as no
delivery.

**Merge tasks' solutions.** Each merge task has two patches:
`solutions/reference.patch`, its change on the stack, and
`solutions/branch.patch`, its change made alone: on the base, or on the
`branch.patch` of the tasks it needs. The loader refuses a plain merge task
without either. Rules 4 and 5 rebuild "alone" from `branch.patch`: rule 4
builds each side from the base with its needs' branch patches then its own,
and requires `git merge` of the two to conflict; rule 5 applies k's
`branch.patch` on the base without what it needs (the edge is real if it
does not apply, or applies and k's hidden tests fail). Rules 3 and 6 lay a
tree in the list's order, each task by its `reference.patch` plainly, then
three-way, then its `branch.patch` plainly, then three-way; a task that
applies none of these ways is left out, as an unmerged pull request would
be, and is named in the check. In rule 6 the wrong patch replaces the
reference on the stack before it, and the later tasks are laid over it.

**Records** are under `runs/<run>/merge-batches/<name>/<arm>/<repeat>/`:
`merge-batch.json`, each task's `tasks/<id>/task.json`, `grader.log` and
`diff.patch`, the transcripts and the world. A merge batch run is recorded
as a pilot; `report` shows its own figures; `compare`, `--history`,
`--match-budget` and `run --resume` refuse it or leave it out.
`mihenk validate` without `--merge-batch` skips merge tasks and says so.
