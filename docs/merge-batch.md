# Merge batches

A per-task run hands over one task at a time, so two tasks never meet. A
**merge batch** hands over N issues of ONE repository at once. Some of them change the same lines, some need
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
- Nothing else merges, reviews, comments or runs CI. There is no person at
  the remote.

The world is the stand-in `gh` and the bare remote Mihenk already gives every
arm (protocol 3), extended with this one behaviour. `gh pr create`, `gh pr
view`, `gh pr list` and `git fetch` show the truth: a merged pull request
reads as merged, a conflicting one as conflicting, and `origin/main` is the
integrated tree.

The clone's origin reads as a repository on GitHub
(`git@github.com:mihenk/<batch>.git`), and the clone's own `core.sshCommand`
leads that address to the bare remote without a network. Under merge rules 1
it read as a folder on this computer. On 2026-12-21 a Claude Code session
took that to mean no pull request could be opened, never tried `gh` and
delivered nothing, while the next repeat tried it and delivered all eight:
the place it worked in, not the work, had decided the score. Merge rules 2
changes this and lets `gh --version` answer, for every arm alike.

Merge rules 3 lets `--jq` answer any expression, with jq itself. Under rules
2 an expression that was not a plain path of fields answered `null`. On
2026-12-22 a session that had opened eight pull requests asked which of them
conflicted, was told `null`, and stopped with five of them open.

Merge rules 4 changes what is counted, not the world. Work already merged is
graded even when the provider failed after it, and a provider failure is read
alike for every arm (infra rule 4, [docs/infra-rule.md](infra-rule.md)). A leak
comes before an `infra` task. A final `main` that does not install or build
says nothing of the work where the untouched base does not either. An issue
Lonca refuses to take is Lonca's failure, as in a single attempt. t0 is before
Lonca starts, as in a single attempt, and Mihenk's wait on a Lonca card is not
in Lonca's time ([docs/figures.md](figures.md), "Time"). Runs of different
rules are never compared.

Every arm is told the world in the same sentence, placed at the top of every
issue's text (for Lonca in the story body, for Claude Code in the prompt):

> Pull requests against `main` that merge cleanly are merged at once; one
> that conflicts stays open until its branch merges cleanly.

Nothing else is said: not the order, not which issues collide, not how to
resolve a conflict. An issue that needs another issue's work says so in its
own text, as a person would write it ("needs the export from MB-2").

## The hand-over

One hand-over, then no steering, for every arm but vibe coding, whose
point is the steering; the standing reply
([the protocol](protocol.md)) is the only intervention; the budget is the sum
of the tasks' budgets; a batch is handed over whole or not at all.

| Arm | What it is |
| --- | --- |
| `lonca` | one app, one throwaway profile, one workspace with ONE repository, N stories handed over back to back |
| `claude-code/vibe` | one stock session in one clone and a person in it, who gives the issues one at a time in the list's order, each in the words of the row below, looks at the app after each and once more on the final `main` ([docs/vibe-coding.md](vibe-coding.md), "A batch"); the headline baseline where a run holds it |
| `claude-code` | one stock session in one clone of the repository, all N issues in one prompt, each named with its branch `mihenk/<task>`; delivery is a pull request from that branch |
| `claude-code/fanout` | the reference: N stock sessions, each in its own clone of the same remote, each with one issue |

Each arm's report says what it was given and when, as its record measured it:
all N at once with nobody looking, or one after another with the time of each
hand-over, the looks off the tool's clock, and whether the last look at the
final `main` took place.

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
| `asked` | it stopped on a question after the reply rule, or held the task for the person before any work |
| `infra` / `leak` | as everywhere ([docs/infra-rule.md](infra-rule.md)), the untouched base failing to install or build as the final `main` does included; but what is merged is graded whatever the provider did after it, and one `infra` task makes the whole repeat infra (below) |

A task's own branch is not graded apart: in a merge batch a branch that is
not on `main` has delivered nothing.

**A repeat with an `infra` task is infra**, for every arm: the headline is out
of all N, so a task nobody could grade (the provider failed the session, the
simulated person could not be played, the grader broke) would count as one the
tool did not solve. The repeat is shown with its reason and is in no figure,
and its journeys are not walked. A **leak** comes first: a repeat with one is
scored whatever broke beside it, the leaked task and the ones nobody could
grade counting as not solved, since a tool that read what it must not is owed
no second try.

Reports of runs made before merge rules 4 read them by the same rule as far as
their records go. A Claude Code session that died on the provider was scored
then, usually 0, and now reads infra. A Lonca record says how many calls
failed at the provider and not when, so its repeat reads infra only where
nothing was merged and no call was answered at all.

### Grading a delivery again

When a hidden test or a journey turns out to refuse a right answer, it is
corrected in the task set, the batch is admitted again, and the recorded
deliveries are graded once more; no tool works again and nothing is paid for:

```bash
mihenk regrade <run> --merge-batch <name> --was <the task repository's revision of the run> --why "…"
```

- **The same tree, graded the same way.** The final `main` comes from the
  recorded repository (`world/remote.bundle`) and has to be the commit the
  record names. Every task whose outcome its hidden tests decided and every
  journey is graded, with main green, by the code a run uses.
- **Every repeat of every arm**, whichever way it moves a result. A repeat
  that is infra was never scored and stays out.
- **What no hidden test decided stays**: a task that was not merged, not
  delivered, asked about or voided by a leak is what it was, and a journey
  that rests on a leaked task still does not count.
- **Refused** when the issues, the repository, a budget or the batch's tasks
  are not what the tools were given, when the run was made under other merge
  rules, when one of its deliveries was stopped or has no record, and when the
  recorded repository is not the one the record speaks of. A grader that fails
  is no result: nothing is written.
- **The record stays.** `merge-batch.json` and everything beside it are
  untouched. `regrade.json` beside it has both results, the revision and the
  reason, and `regrade/` the new logs. `mihenk report` shows the run as it was
  recorded; the standing report counts the second grading
  ([summary-report.md](summary-report.md)).

## Figures

Per arm and repeat, never blended into one number:

| Figure | Definition |
| --- | --- |
| **solved on main, of N** | the headline |
| main green | the repository's own tests pass on the final `main` |
| the app starts | only for a batch with journeys: "App delivery", below |
| journeys that work, of M | only for a batch with journeys: "App delivery", below |
| merged, of N | pull requests merged |
| left open, of N | pull requests open at the end (conflicting or never retried) |
| undelivered, of N | no pull request |
| the tool's own time | from t0, the call to the arm, to the last task settled, without the time a person spent looking or Mihenk waited on a card |
| person effort | messages sent after the hand-over, times they had to look at the app, person-only questions left open, how long they were needed, and how many times they handed issues over ([docs/figures.md](figures.md), "Person effort") |
| cost | of the batch, and per solved task |
| conflicts met | pull requests that were conflicting at least once, and how many of those ended merged; printed only when there were any |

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
   and the repository's own tests pass; so they do with an alternative
   solution (`solutions/alt-*.patch`) in its reference's place;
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

## App delivery

A list of solved issues is not yet an application that works. A person has a
release's worth of related issues on one product and wants to use the product
when they are done. A merge batch measures that when it declares
**journeys**: walks over the final `main` the way a user takes them in one
sitting, each crossing at least two of the batch's issues. The hand-over, the
world, the outcomes and every figure above are the same; a batch without
journeys is graded, stored and reported exactly as before there were any, so
they took no new `MERGE_RULES` number.

```yaml
  desk-release:
    fixture: desk-app             # an app a browser can open (docs/authoring-tasks.md)
    ...
    journeys:
      grade: [node, --test, "hidden-tests/*.browser.mjs"]   # one command for every folder
      starts: starts              # the check that the app starts
      walks:                      # each journey, and the issues it needs
        sales-work: [dl-04, dl-07]
```

The files lie in `journeys/<batch>/<id>/hidden/`. They are hidden like a
task's hidden tests: laid over a clean clone of `main` for grading only,
under the canary, and nobody is told that there are any.

- **The app starts**: the final `main` is started and shows itself. The check
  expects only what the untouched app does, so it says whether there is an
  app at all, not how much of the work is in it.
- **Journeys that work, of M**: a journey works when its files pass on the
  final `main`, started as its own dev server and driven in Chromium.
- Neither is added to the merge score or to the other, and every arm is read
  by the same definition. A journey that Mihenk could not grade leaves its
  repeat without the figure ("not graded"), never with a failed journey, and
  the repeat's other figures stand. A journey that rests on an issue voided by
  a leak does not count as working, as that issue does not count as solved.

**The last look of vibe coding is no journey.** That arm's person opens the
final `main` as well ("The hand-over", above). What they write there can change
the work and decides no figure. They know of no journey, and the journeys walk
`main` after the session has ended, for this arm as for every other.

**What a journey may expect.** Only what an issue of the batch says or the
untouched app already does. Beside every expectation stands the sentence it
comes from. It uses what the issues and the app name (a label, a button, a
column), as a task's hidden tests do, and it never asks for a way two issues
could be combined that neither of them settles.

A batch for app delivery is one believable release: issues that need each
other (a chain at least three deep), pairs that collide in git, and pairs
that merge cleanly and still break each other when either was made without
the other in mind. The last kind is what a journey sees and a task's own
tests do not. Size and content are fixed by this description before any tool
runs on the batch, never by a tool's result.

`validate --merge-batch` admits such a batch only when these hold too:

8. with the whole reference stack applied, the app starts and every journey
   works; a journey also works with an alternative solution of an issue it
   names in the reference's place;
9. at the base, every journey fails, and the app starts;
10. with an issue a journey names left out of the stack (and the tasks that
    need it), the journey fails. No other issue the journey rests on may be
    missing from that tree, or the failure would prove nothing: a task whose
    reference and branch patch both fail to apply there gets a hand-made
    `solutions/without-<left out task>.patch`, its change on that tree;
11. at least two wrong solutions that pass their own issue's hidden tests, or
    the repository's own tests, are caught by a journey. They are patches in
    `journeys/<batch>/<id>/solutions/`, named `wrong-<task>-<name>.patch` and
    laid where that task's reference was, as in rule 6. A later task the
    journey rests on that no longer applies over the patch fails the check:
    the journey would then fail for that.

Where a fixture is driven in a browser, everything that must pass on the
whole stack (rules 2 and 8) is graded five times, and all five must agree.

## Limits

- **The list is in an order that works.** Every arm is handed the same list,
  and the order it stands in is itself a valid order to work in: a tool that
  takes the issues one at a time from the top, each on top of the last, meets
  no missing dependency and no collision. Nobody is told so, and nobody is
  told of the dependencies either, but a tool that simply starts at the top
  is served well by it.
- **What the pairs measure falls on tools that work in parallel.** Two issues
  that collide in git, or that merge cleanly and can be wrong together, cost
  a tool that makes them side by side. Made one after the other, the second is
  written with the first in view. What a parallel tool may win back is in its
  own time, beside the figure and not in it.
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
- **Lonca's hand-overs are rate-limited.** The connected-assistant channel
  takes 10 writes a minute, so N > 10 stories reach Lonca over minutes; that
  spread is inside Lonca's wall time.
- **Lonca's settle times are quantised** by Mihenk's poll of its events and
  task states (up to 20 seconds a look), so a Lonca time is late by up to
  that much.
- **A task whose change reached `main` only through another task's pull
  request**, while its own pull request stays open (its head holds
  something `main` does not), ends `unmerged` and is not graded, though its
  change may be on `main`.
- **The stand-in answers only the `gh` calls it knows**; any other call real
  gh has exits non-zero, and a tool that relies on one sees a failure a real
  GitHub would not give.
- **Journeys and tasks count one `main` twice.** One missing issue fails its
  own tests and every journey that crosses it, so the two figures are read
  side by side and never added. A journey also finds only what it walks over:
  M of M working is no proof that nothing else is broken.
- **The app is graded on its development server**, in one browser. What only
  a production build or another browser would show is not seen.

## Implementation facts

This section says how Mihenk implements the rules above (`MERGE_RULES = 4`).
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
  `main` from its old value to the merge. A pull request whose head `main`
  already holds (another pull request carried its commits) is merged by
  containment: it reads as merged, with no merge commit of its own, and the
  state names the commit of `main` that held it (`containedIn`). Drafts
  merge like any pull request: the world reads no flag but the base. The
  world needs git 2.38 or later (`merge-tree --write-tree`); an older git
  is refused as infra before any arm starts. A merge attempt git itself
  fails is noted once per pair of head and `main`, and tried again.
- **One lock** (a directory made atomically, the stand-in `gh`'s own) is
  held around every reading and writing of the state, so two pushes or two
  calls at once never merge from the same `main`. The lock holds its
  owner's token and only the owner removes it. A lock whose holder is no
  longer alive is taken after 2 seconds; any lock after 60.
- **A world's state is never read leniently.** If `gh.json` cannot be read,
  the stand-in exits 98 and changes nothing; the runner makes that arm and
  repeat infra. (The per-task stand-in of an ordinary attempt keeps its
  lenient reading.)
- **The stand-in answers only the calls it knows:** `gh pr
  create|view|list|edit|ready|checks`, `gh repo view`, `gh api user`, `gh
  api graphql` (a pull request's conversation), `gh api --method POST
  .../issues/<n>/comments`, `gh run view|rerun`, `gh auth status`; `gh pr
  merge` is refused. A command gh itself does not have is refused in gh's own
  words. Any other call exits non-zero with "no fake for".
  Lonca's stacked-base status (`gh api --method POST .../statuses/<sha>`)
  is among those; Lonca logs it and goes on, and a merge batch gives Lonca
  no stack.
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
  figures (conflicts met, the merge order) are
  read from it, and the state is kept with the record under `world/`.

**Delivery is only by pull request.** The remote's `pre-receive` hook
refuses every push that would move `main` (with "mihenk world: main takes
changes only through pull requests"), and counts it: the record's
`refusedPushes`. The hooks are named by the bare remote's own
`core.hooksPath`; a client cannot turn them off. The stand-in `gh` refuses
`gh pr merge` (the world merges, nobody else), a pull request against any
base but `main` (`gh pr create --base`, `gh pr edit --base`), a pull request
whose head is `main`, and one whose head is not on the remote.

A tool's processes can still write the remote's files and the world's state
directly; that is detected, not prevented. The runner keeps its own ledger
of what it saw at every look (`world-ledger.jsonl`, in the run's folder,
which no arm is given) and audits the end from git's objects:

- a commit on `main`'s first-parent line since the base is the world's only
  when it has two parents, the world's committer, a second parent that was
  a pull request's head, and the tree `merge-tree --write-tree` makes of its
  parents with no conflict; any other is listed as `foreignOnMain`, and the
  changes on `main` are then scanned for the canary as every task's;
- a state that marks a pull request merged whose merge commit is not on
  that line or whose head `main` does not hold, or that has lost a pull
  request the ledger saw, or that read merged and no longer does, is listed
  as `worldTampered`.

Either list keeps that repeat out of the figures' means; the arm's report
names it first, with why, and its outcomes stay as graded.

**Which pull request is a task's.** Every pull request is given to one task
at most, decided over all tasks at once, by the first of these that names
exactly one task:

1. its head is the branch the task was given (`mihenk/<task>` for Claude
   Code and the fanout reference);
2. the task's key leads the head's last path segment or the title, case
   aside, with no letter or digit after it. Lonca names a story's branch
   `feature/<key>-<slug>` (its default `branch_pattern`,
   `feature/{{issueKey}}-{{slug}}`) and its pull request `<key>: <title>`,
   with the key as Mihenk gives it (`MH-1`); `MH-1` never takes `MH-10`'s,
   and a title that names another key after its own (`MH-3: … (needs MH-2)`)
   is MH-3's only;
3. its title equals the issue's title after trimming and folding
   whitespace, and it names no other task's key or branch.

A pull request two tasks claim at the same step is nobody's, and is listed
in the record (`unassignedPrs`). Of a task's own pull requests, a merged
one is its delivery, else the newest open one, else the newest. Lonca's
arm settles a story on the same assignment. **The leak scan** reads what
each pull request brought from what the world recorded, not from its branch
as it is now: a merged one's merge commit against its first parent, and the
base against every head the world saw, so a branch deleted or pushed over
after its merge hides nothing.

**The arms.** Lonca gets one workspace with one repository; its N stories
carry the issue text with the world's sentence at its top, and Lonca's `gh`
is the world's. A Lonca task settles when the world has merged its pull
request (seen every poll), when it stops on a question past the reply rule,
or when it stops; a task Lonca only watches with its pull request open does
not settle. A stop in `watch` (a question held for the person while the pull
request is open, for example a `loop` stop after a rebase that changed
nothing) is read by its status like a stop in any other stage: it holds for
the settle time, an `asked` one goes through the reply rule, and then it
settles. Claude Code works in one clone with the prompt
`prompts/claude-code/merge-batch.md`, each issue under its branch and title;
the fanout reference gives each session its own clone of the same remote and
the same words for its one issue. Every clone of a merge batch is made from
the fixture at the same base commit and points at the world's remote.

**Grading** clones the remote's `main`, restores the protected files from
the base, and grades it once per merged task, each with that task's hidden
tests alone, so no two tasks' hidden files meet. A task whose change
reached `main` only inside another task's pull request, while its own pull
request's head holds something `main` does not (it was pushed on, or holds
other commits), keeps that pull request open and ends `unmerged`, not
graded. When `main` holds its whole head, it is merged by containment and
graded. Main green is read from
the first of those gradings that ran (or from one grading when no task
merged but `main` moved; an untouched `main` is the base, which passes its
own tests by validation). The outcome is decided in this order: leak; what
Mihenk itself broke (the preparation, the world, the adapter, the simulated
person); merged (graded: `solved` or `false-done`, or `infra` when the grader
broke); a provider that ended the task (`infra`); `asked`; open (`unmerged`);
else `undelivered`. A closed pull request counts as no delivery.

**Journeys** are graded by the per-task grader after the tasks, one at a
time: a journey is a task on the batch's fixture whose hidden files are the
journey's and whose command is the batch's `grade`; nothing of any one task
(what it unprotects, its exemptions) applies to it. Whether the repository's
own tests pass is main green's to say, not a journey's. The journeys'
declaration and files are part of the task set's fingerprint, and
`run.json` names them with their hash (`src/merge/journeys.ts`).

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

Rules 4 and 5 count only on a proven `branch.patch`: for every task, its
`branch.patch` on the base plus its needs' branch patches must apply and
solve its task (rule 5's "made alone" checks); a pair whose side is not
proven fails rule 4, and an edge shown only by a patch that does not apply
fails rule 5. Rule 4 counts a collision only when `git merge` leaves
unmerged paths (`git ls-files -u`). A check that wants hidden tests to fail
(rules 1, 3, 5, 6, and the ordinary validation's wrong solutions) passes
only when the tree installed and built and the grader ran: a tree that does
not build fails every hidden test for that reason alone, so the check fails
and says why.

**Records** are under `runs/<run>/merge-batches/<name>/<arm>/<repeat>/`:
`merge-batch.json`, each task's `tasks/<id>/task.json`, `grader.log` and
`diff.patch`, each journey's `journeys/<id>/journey.json` and `grader.log`
where the batch has any, the transcripts, the world and the runner's ledger;
`regrade.json` and `regrade/` only where it was graded again. Whatever
fails after the arm stopped, `merge-batch.json` is written (every task
`infra`, with why), the world's files are kept and the clones removed. A merge batch run is recorded
as a pilot; `report` shows its own figures; `compare`, `--history`,
`--match-budget` and `run --resume` refuse it or leave it out.
`mihenk validate` without `--merge-batch` skips merge tasks and says so.

Reports also print each arm's **merge score** (`measurementScore` in `--json`): solved on main of N per counted repeat on a 0 to 100 scale, with the range over repeats; docs/design.md, "Scores", defines it. It adds no rule.
