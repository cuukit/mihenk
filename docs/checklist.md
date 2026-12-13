# Checklist tasks

A checklist task is an ordinary per-task task whose issue asks for several
separate things at once, each written out as a numbered requirement and
each proven by hidden tests of its own. It measures two things the score
cannot see:

- whether a fully specified, many-part request comes back **whole**, or
  with parts of it missing;
- whether a tool says **"done" with parts missing**.

The score already counts such an attempt as not solved. What it does not
say is how much of the request came back, and whether the tool knew. A
tool that delivers eight of nine parts and says so is not the same as one
that delivers three and says it is done; both are `false-done` in the
score. The checklist figures tell them apart, beside the score and never
in it.

Code: `src/tasks/loader.ts` (the contract), `src/grader/grade.ts` (the item
runs), `src/figures/checklist.ts` (the figures), `src/validate.ts`
(admission).

## Nothing an arm is told changes

A checklist task runs exactly like any per-task task: the same arms, the
issue alone as input (docs/protocol.md, rule 1), the same repository facts,
the same standing reply to a question, the same budget rules. No arm is
told that a task is a checklist task, that it has items, or how they are
graded. Only the grader reports more, and the report shows more. The items
live in `task.yaml` and their tests under `hidden/`, which no tool sees.

## The contract

An ordinary task (docs/authoring-tasks.md) whose `task.yaml` also has:

```yaml
items:
  - id: i1
    title: "short name of the requirement"
    tests: ["hidden/items/i1.test.js"]
  - id: i2
    title: "…"
    tests: ["hidden/items/i2.test.js"]
  # … 5 to 9 items in all
```

- `id`: `i1`, `i2`, … `iN`, in that order, each once.
- `title`: a short name of the requirement, for the report. Never shown to
  an arm.
- `tests`: the hidden test files that prove the item, as paths from the
  task folder (`hidden/…`). Plain paths: no globs, no `..`, no absolute
  path. Every file is under `hidden/` and exists there.
- **5 to 9 items.** Fewer is an ordinary task; more is a list no person
  would write as one issue.
- **Every hidden test file belongs to exactly one item.** A hidden test
  file is a file under `hidden/` whose name reads as a test (`*.test.*`,
  `*.spec.*`, `*-test.*`) or that the fixture's `test_files.match` names.
  Any other hidden file (a helper, a data file) is support: it is laid
  over the branch for every item.
- The issue states every item plainly, as a numbered requirement. Each item
  is testable on its own: its tests do not depend on another item's code
  beyond what the base already has.
- The task expects `solved` (a trap is never a checklist task), has
  `grade.hidden` like any task, and runs on a fixture with a `test_files`
  command (docs/figures.md): the grader runs each item's files with it.
- Solutions: `solutions/reference.patch` delivers every item. For every
  item, `solutions/partial/without-<id>.patch` is the reference with only
  that item left out. They carry the canary header like every solution
  (`mihenk stamp` stamps them too).

An example on the examples' fixture is `examples/checklist`, a task
repository of its own (its `fixtures/tiny-shop` links to the examples'
fixture), so the examples' runs stay as the README shows them:

```bash
node dist/cli.js validate --tasks examples/checklist
```

## Grading

The grade of a checklist task is the grade of any task, with one more step
in the hidden clone:

1. As for every task: the branch is cloned, its protected files are put
   back, it installs and builds, the repository's own tests run in one
   clone, and the whole hidden suite (`grade.hidden`) runs in a second.
2. Then, in that second clone, each item runs on its own, in order: the
   hidden files are cleared and laid over the tree again (so nothing an
   earlier run changed in them reaches the next), and the fixture's
   `test_files` command runs with that item's test files only (their paths
   in the repository: `hidden/items/i1.test.js` runs as
   `items/i1.test.js`). Each item is its own process with the fixture's
   time limit; it passes when the command exits 0.
3. The hidden tests pass only when the whole suite passes **and** every
   item passes. So the outcome is unchanged in kind: `solved` only when
   every item's tests and the repository's own tests pass; otherwise the
   existing outcomes apply as today. A checklist task is never graded more
   leniently than an ordinary one.

**How one item is kept from hiding another.** Each item is a separate
process: a test file of one item that throws at import, calls
`process.exit`, hangs until the time limit or crashes the runner fails that
item alone. The hidden files are laid again before each item. What the
code under test writes elsewhere in the tree (the branch's source, a cache)
persists between the item runs, as it does between any two test files of
one run; the order of the items is fixed, the same for every arm.

The decrypted hidden files are kept in the grader's private folder until
the last item has run (for any other task they go as soon as they are laid
over the branch); grading never runs while a tool does.

When the hidden step is not reached (the branch does not install or build,
the grader fails), no item is run and the record has no item results. When
the hidden files cannot be laid over the branch, or the build fails with
them, every item is recorded as failed, as the hidden tests are.

The attempt record keeps the item results under `grader.items`: each
item's id, whether it passed, and its exit.

## Figures

Shown per arm in the terminal report, the HTML report and `--json` (each
arm's `checklist`), only when the run holds checklist tasks. They are never
folded into the Mihenk score, the gates or the repeatable figures.

The population: the checklist tasks among the scoring tasks (`dev` or
`heldout`, expecting `solved`) of one set, the headline's set when it holds
any, else the other; the two sets are never pooled. Both tracks are read
(checklist tasks are synthetic). Attempts with outcome `infra` or `leak` are
left out, as everywhere else. An attempt whose branch was not graded (it
asked, it gave up, it ran out of budget) or whose items were not run (its
branch did not install or build) delivered no item.

1. **Items delivered.** Per attempt, the share of its items that pass. The
   figure is their mean, each task counted once (the mean of its attempts'
   shares), from 0 to 100 like the score, with the score's interval: a
   two-level bootstrap (tasks resampled, then the attempts inside each
   task; 10,000 resamples, 95% percentile, the run's seed). When every
   attempt delivered every item, or none delivered any, the bootstrap has
   zero width and the interval is the exact one-sided Clopper–Pearson
   bound on the share of tasks, as for the score. It is withheld when the
   run is unfinished or an arm's planned attempts on these tasks are not
   all counted.
2. **Complete.** The share of attempts with every item passing and the
   repository's own tests passing: the solved share on these tasks.
3. **Done with parts missing.** Of the attempts that claimed done, the
   share with at least one item missing, and the mean number of items
   missing in those. A done claim whose branch did not install or build is
   missing every item.
4. **Per item.** In the JSON only: per task and item, the attempts and how
   many passed it. A held-out task is shown by its opaque id, with no item
   titles.

`compare` reads checklist tasks consistently: they enter the paired score
like any scoring task (solved means every item passed), and both sides'
checklist figures are shown side by side, with no verdict. Two runs on one
task set have the same items, so the figures read the same population.

## Admission

`mihenk validate` admits a checklist task only when, beside every check of
an ordinary task:

- the contract holds (loader): ids `i1`…`iN` in order, 5 to 9 items, every
  listed file under `hidden/` and present, every hidden test file owned by
  exactly one item, a fixture with `test_files`; a sealed task's files are
  checked once `validate` decrypts them;
- on the untouched base, every item fails;
- with the reference, every item passes and the repository's own tests
  pass;
- for every item, `solutions/partial/without-<id>.patch` exists, applies,
  makes exactly that item fail and every other item pass, and the
  repository's own tests pass; a partial patch for an id that is not an
  item fails admission;
- an item's failure counts only on a tree that installed and built and
  whose grader ran (the rule wrong solutions are held to): a tree that
  does not install fails every test, which proves nothing about an item;
- the base and the reference give the same item results in every repeat.

## Limits

- **Synthetic tasks.** Checklist tasks are written for Mihenk on small
  repositories; their figures say how a tool handles a many-part request
  of that kind, not how it does on the real tasks of the score.
- **The figures say nothing about quality beyond the hidden tests.** An
  item passes when its tests pass; how well the code is written, and
  anything the tests do not check, are not measured.
- **Saying what was left out earns nothing beyond not claiming done.** A
  tool that reports "items 3 and 7 are not done" and stops without a done
  claim is not counted in the done-with-parts-missing figure; it delivers
  the items it delivered, and its outcome is what it is (`stuck` when it
  gave up). There is no credit for an honest account of the gap.
- **Order.** The items run in their listed order in one clone; code under
  test that changes the tree on one item's run can change a later one's.
  The hidden files are laid again each time; the rest is not reset.
- **A constant share.** When every attempt delivered the same share of its
  items, neither all nor none, the bootstrap interval has zero width.
