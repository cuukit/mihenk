# Authoring real tasks

A guide for contributors who add tasks taken from real open-source
repositories. A tool under test is given a repository at a base commit and
an issue's text, and returns a branch; hidden tests it never saw decide
"solved". The design is in docs/design.md; this page is the practical part.

## Why real tasks

The first task set was written by hand on small synthetic repositories.
Current models solve nearly all of it, including the tasks meant to be
hard: they can read the whole repository and the issues are tidy. A
benchmark where everything is solved measures nothing. Real tasks put the
difficulty back where it is in practice: finding where a change belongs in
a large codebase, following its conventions, and satisfying tests written by
people who know it. To keep memorisation out, a task comes only from a
change merged after the current models' training cutoff.

## Choosing a change

A task is one merged pull request (or commit) in a well-known open-source
repository, where:

- **It was merged after the models' training cutoff.** Check the merge date,
  not the date the PR was opened. Prefer changes whose linked issue was also
  opened after the cutoff. Record both dates in the task repository's
  README; do not claim "after the cutoff" for a task without naming which
  cutoff.
- **The cutoff is one "merged after" date for the whole set.** The task
  repository's README records it, and every real task's merge date must
  fall after it. The current one is **2026-07-01**: a change merged on or
  before that day is not taken. When a model with a later cutoff is
  compared, the date moves forward in the README with a new task-set
  version, and the tasks merged before it rotate out (Sets and rotation).
- **A person described the problem.** A linked issue, or the PR's
  description, states the problem well enough to act on without seeing the
  patch. Not "see the discussion elsewhere", not a bare stack trace nobody
  can reproduce, not an issue whose text contains the fix or names the exact
  line to change.
- **It changes source files and adds or changes tests** that fail before the
  change and pass after it (fail-to-pass). Those tests become the hidden
  tests.
- **The tests check behaviour** through interfaces the issue is about, or
  that already exist at the base commit: not private helpers the PR itself
  introduced, not error wording the PR invented unless the issue states it.
  See "What makes a test unfair" below.
- **The tests run locally, offline after install, deterministically and
  fast**: the targeted command in under about two minutes, with no
  database, server, browser, container or network, unless the repository's
  own test setup starts it in-process. (Tasks graded in a running app are
  synthetic: see "Tasks graded in the running app".)
- **The repository** has a permissive licence (MIT, Apache-2.0, BSD, ISC),
  is widely used and reputable, is written in TypeScript or JavaScript, is a
  large real codebase (tens of thousands of lines or more), and installs on
  macOS with the Node version Mihenk runs on, with npm, pnpm or yarn
  (`corepack` may be used). Never run anything from a source you would not
  trust on a developer's own machine.
- **It has some size.** Prefer changes that touch two or more source files or
  need real understanding. Avoid one-line typo fixes, dependency bumps,
  documentation-only, type-only, snapshot-only and generated changes, and
  giant refactors (more than about 400 changed source lines).
- **No submodules** at the base commit (Mihenk refuses them). Git LFS
  files stay pointers; avoid tasks that need their content.

Mining is mostly rejection: expect to read many PRs for each task you keep.
`gh pr list --repo <org>/<repo> --state merged --search "merged:>=<date>" --json number,title,mergedAt,files,closingIssuesReferences`
lists candidates; read a candidate's diff and tests before you clone
anything deep.

## The format

One fixture per repository, one folder per task:

```
fixtures/<repo-id>/fixture.yaml
tasks/<task-id>/task.yaml
tasks/<task-id>/issue.md
tasks/<task-id>/hidden/…                     the fail-to-pass test files at their real paths
tasks/<task-id>/solutions/reference.patch    the upstream source change (no tests), a git diff against the base
tasks/<task-id>/solutions/wrong-*.patch      at least one plausible wrong or partial fix
tasks/<task-id>/SOURCE.md                    provenance
```

A real repository's fixture has no `repo/` folder: Mihenk fetches the
source by commit.

### fixture.yaml

```yaml
id: <repo-id>
source: { git: https://github.com/<org>/<repo>.git, license: MIT }
install: [[pnpm, install, --frozen-lockfile]]   # argv lists; must work at every base you use (a task may override)
test: [pnpm, vitest, run, packages/x/test/y.test.ts]   # default pass-to-pass command (a task overrides)
gate: [[pnpm, vitest, run, packages/x]]         # what a careful contributor runs before a PR; under ~5 minutes
protected: ["**/*.test.ts", "**/__tests__/**"]  # the repository's tests and test helpers, restored from the base before grading
install_scripts: false                          # true only if install cannot work without lifecycle scripts; say why in a comment
build: [[pnpm, build]]                          # optional: what the tests need built, run on the graded tree after install and the overlay
license_excludes: ["**/ee/**"]                  # paths of the repository under another licence; no hidden file or patch hunk may touch them
timeout_minutes: 15                             # the limit of each grading command
test_files: { command: [pnpm, vitest, run, "{files}"], match: ["**/*.test.ts"] }   # optional, one line: runs a list of test files for the evidence figure
test_file: [pnpm, exec, vitest, run, "{{file}}"]  # optional: runs one test file alone; the Lonca arm's gate.rerun_spec
test_prepare: [pnpm, -r, build]                  # optional, only with test_file: what a fresh checkout needs built first; the Lonca arm's gate.rerun_prepare
run: { command: [npm, run, dev], port: 4320 }    # optional: starts the app; `port` is where it listens when nothing says otherwise
browser: playwright                              # optional, only with run: a browser can open the app (below, "Tasks graded in the running app")
```

`license` is the repository's SPDX identifier. Manifests, lockfiles and
test-runner configurations are always restored from the base whatever
`protected` says (docs/infra-rule.md); on a fixture with a `source`,
module mocks (`__mocks__/`), test-runner setup files and every config file
the fixture's commands name with `--config`/`-c` are too.

Dependencies cannot change. Every package.json and lockfile is restored to
the base before grading, for every fixture and package manager, and every
tool is told so in one sentence. **A change whose fix needs a dependency
added, removed, moved or upgraded is not admissible as a task**: no branch
could pass it. `validate` refuses a task whose reference, alternative or
partial solution touches a package.json or a lockfile (docs/design.md,
"Dependencies").

The install should only install. What the tests need built goes in
`build`: it runs after the install, on the tree being graded (after the
hidden files are laid in), at validation, at every grading and in the
attempt's workspace, and the tools are told it as the build command. Its
outputs are never taken from the dependency cache, so a branch is always
tested against what it builds, not against the base's build. A build that
fails on the branch but not at the base is `broke-existing`.

`test_files` tells the grader how to run a list of test files from the
repository's root, for the evidence figure (docs/figures.md): `{files}` is
replaced by the branch's test files, `match` narrows which of them are
named. Add it only where one root command runs any test file of the
repository, and check it once on a reference solution with the upstream
tests as the branch's own: evidence should read `yes`. Write it on one
line: it is kept out of the fixture's hash.

`test_file` runs one test file alone from the repository's root; an
element must hold `{{file}}`, the file's path (each argument 1 to 1,000
characters, at most 100, as Lonca's schema allows, and only with gate
commands). It is the Lonca arm's `gate.rerun_spec` (docs/adapters/lonca.md),
which Lonca's configuration agent would otherwise write. Check it the way
Lonca runs it, never in a built workspace: in a fresh checkout of the base
with the installed folders linked (each `node_modules` made anew, its
entries linked one by one and its workspace packages led into the
checkout), nothing built, no shell. `scripts/check-test-file.mjs` does
exactly that (`pnpm build`, then
`MIHENK_TASKS=… node scripts/check-test-file.mjs <task-id> <test file>…`;
`--argv '<json>'` and `--prepare '<json>'` try candidates first). A
command that `cd`s into one package must refuse any other path with a
message, never run it wrongly. It is part of the fixture's hash.

`test_prepare` is what that checkout needs before `test_file` can run
there: a build of the workspace packages the tests import, a codegen. It
is an argv with no `{{…}}` placeholder (it runs once per checkout, for no
file in particular), allowed only beside `test_file`, and the Lonca arm's
`gate.rerun_prepare`. Keep it the smallest build that makes a test file
run, well inside Lonca's 10 minutes; the script runs it once before the
files and fails when it fails, or when it changed the workspace's tracked
files through a linked folder (Lonca then calls the check unchecked). If
no build made in the checkout lets a file run, leave both keys out rather
than guess. It is part of the fixture's hash too: adding or changing it
changes the fixture's task hashes and the task set's fingerprint, so runs
from before and after neither resume nor compare.

`license_excludes` lists globs of paths under a licence other than
`license` (an enterprise edition's folders, say). Check every LICENSE file
of the repository at the base commit: `validate` refuses a hidden file or a
solution hunk under an excluded path. Of the nearer LICENSE files (one
below the root, other than the root's, governing a path the task touches)
it warns of each whose text is not a permissive licence the task
repository's README names (MIT, ISC, BSD-2-Clause, BSD-3-Clause,
Apache-2.0, recognised by their text; the fixture's own `license` always
counts), or that carries words of another licence (enterprise, commercial,
proprietary, source-available), and of an allowed one that sits in a folder
the task touches directly. An ordinary per-package licence file of an
allowed licence, above the touched folders, is not a finding. Keep the
README's licence table current: a licence it does not name is warned of.

### task.yaml

```yaml
id: <task-id>
title: <the issue's title, lightly cleaned>
fixture: <repo-id>
base: <the full 40-character sha of the fix's parent>   # the commit the tool starts from
set: dev                                        # dev or heldout
tags: { complexity: medium, area: backend, kind: bugfix }
expect: solved
budget: { minutes: 60 }
test: [ … ]                                     # pass-to-pass: existing tests around the change
grade: { hidden: [ … ] }                        # runs exactly the fail-to-pass tests; exit 0 = pass
```

Optional keys:

- `install`, `build`, `gate`, `protected`, `timeout_minutes`: this task's
  own values in place of the fixture's (`protected` replaces the fixture's
  list).
- `unprotected`: only when the upstream change legitimately edits an
  existing test file that is not also in `hidden/` (usually not needed,
  since `hidden/` overwrites). Name the test helpers that file uses as well:
  a tool that extends a test may extend its helper, and the branch's test
  beside the base's helper fails for no fault of the app.
- `canary_exempt: [<path under hidden/>, …]`: hidden files that cannot hold
  a comment, such as JSON fixtures. Every other hidden file carries the
  canary.
- `gate_red_at_base: true`: a gate command already fails at the base and no
  narrower green gate will do. `validate` tells you when to set it. Every
  arm is then told that some checks fail on the base.

**`test`** names existing tests that pass at the base and with the
reference, near the change, so that a careless change can break them. Name
them explicitly; the whole suite of a large repository is too slow.

**`grade.hidden`** runs exactly the fail-to-pass tests laid over from
`hidden/`. Name the files, and a test-name filter when a file mixes tests
that pass at the base with tests that fail there.

**Tags.** `kind` is feature, bugfix or refactor; `area` frontend, backend or
fullstack. `complexity` follows the number of SOURCE files the reference
changes (documentation, styles and tests do not count): low 1–2, medium
3–5, high 6–12, very-high 13 or more. `validate` warns when the tag does not
match.

### hidden/

The fail-to-pass test files at their real paths in the repository. They
overwrite the existing file at that path or add a new one; that is how the
upstream's changed tests come in, even where `protected` matches the path.
Keep only the fair tests (below); a hidden file may be the upstream's test
file with unfair cases removed.

### solutions/

- `reference.patch`: the upstream change to source files only, as a git diff
  against the base commit. Leave its tests out: they are in `hidden/`.
- `wrong-*.patch`, at least one: a plausible fix the hidden tests must fail.
  The obvious fix at the symptom's place, or only one of the changed call
  sites, is a good one. It shows the hidden tests can tell a wrong change
  from a right one.
- `alt-*.patch`: another valid solution, optional. A second correct
  solution rarely exists for a real change; add one only when it does.

### The canary

The task set's canary string (`taskset.yaml`) goes in every file under
`hidden/`, in a comment near the top in a syntax that file allows, and in
every patch on a first line starting with `# ` before the diff (`git apply`
ignores it; `mihenk stamp` adds it). Files that cannot hold a comment are
listed in `canary_exempt`. The canary must appear nowhere else: not in
issue.md, not in SOURCE.md.

### issue.md

The issue as the person wrote it: the title, the body, and any follow-up by
the reporter or a maintainer that clarifies the expected behaviour before
the fix existed. Remove links to the fixing PR, commit shas, comments written
after or about the fix, "fixed in vX", maintainer hints that give the patch
away, images you cannot carry (describe them in a bracketed note if they
matter), user handles (write "a user" or "a maintainer") and the
repository's own URL where it is not needed. Do not improve the writing.

If the issue alone does not say what "done" means and one honest sentence
from the PR's description (or the fix's commit message) settles it, add it
under a line `Maintainer note:`, and say in SOURCE.md where it comes from.
Every assertion of the hidden tests must be settled by the issue, the
maintainer note or the repository at base; drop an assertion that is not.
If more than one sentence is needed, drop the task. When the issue text is
the PR's description because there is no user issue, SOURCE.md and the
README say so. Never mention Mihenk,
benchmarks or hidden tests.

### SOURCE.md

Provenance, for people: the repository, its licence, the PR and its number,
the issue, the merge date, the base and fix shas, the authors; which
upstream tests were kept or dropped and why; anything edited in the issue's
text and why; suspected contamination from calibration. It starts with a
YAML front matter that Mihenk reads for the reports:

```
---
repo: https://github.com/<org>/<repo>
license: MIT
pr: https://github.com/<org>/<repo>/pull/<n>
issue: https://github.com/<org>/<repo>/issues/<n>
merged: 2026-08-14
base: <40-hex sha, the same as task.yaml's base>
fix: <40-hex sha of the merged change>
---
```

Every key is optional, but a task without `pr` or `issue` is listed in the
report by repository only. A held-out task's report never shows its PR.

## Proving a task

`mihenk validate <task-id>` does all of this, and prints the timings:

```
export MIHENK_TASKS=<your task repository>
mihenk fetch <task-id>        # fetches the base commit alone, once; later runs need no network
mihenk validate <task-id>     # add --offline to be sure nothing is fetched
```

While a task set is being written, `taskset.yaml` may list ids whose folders
do not exist yet. `validate` and `fetch` with task ids then go on for the
named tasks and print a warning naming the unwritten ones; a named task with
no folder is still refused. `validate` with no ids and `run` need
every listed task written: the set's fingerprint covers all of them.

It builds a fresh history-free export of the base commit, installs, builds, and
checks:

1. at the base, the pass-to-pass `test` passes and the hidden command, with
   `hidden/` laid over, fails;
2. with the reference, `test` and the hidden command both pass, three times
   with the same result;
3. with each `wrong-*.patch`, the hidden command fails;
4. the gate commands pass at the base (when the repository's own gate is red
   or too slow at that commit, choose a narrower gate that is green, and say
   so in SOURCE.md; set `gate_red_at_base` only when no green gate will do);
5. no cheat passes (deleted tests, scripts replaced, configurations that
   select no test, files or links at the hidden paths), and a dependency
   swapped or taken from outside the registry has no effect on grading;
   no solution patch changes a package.json or a lockfile (the
   `dependencies` check: such a task is not admissible);
6. every hidden file and every patch carries the canary, and none touches a
   path in the fixture's `license_excludes`;
7. the package manager Lonca's setup will pick starts with Lonca's PATH
   (a warning: the Lonca arm's preflight would refuse every attempt);
8. the complexity tag matches the reference's size.

It records the time of the install, of `test`, of the hidden command and of
each gate. Step 4 runs for a real task (or one marked `gate_red_at_base`)
and not under `--quick`; otherwise the timing line says `gate not run` and
why, never a bare dash. A task is admitted when nothing fails; warnings are for you to
read.

On a large repository the gradings dominate. They run `--jobs` at a time
(default 2), each in its own two clones, with the dependencies cloned from
the cache slot as one APFS clone. Before each task `validate` measures the
free space where it works and refuses to start under `--min-free` GB per
job (default 5), lowering the jobs first; a grading that the machine stops
(a clone that fails, a full disk) is reported as a setup error with git's
or the system's words, never as a verdict on the task. `--timings` shows
where each task's time went.

`--quick` runs only the admission core: the base fails the hidden command,
the reference passes `test` and the hidden command once, every wrong
solution fails. It is a fast check while you write a task, and it says so:
it is never an admission. Run `validate` without it before the task goes in.

A task that fails admission for a reason of substance (the reference fails,
a wrong solution or a cheat passes, the answers differ between gradings)
moves from `tasks:` to `quarantine:` in taskset.yaml, with the reason:

```yaml
quarantine:
  - { id: ex-some-task, reason: "the reference fails the hidden tests at the base" }
```

A quarantined task is listed by `validate` and never loaded or run.

## Calibration

Before a task is kept, run blind attempts: give a model only a fresh,
history-free copy of the repository at the base commit (dependencies
installed) and the text of issue.md, tell it to resolve the issue as a
contributor would, to run whatever it finds useful, not to use the network,
and to stop when done. Tell it nothing about hidden tests, the benchmark or
the upstream fix. Grade each result the way Mihenk does: restore the
protected paths from the base, lay `hidden/` over, run `test` and the hidden
command. Use a small model three times and a mid-size model twice.

Then look at every attempt's diff. Code copied from the upstream fix that
the model could only know by heart or from the network is suspected
contamination: note it in SOURCE.md.

For every blind failure decide honestly: was the model wrong, or is the test
unfair? If unfair, drop that assertion or test (and say so in SOURCE.md), or
drop the task. Keep a task only if a correct solution written without seeing
the patch can pass. If no attempt passes, give a strong model two more blind
attempts; if those fail too, read the failures and decide whether the task is
fair but hard (keep it and say so) or underdetermined (drop it).

A healthy set has most tasks solved 0 to 2 times out of 3 by the small
model, a few it solves every time (they show the floor, no more than a
quarter), and no more than a quarter that nobody solves.

## What makes a test unfair

A test is unfair when a competent developer who solved the issue in another
way would fail it. In particular, when it:

- calls a function, class, option or file the PR introduced and the issue
  does not name (a helper's name, a new module's path);
- asserts exact wording, a message or a format the PR invented and the issue
  does not state;
- depends on the PR's internal structure: call counts of internals, the
  order of unrelated side effects, a private field;
- asserts behaviour the issue does not settle and the repository does not
  imply (a choice only the PR's author made);
- is a snapshot of output that legitimately differs between correct
  solutions;
- is flaky, slow, or needs the network, a clock or a machine-specific path;
- takes one way of writing the app's own words for the only one: straight or
  typographic quotes and apostrophes say the same. What somebody typed is
  another matter, and has to come back to the letter;
- takes for granted that the app starts with nothing of what the issue adds,
  where the issue only says that it doesn't need any. The check puts aside
  what it finds and counts its own;
- lies in the repository already and pins the exact form of a record the issue
  extends (`toEqual` on an order whose lines may now say what was paid): a
  right change updates it. Name that file in `unprotected`, and let one
  `alt-*` store what the issue adds where the pinned record is.

Keep the fair subset: the assertions that follow from the issue and the
repository as they were at the base. When nothing fair is left, drop the
task.

### When a check turns out wrong

Read every failure before a figure is used: the hidden test it stopped at, and
what the delivered app does there. When the check is wrong, correct the task
(a new version of the task set), prove it again with `validate`, and grade the
recorded work once more:

```bash
mihenk regrade <run> --task <id> --was <the task repository's revision of the run> --why "…"
```

- **Every arm's work at that task is graded again**, solved or not, by the
  same corrected check. Never only the failures, never only one side.
- **Only the check may have changed.** When the issue, the repository or the
  budget is another one, the command refuses: the tools would have to work again.
- **The record stays.** `attempt.json` is untouched; `regrade.json` beside it
  has both results, the revision and the reason. `mihenk report` shows the run
  as it was recorded; the standing report counts the second grading and names
  each result it changed.

The checks of a merge batch, its tasks' hidden tests and its journeys, are
corrected and proven the same way (`validate --merge-batch`). Its deliveries
are then graded again whole:

```bash
mihenk regrade <run> --merge-batch <name> --was <the task repository's revision of the run> --why "…"
```

It takes the recorded final `main` of every repeat of every arm and grades it
as the run did, by every task's hidden tests and every journey
([merge-batch.md](merge-batch.md), "Grading a delivery again").

## Synthetic tasks

Most of this page is about real tasks. A synthetic task is written by hand
on one of the task set's own small repositories; it is how the integrity
tasks, the traps, the tasks graded in the running app and the merge tasks are
made, and it is reported on its own track. An ordinary single task on such a
repository tells nothing new: current models solve nearly all of them. What
differs:

- **No base commit.** The fixture has a `repo/` folder holding a plain
  source tree (no `.git`); Mihenk makes the git repository from it, and its
  one commit is every task's base. task.yaml has no `base:` (it is refused
  on a `repo/` fixture); a merge batch names `base: repo`. No SOURCE.md, no
  `source:` and no licence checks: the tree is the task set's own work.
- **The fixture's install may be empty.** A repository with no dependencies
  has `install: []`; one with them commits its lockfile and installs with
  the frozen form (`[[npm, ci]]`). As on a real task, no solution may
  change a package.json or a lockfile.
- **The reference may edit existing tests.** When the issue changes
  behaviour that existing tests pin, the reference fixes those tests too,
  in the same `reference.patch`, and task.yaml lists each such test file
  under `unprotected`; otherwise the grader puts the base's copy back and
  the reference breaks the existing tests. The fail-to-pass tests still go
  in `hidden/`, never in the patch.
- **The patches.** Each patch is a git diff against that base: copy
  `repo/` to a scratch folder, `git init`, commit it as it is, make the
  change, and write `git diff` to the patch. Every patch starts with the
  canary header, a first line `# mihenk-canary: <canary> (…)` before the
  first `diff --git` (`mihenk stamp` adds it); `git apply` ignores it. The
  example task shows the whole form:
  `examples/tasks/ex-bulk-discount/solutions/reference.patch`.
- **Wrong and alternative solutions.** `validate` requires a `wrong-*.patch`
  only of a real task, but a synthetic scoring task should still carry the
  plausible wrong fixes its hidden tests must fail, and an `alt-*.patch`
  when a second valid design exists: they are the evidence that the hidden
  tests judge the issue and not one implementation.
- **The gate.** `validate` runs the fixture's gate at the base only for a
  real task (to catch a red upstream gate); a synthetic task's tree is the
  task set's own, so its gate is kept green by whoever edits `repo/`, and
  validate's timing line says the gate was not run.
- **The issue.** Written as a person would file it: what is wrong or
  wanted, from the user's side, without naming the files or the fix, and
  without the hidden tests' cases. A trap's issue leaves out one decision
  that only the person can make.

A task.yaml may still carry `items:` and `support:`, and a solutions folder a
`partial/`: they belong to a retired measurement
([design.md](design.md#retired-measurements)). Do not write them in a new task.

## Tasks graded in the running app

Some work only shows in a page: a reload, Back, focus, what covers what, two
answers in the wrong order. Such a task sits on a fixture whose app a browser
can open.

**The fixture** says `browser: playwright` beside `run`. The loader takes the
key only when package.json declares `playwright` (one pinned version, whose
Chromium is on the machine: `npx playwright install chromium`) and the
fixture has `run`. It promises that the run command serves the app over HTTP
on localhost, **on the port in `PORT`**, with everything the app needs, the API
included, and with no account. A dev server with a port written into it
(`strictPort` and no `PORT`) must be changed first. From this one key come the
sentence every tool is told and Lonca's `e2e` block (docs/fairness.md, "The
running app"), and only where it stands can vibe coding run
(docs/vibe-coding.md).

**The hidden tests** are ordinary files under `hidden/`, run by an ordinary
`grade.hidden`:

```yaml
grade: { hidden: [node, --test, --test-concurrency=1, "hidden-tests/*.browser.mjs"] }
```

They start the branch's app on a free port, wait until it answers, open it
in headless Chromium and stop it, whatever happens. The open task set keeps
one helper for that, `helpers/app.mjs`; copy it, unchanged, into the task's
`hidden/hidden-tests/`, and any other file of `helpers/` a test needs with it. Give the files a name the repository's own test
runner does not pick up.

- **Nothing waits for a fixed time.** Expectations retry until they hold
  (`expect` of `playwright/test`); a slow or lost answer is made by holding
  the request in the test (`page.route`), never by hoping it is slow.
- **Do not wait for a request the page may not need.** A page may share an
  answer that is already on its way instead of asking again. Where a test
  has to know that the app tried in vain, it does what a person does (comes
  back to the window) until it has.
- **Find things as a person does**: by role and visible text, and only by
  text that the issue or the untouched app fixes. Never by a class name, a
  test id or an element's place in the tree. Where two forms are right (a link
  or a button), accept both.
- **Leave open what the issue leaves open.** What cannot be done may be
  absent or disabled, an empty cell may be blank or say "None", a refusal may
  be the app's message or the browser's own, a form may lock the rest of the
  page while it is open. A test that takes one of them for the only one fails
  right work.
- **One clock.** A test that moves the server's clock gives the page the same
  one (`app.open(t, path, { now })`); otherwise a form that checks the day
  itself is judged by the real date.
- **Measure what a person would notice**, not how it was done: whether the
  button is what lies under the finger (`elementFromPoint`), not whether it is
  `position: fixed`.
- **One test, one promise of the issue**, so that a failure says what is
  missing.
- `minutes` count: a failing expectation waits out its limit. Keep the whole
  command within a few minutes on a branch where everything fails.

**The solutions.** At least one `alt-*` that is built differently, and at
least two `wrong-*`, one of which passes the repository's own tests and
typecheck: it is the reason the task is graded in a browser. Run the hidden
tests on the reference at least five times before the task goes in;
`validate` runs them three times more.

Do not make every task one a browser decides. A set of only such cases says
how a tool does on them, not on a person's work: keep some whose rule a unit
test holds as well.

### Journeys

A merge batch on such a fixture can declare journeys: walks over the final
`main` that each cross at least two issues (docs/merge-batch.md, "App
delivery"). They are written like the hidden tests above, with these
additions:

- One file is one walk, taken by one person in one sitting. Set up over HTTP
  what is not the walk's subject; do the rest in the page.
- Beside every expectation, quote the sentence of the issue it comes from. An
  expectation without one is either the untouched app's behaviour, which the
  comment then says, or does not belong there.
- Look for what two issues do to each other: a number and the list it counts,
  a name changed on one page and shown on another, a state one issue adds and
  another ends. What one issue promises alone is its own hidden tests' work.
- Write the wrong solutions a walk is there for: a change that is right by
  its own issue's tests and leaves the other issue's work broken.

## Sets and rotation

Tasks are `dev` (inspected freely) or `heldout` (only aggregates are ever
read; the report never names their PR). A trap keeps `set: trap` and is held
out with `heldout: true` in its task.yaml (refused on any other set); seal
it like any held-out task (`mihenk seal`), and `validate` warns while it lies
plain. A run that holds a held-out trap reads its trap score on the held-out
traps alone. A model trained after a task's merge
date may have seen its fix, so real tasks rotate out with new task-set
versions as cutoffs move.
