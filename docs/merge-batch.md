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
