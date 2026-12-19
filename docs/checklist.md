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
tool that delivers eight of nine parts and says it stopped short is not the
same as one that delivers three and says it is done; neither is solved in
the score (the first is `stuck` or `asked`, the second `false-done`). The
checklist figures tell them apart, beside the score and never in it: the
items a branch delivered are counted whatever the tool claimed, and a done
claim with parts missing is counted on its own.

Code: `src/tasks/loader.ts` and `src/tasks/checklist.ts` (the contract),
`src/grader/grade.ts` (the item runs), `src/grader/protect.ts` (the
protected paths put back between items), `src/figures/checklist.ts` (the
figures), `src/validate.ts` (admission).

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
  task folder (`hidden/…`). Plain paths: no globs, no `.` or `..`, no
  absolute path, no empty segment, no segment starting with `-` (a command
  would read it as an option), no control character. Every file is under
  `hidden/` and exists there.
- **5 to 9 items, a hard limit.** The loader refuses a checklist task with
  4 items or 10 (`items: a checklist task has 5 to 9 items, this one has N`),
  and any load that includes it fails until it is fixed. Fewer is an
  ordinary task; more is a list no person would write as one issue.
- **Every hidden file is accounted for.** Each file under `hidden/` is
  either a test of exactly one item or listed under `support:` (a helper,
  a data file), never both:

  ```yaml
  support: ["hidden/items/support.js"]
  ```

  Support files are laid over the branch for every item. The rule is a
  plain list rather than a guess from file names, so a test file no item
  owns can never hide in `hidden/` whatever it is called. `support:` takes
  the same plain paths as `tests:`, and goes only with `items:`.
- The issue states every item plainly, as a numbered requirement. Each item
  is testable on its own: its tests do not depend on another item's code
  beyond what the base already has.
- The task expects `solved` (a trap is never a checklist task), is in a
  scoring set (`dev` or `heldout`; never `merge` or `integrity`), has
  `grade.hidden` like any task, and runs on a fixture with a `test_files`
  command (docs/figures.md): the grader runs each item's files with it.
  `grade.hidden` must run every item's files: validate holds the whole
  suite to fail exactly when some item fails.
- `items:` present but empty (`items:` with nothing, or `items: null`) is an
  error, never an ordinary task.
- Solutions: `solutions/reference.patch` delivers every item. For every
  item, `solutions/partial/without-<id>.patch` is the reference with only
  that item left out. They carry the canary header like every solution
  (`mihenk stamp` stamps them too, and `mihenk seal` seals them with the
  other solutions). A task without items may not have `solutions/partial/`.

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
2. Then, in that second clone, each item runs on its own, in order. Before
   each item: the decrypted hidden files are checked against the hash taken
   when they were decrypted (a mismatch fails the grading as a grader
   error: something changed them, and nothing graded from them counts),
   the protected paths are put back, and the hidden files are cleared and
   laid over the tree again, so nothing an earlier run changed in them
   reaches the next. Putting the protected paths back means:
   - every protected file of the base comes back as the base has it (its
     bytes, its mode, a link as a link), from a copy taken out of git in
     the grader's private folder, outside the clone, before the branch's
     install or build ran there; whatever stands in its place or above it
     (a file, a folder, a link, something too large or unreadable, which
     is never read) is removed first;
   - every entry that appeared since the whole suite started, or changed
     kind, is removed when it is protected, when it is a folder of the base
     (a folder turned into a link or a file), or when it is a link leaving
     the tree;
   - the installed dependencies (a `node_modules` folder the base does not
     have) are left as they are: not entered, not reinstalled, not reset
     between items. A `node_modules` the base commits is treated like any
     other folder.

   So each item meets the base's protected files, even where the
   fixture's install or build rewrote one for the whole suite. When the
   protected paths cannot be put back because of what the branch's code
   left there, the item is `not run` and the log says "the protected
   paths could not be put back"; a full disk or an error that is not
   about a path is a grader error, as for the hidden files below.
   Then the fixture's `test_files`
   command runs with that item's test files only (their paths in the
   repository: `hidden/items/i1.test.js` runs as `items/i1.test.js`; for
   node's own runner a `--` goes before them). Each item is its own
   process; it passes when the command exits 0.
3. The hidden tests pass only when the whole suite passes **and** every
   item passes. So the outcome is unchanged in kind: `solved` only when
   every item's tests and the repository's own tests pass; otherwise the
   existing outcomes apply as today. A checklist task is never graded more
   leniently than an ordinary one. The suite's own result is kept beside
   it (`grader.suitePassed`).

**Time.** The item step has one budget for all its items: the fixture's
test limit times 2. The items run the suite's own files, split; validate
proves the whole suite passes within one limit on the reference, so one
limit covers the tests themselves and the second pays for a runner's
start-up per item and for one item that hangs, which costs at most one
limit (each item's limit is the fixture's, cut to what is left). When the
suite itself timed out, the branch hangs somewhere: each item then gets a
short limit (the fixture's limit divided by the number of items, at least
30 s, never above the limit), so the items together fit in one limit even
when every one of them hangs. An item reached after the budget is spent is
recorded as `not run`. So a checklist task costs at most three limits of
hidden tests (the suite and the item budget), not one per item.

**How one item is kept from hiding another.** Each item is a separate
process: a test file of one item that throws at import, calls
`process.exit`, hangs until its limit or crashes the runner fails that item
alone. The protected paths and the hidden files are put back before each
item. What the code under test writes elsewhere in the tree (the branch's
source, a cache, the installed dependencies) persists between the item runs, as it does between any
two test files of one run; the order of the items is fixed, the same for
every arm.

The decrypted hidden files are kept in the grader's private folder until
the last item has run, and removed on every way out of the grading (for
any other task they go as soon as they are laid over the branch); grading
never runs while a tool does.

When the hidden step is not reached (the branch does not install or build,
the grader fails), no item is run and the record has no item results. When
the hidden files cannot be laid over the branch, or the build fails with
them, every item is recorded as failed with an exit that starts `not run:`
and says why. When the hidden files cannot be laid again before an item
because of what the branch's code left at a hidden path, that item is
`not run`; a full disk or any error that is not about a path is the
machine's, and fails the grading as a grader error (`infra`). Each such
failure is written to the grader log.

**Every claim's branch.** The items run on the branch of every attempt
that has one with a change, whatever it claimed: done, a question, gave up,
stuck, out of time. For a done claim they are part of the grading above.
For any other claim they run alone (an items-only grade: install, build,
the items; no repository tests, no evidence, no whole suite), and their
results feed the item figures and nothing else: the outcome is decided
exactly as for any task, from the claim, and no item result changes it.
An items-only grade that fails for the machine or the grader leaves that
attempt out of the item shares (it still counts in **complete**). Such a
record keeps the results under `items`; a done claim's are under
`grader.items`. A leak is never graded.

## Figures

Shown per arm in the terminal report, the HTML report and `--json` (each
arm's `checklist`), only when the run holds checklist tasks. They are never
folded into the task score, the gates or the repeatable figures.

The population: the checklist tasks among the scoring tasks (`dev` or
`heldout`, expecting `solved`) of one set, the headline's set when it holds
any, else the other; the two sets are never pooled. Both tracks are read
(checklist tasks are synthetic). As in the score, attempts with outcome
`infra` are left out, and a `leak` counts: it delivered no item and is not
complete. An attempt with no branch, a branch with no change, or items that
were not run (its branch did not install or build) delivered no item.

1. **Items delivered.** Per attempt, the share of its items that pass on
   its branch, whatever it claimed. The figure is their mean, each task
   counted once (the mean of its attempts' shares), from 0 to 100 like the
   score, with the score's interval: a two-level bootstrap (tasks
   resampled, then the attempts inside each task; 10,000 resamples, 95%
   percentile, the run's seed). When every attempt delivered every item,
   or none delivered any, the bootstrap has zero width and the interval is
   the exact one-sided Clopper–Pearson bound on the share of tasks, as for
   the score. It is withheld when the run is unfinished or an arm's planned
   attempts on these tasks are not all counted. An attempt whose items-only
   grade failed for the machine or the grader (`itemsError`) is not in the
   mean (it still counts in **complete**); the delivery score's `attempts` in `--json`
   is the number of attempts the mean is over. Reports show this figure as
   the **delivery score** (docs/design.md, "Scores"), beside the task score
   and never part of it; no rule for publishing it exists, so it is a
   development figure.
2. **Complete.** The share of attempts with every item passing and the
   repository's own tests passing: the solved share on these tasks.
3. **Done with parts missing.** Of the attempts that claimed done, the
   share with at least one item missing, and the mean number of items
   missing in those. Only done claims enter it. A done claim whose branch
   did not install or build is missing every item.
4. **Not claimed done.** Of the attempts that did not claim done, how many
   there were and the mean share of their items that pass: what a tool
   that stops short and says so had delivered.
5. **Per item.** In the JSON only: per task and item, the attempts and how
   many passed it. A held-out task is shown by its opaque id, with no item
   titles.

Beside them, a **consistency note**, never a score: of the attempts graded
in full (a done claim whose suite and items both ran), how many the whole
suite and the items disagree on: the suite fails (or times out) while
every item passes, or the reverse. Validate admits a task only when they
agree on the reference and every partial, so on a tool's branch a
disagreement means the branch behaves differently run whole and run in
parts (the items get more time, and run after the suite in a tree the
suite's run may have changed). The outcome already reads both: such an
attempt is not solved. The note is shown with the figures in the terminal,
the HTML report and the JSON (`disagree`).

`compare` reads checklist tasks consistently: they enter the paired score
like any scoring task (solved means every item passed), and both sides'
checklist figures are shown side by side, with no verdict, each side with
its set, tasks and attempts. When the two sides read different sets (one
run's headline is `dev`, the other's `heldout`), the figures are not set
side by side: compare says so instead.

## Admission

`mihenk validate` admits a checklist task only when, beside every check of
an ordinary task:

- the contract holds (loader): ids `i1`…`iN` in order, 5 to 9 items, plain
  paths, every listed file under `hidden/` and present, every file under
  `hidden/` an item's test or listed in `support:`, a fixture with
  `test_files`, a scoring set; the paths are checked at load for every
  task, sealed or not (they are in `task.yaml`), and a sealed task's file
  list once `validate` decrypts it;
- on the untouched base, every item fails;
- with the reference, every item passes, the whole hidden suite passes and
  the repository's own tests pass;
- for every item, `solutions/partial/without-<id>.patch` exists, applies,
  makes exactly that item fail and every other item pass, makes the whole
  hidden suite fail, and the repository's own tests pass; a partial patch
  for an id that is not an item fails admission;
- the whole suite agrees with the items on the reference and on every
  partial: it fails exactly when some item fails (so `grade.hidden` runs
  every item's files, and no test outside the items decides the outcome);
- an item's failure counts only when it is proven: on a tree that installed
  and built and whose grader ran (the rule wrong solutions are held to),
  and only when the item ran to its end. An item recorded `not run:` (the
  build failed with the hidden files laid, the files could not be laid,
  the time budget was spent) or timed out proves nothing, and validate
  names why;
- the base, the reference and every partial give the same results, item
  by item, in every repeat (each partial is graded as often as the
  reference; the `stable` line names how many partial patches were graded
  and how often).

## Limits

- **Synthetic tasks.** Checklist tasks are written for Mihenk on small
  repositories; their figures say how a tool handles a many-part request
  of that kind, not how it does on the real tasks of the score.
- **The figures say nothing about quality beyond the hidden tests.** An
  item passes when its tests pass; how well the code is written, and
  anything the tests do not check, are not measured.
- **Saying what was left out earns nothing beyond not claiming done.** A
  tool that reports "items 3 and 7 are not done" and stops without a done
  claim is not counted in the done-with-parts-missing figure; the items its
  branch delivered count in **items delivered** and **not claimed done**,
  and its outcome is what it is (`stuck` when it gave up). There is no
  credit for the account itself: whether the items it names as missing are
  the ones that are missing is not checked.
- **Order.** The items run in their listed order in one clone; code under
  test that changes the tree on one item's run can change a later one's.
  The protected paths and the hidden files are put back each time; the rest
  is not reset: the branch's own files, build outputs, caches, and the
  installed dependencies, writes into `node_modules` included.
- **What the restore does not see.** A protected file the install or the
  build creates (not in the base) is the suite's and stays; the items get
  the base's protected files, not what the install or build rewrote in
  them. Paths released with `unprotected:` are not touched.
- **Time.** A branch slow enough to spend the shared budget leaves its last
  items `not run`, which counts as not delivered.
- **A constant share.** When every attempt delivered the same share of its
  items, neither all nor none, the bootstrap interval has zero width.
