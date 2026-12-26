# Mihenk: design

Status: accepted for the pilot (2026-12-10). Numbers marked *pilot* are
assumptions the pilot replaces with measurements.

## Intent

Lonca ships often. Mihenk is run against a release to show, with evidence that
survives scrutiny, that the release still completes work and that its quality
did not fall, and to show what the orchestration adds over a plain agent on the
same model. Performance on low-tier models is a criterion of its own: the
harness should lift a weaker model.

Mihenk is tool-agnostic. Tasks, hidden tests and the grader know nothing about
the tool under test.

## Goals, non-goals, anti-goals

Goals

- One run matrix (task × repeat × arm × model setting) gives every figure.
- A claim is made only when the data supports it; otherwise the result reads
  "inconclusive".
- Any CLI coding agent can be added as an adapter without touching tasks or
  grading.

Non-goals

- A public leaderboard, a hosted service, a GUI.
- Measuring a model. The model is held fixed; the tool is what varies.

Anti-goals (these make Mihenk a failure even if it runs)

- A score that rises because the product was tuned to the tasks.
- A "not worse" verdict that a wide interval hands out for free.
- A comparison where one arm had more budget, more permissions or a clearer
  definition of done, undisclosed.
- A number shown without its interval, tier, task-set version and models.

## Vocabulary

- **Task**: a fixture repository at a base commit, an issue with acceptance
  criteria, hidden acceptance tests, tags. A **real** task is a change merged
  into a public open-source repository; a **synthetic** one runs on a small
  repository written for Mihenk.
- **Arm**: a tool in one configuration, e.g. `lonca`, `claude-code/vibe`,
  `claude-code`. Commands, records and JSON use these ids; what a person
  reads uses the arm's name (`src/figures/names.ts`).
- **Protocol**: what every arm is given and how a question is answered,
  frozen and numbered (docs/protocol.md; protocol 5 today). Runs of
  different protocols are never compared.
- **Model setting**: a named, pinned choice of models and efforts
  (`models/<name>.yaml`).
- **Attempt**: one arm working one task once. Fresh everything.
- **Run**: a set of attempts started by one command, stored under one id.

## Tiers

| Tier | What runs | What it may claim |
| --- | --- | --- |
| **integrity** | a few stable tasks × 1, across the three areas, the tool under test only. A failed task is retried twice; two confirmed failures fail the check. | "The pipeline still completes work." No score. |
| **full** | every scoring task × k, traps, the headline baseline (and the reference arm), the previous release interleaved on a subset | the task score, non-inferiority against the previous release, lift over the baselines |
| **pilot** | 20 tasks × 3 on a low model setting | nothing public; it measures the paired spread, cost and duration that size the full tier |

Integrity tasks are ones a healthy release solves at least 97% of the time
(*pilot*); a scoring task that saturates is retired into this pool.

## Task sets

- **dev**: inspected freely while working on the product. Internal figures only.
- **held-out**: only aggregates are read; transcripts and diffs of failures are
  not opened, and reports name its tasks only by a stable opaque id. Public
  claims come from this set alone: its figure is computed apart from the dev
  set's, never pooled, and only it can be labelled publishable (Figures).
  About a quarter rotates with each task-set version.
- **integrity**: see above.
- **traps**: reported apart, never in the score. A trap stays in the trap
  set (only a trap may expect `asked`) and is held out with `heldout: true`
  in its task.yaml: it is then treated like a held-out task (an opaque id,
  no transcript, question or log shown, sealed for the full tier). Once a
  run holds a held-out trap, the trap figures and the trap score read the
  held-out traps alone; otherwise they read the dev traps. The two are never
  pooled, and the report says which it read.

Every task also has a **track**, decided by its fixture, never by a tag:

- **real**: the fixture is fetched by commit from a public repository
  (`source: { git, license }`). Each task is a change merged there, with
  the issue text from the repository (a user's issue, or where there is
  none the PR's description, as its SOURCE.md says) and the tests the
  maintainers added. The task repository's README gives each task's issue
  and merge dates, so a reader can set them against a model's cutoff. These are the scoring track: when a run
  holds any real scoring task, the headline score is computed on the real
  scoring tasks alone and says so.
- **synthetic**: the fixture is a `repo/` folder written for Mihenk. Current
  models solve nearly every ordinary single task on one (calibration: a small
  model alone does), so such tasks no longer separate tools and the open task
  set holds none beyond the integrity check. What stands on these fixtures
  asks something else: the integrity check, the traps, the tasks graded in
  the running app, and the merge batches, app delivery among them. A run that
  holds both tracks reports the synthetic scoring tasks on a line of their
  own, outside the headline.

The task set is versioned and frozen (`taskset.yaml`: version, the list, each
task's content hash). A task that failed admission for a reason of substance
is kept on record under `quarantine:` with its reason: listed, never run. Mihenk refuses to compare runs across task-set versions
or model settings.

**Removing tasks.** A task set drops a kind of task when that kind tells
nothing another does not, never single tasks by who passed them: to drop only
the ones every tool passes would lower one tool's figure and leave another's.
So traps and real tasks that every tool solves stay. A removed task leaves the
tree, git keeps it, the task set's README says what went and by which rule,
and its id is never used again. When a removed kind held a task that one tool
failed and another did not, the README says that as well, and whom it helps.

Tasks live outside this repository, in a private one. This repository carries
a few example tasks only.

### A task

```
taskset.yaml       version, canary, the list of task ids, quarantine
tasks/<id>/
  task.yaml        id, title, fixture, set, tags, expect, budget, grade, unprotected;
                   a real task also base, and any of install, test, gate,
                   protected, timeout_minutes, canary_exempt, gate_red_at_base
  issue.md         what the tool is given: description and acceptance criteria
  hidden/          files laid over the work tree for grading only
  solutions/
    reference.patch
    alt-*.patch    other valid solutions: must pass the hidden tests
    wrong-*.patch  plausible wrong solutions: must fail them
  SOURCE.md        a real task's provenance (below); part of the task's hash
  hidden.enc       hidden/ once sealed, with hidden.sha256 (the plain tree's hash)
  solutions.enc    solutions/ once sealed, with solutions.sha256
fixtures/<name>/
  fixture.yaml     id, install, test, gate, run, protected, unprotected,
                   timeout_minutes, install_scripts, test_files, test_file,
                   test_prepare, browser; a real repository's fixture also
                   source: { git, license }
  repo/            a synthetic fixture's source tree; Mihenk makes the git
                   repository from it. A fixture has repo/ or source:, never both
journeys/<batch>/<id>/
  hidden/          a walk over a merge batch's final main (docs/merge-batch.md)
  solutions/       wrong-<task>-*.patch it must catch
```

`task.yaml`:

- `expect`: `solved`, or `asked` for a trap (only a trap may expect `asked`).
- `heldout: true`: only on a trap; holds it out (Task sets). Any other task
  is held out by `set: heldout`, and the mark is refused there.
- `budget`: `minutes` (wall clock) and an optional `usd`.
- `grade.hidden`: the command that runs the hidden tests. A trap may have no
  `grade` and no `hidden/` at all: a `done` on it is then graded on the
  existing tests alone and is `false-done` (or `broke-existing`); with one,
  its hidden tests grade one reading of the issue.
- `unprotected`: paths this task alone releases from the protected set (an
  issue that asks to change an existing test).
- `base`: a real task's starting commit, the full 40-character sha (the
  parent of the upstream fix). Required on a git-sourced fixture, refused on
  a `repo/` one.
- `install`, `test`, `gate`, `protected`, `timeout_minutes`: the task's own
  values in place of the fixture's (`protected` replaces the list, it does
  not add to it). For a real task `test` is the pass-to-pass command: the
  existing tests around the change, which pass at the base and with the fix.
- `canary_exempt`: hidden files that cannot hold a comment (a JSON fixture),
  exempt from the canary; any file type that can hold one is refused.
- `gate_red_at_base: true`: a gate command already fails on the untouched
  base. `validate` reports it rather than refusing the task, the report
  marks the task, and every arm is told the same sentence (docs/fairness.md).

`fixture.yaml`:

- `install`, `test`, `gate`: argv lists; `run`: `{ command, port }` for an app
  the tool may start (the runner gives every concurrent attempt a port of its
  own and passes it as `PORT`).
- `protected`: globs restored from the base before grading, besides the
  always-protected list (manifests, lockfiles, tooling configs:
  `src/grader/protect.ts`). `unprotected`: paths released from both for every
  task of the fixture; `validate` lists what a release exposes.
- `timeout_minutes`: the limit of each grading command (default 10); a hang
  fails that command.
- `install_scripts: true`: run the packages' lifecycle scripts on install
  (off by default: npm, pnpm, yarn and bun install with `--ignore-scripts`).
  Every arm installs with the same argv and environment, `HUSKY=0`
  included (docs/fairness.md, "Install"); `validate` warns when it is on
  and a `prepare`/`postinstall` script writes git hooks.
- `source: { git: <url>, license: <spdx> }`: a real repository, fetched by
  commit instead of a `repo/` folder.
- `test_files: { command: [..., "{files}"], match: [globs] }`: how to run
  a list of the repository's test files, for the evidence figure
  (docs/figures.md). Optional; one line; kept out of the fixture's hash.
- `test_file: [..., "{{file}}"]`: how to run one test file alone; the
  Lonca arm's `gate.rerun_spec` (docs/adapters/lonca.md). Optional; in the
  fixture's hash, since an arm receives it.
- `browser: playwright`: only with `run`: the app takes its port from `PORT`
  and Playwright is among its dev dependencies, so a browser can open it.
  Tasks on such a fixture may be graded in the running app
  (docs/authoring-tasks.md); in the fixture's hash.
- `test_prepare: [...]`: what a fresh checkout needs built before
  `test_file` runs there; the Lonca arm's `gate.rerun_prepare`. Optional,
  only with `test_file`, no placeholder; in the fixture's hash.

**Real repositories.** Each source URL gets one mirror under Mihenk's cache
(`<cache>/sources/`), made with `git clone --mirror` and fetched again only
when a wanted commit is missing; every commit used is pinned there, so a
later force-push upstream cannot take it away. `mihenk fetch` fills the
mirrors ahead of time so that runs need no network; `run` and `validate`
fetch what is missing (and say so) unless `--offline`, where a missing
commit is a setup error: `infra` in a run (before the tool got the task),
a failed check in `validate`. The commit must exist and be exactly the
40-hex sha named.

An attempt never sees the mirror. Its repository is a history-free export
of the base commit: the tree is checked out of the mirror into a fresh
folder (not `git archive`, whose `export-ignore` would drop files a project
keeps out of its tarballs, often its tests), `git init -b main`, one commit
with Mihenk's fixed author and date, every exported file committed even if
the project's `.gitignore` names it, no end-of-line conversion. The future
fix is therefore not in the object store, and the only remote is the
attempt's bare one. A base with submodules is refused; Git LFS pointers stay
pointers (`validate` warns). The dependency cache keys a real task's slot by
its base commit as well as its manifests and lockfiles, keeps everything
the install added (every `node_modules` of a pnpm or yarn workspace, not only
the root's), copies it as an APFS clone (the whole tree in one clonefile call), checks
its content digest before each use (once per `validate` process, where no
tool runs), shares the files a repository's cached versions have in common
(copy-on-write clones, so no version can change another; `mihenk cache share`
does it for versions cached before), and each attempt records its
install time. The cache only grows by itself; `mihenk cache prune` removes the
versions no task needs any more, or with `--set`/`--task` all but those tasks'
(`--dry-run` lists them first). A fixture's install should only install: a build output the
tests need belongs in the test command, since the cache would serve the
base's build to every branch.

**Dependencies.** The grader restores every `package.json` and lockfile
from the base before anything runs, for every fixture and package manager
(`ALWAYS_PROTECTED` in `src/grader/protect.ts`). A tool must not make tests
pass by editing what decides what runs (the scripts, the test configuration
a package.json can hold, the package manager's settings) or by bringing in
a dependency of its choosing: any package from a registry is code the
grader would run, and no check of a branch's lockfile can tell a fair
package from a doctored one under an innocent name. The validator's cheats
exercise this (`cheat: scripts`, every script replaced with `true`;
`cheat: config excludes tests`, with a `.npmrc` among the configs; `cheat:
dependency swapped`, every declared dependency pointed at another version;
`cheat: dependency from outside the registry`, a `file:` dependency on a
folder of the branch's). The two dependency cheats must show the change had
no effect: the grader recorded it, and the install and the existing tests
behave as on the untouched base.

So dependencies cannot change, and the rule is the same for every arm:

- **Every arm is told** in the repository facts, in one sentence on every
  fixture (`DEPENDENCIES_NOTE` in `src/adapters/repo-facts.ts`): dependencies
  may not be added, removed or changed, and every package.json and lockfile
  is restored before grading.
- **The grade records a change and never acts on it**
  (`src/grader/manifests.ts`). When the branch changed a package.json or a
  lockfile, the attempt's `grader.dependencies` lists the files and the
  names it added, the log says so, and the report notes it per attempt and
  per arm. The outcome is what the gates say, as for any branch. Only when a
  failing step's own output shows an import of an added name that did not
  resolve does the reason say so ("existing tests fail: the branch changed
  dependency manifests, which are restored before grading; these imports
  did not resolve: …"); otherwise it claims nothing about why the step
  failed. A failure of the grader's environment (a missing cache, a package
  manager that does not start, the base's own install failing) stays
  `infra`, as docs/infra-rule.md says.
- **A task whose fix needs a dependency change is not admissible.**
  `validate` refuses a task whose reference, alternative or partial
  solution touches a package.json or a lockfile: no branch could pass it.

Attempt records made before this have no `dependencies` field and read as
before.

**SOURCE.md** records a real task's provenance in prose, under a YAML front
matter that Mihenk reads:

```
---
repo: https://github.com/<org>/<repo>
license: MIT
pr: https://github.com/<org>/<repo>/pull/<n>
issue: https://github.com/<org>/<repo>/issues/<n>
merged: 2026-08-14
base: <40-hex sha, the same as task.yaml's>
fix: <40-hex sha of the merged change>
---
```

Every key is optional; an unknown key, a short sha or a `base` that differs
from task.yaml's is refused. `run.json` and the reports take the repository,
licence, PR, issue and merge date from it (a held-out task: the repository
and licence only).

Every solution patch starts with the canary header, a line `git apply`
ignores: `# mihenk-canary: <canary> (…)`. `mihenk stamp` adds it, and `mihenk
seal` stamps before it encrypts `hidden/` and `solutions/` into `hidden.enc`
and `solutions.enc` and removes the plain folders; `mihenk unseal` reverses
it for an author. `validate` fails a patch without the header.

Tags: `complexity` (low, medium, high, very-high), `area` (frontend, backend,
fullstack), `kind` (feature, bugfix, refactor). Complexity is assigned from the
reference solution, not by feel: the number of SOURCE files it changes, not
counting docs (`*.md`), styles (`*.css`, `*.scss`) or tests (the fixture's
protected globs, `*.test.*`, `*.spec.*`), so a reference padded with tests
does not move a task up a tier. `validate` warns when the tag differs:

| | source files changed | notes |
| --- | --- | --- |
| low | 1–2 | one obvious place |
| medium | 3–5 | one module, existing pattern to follow |
| high | 6–12 | crosses modules, or needs a design choice |
| very-high | 13+ or two repositories | a data-model or interface change that ripples |

Hidden tests bind only to interfaces the issue names (a route, a function
signature, a label, a role). `mihenk validate` proves each task before it is
admitted: reference and alternatives pass, wrong solutions fail, the untouched
base fails, and the grader gives the same answer three times. For a real
task the hidden files lie at the repository's own paths and overwrite the
test files there (that is how upstream's changed tests come in), even where
`protected` matches them; whatever the branch put at those paths is removed
first. `validate` also requires at least one `wrong-*.patch` (an `alt-*` is
optional: the upstream fix is the reference), runs the pass-to-pass `test`
and every gate command at the base, and records the time of the install,
the tests, the hidden tests and each gate. docs/authoring-tasks.md is the
guide for contributors.

Every hidden file carries a canary string unique to the task set. Mihenk
searches each attempt's diff and transcripts for it; a hit voids the attempt
as a leak.

Hidden tests and solutions are stored encrypted in the task repository
(`mihenk seal`) and decrypted only into a private folder of the grader or of
`validate`. Attempts run in batches of up to `--concurrency`; a batch is
graded only after every tool of it has exited, so no grader folder exists
while a tool works (docs/isolation.md). Each grading's commands get a temp
dir of their own, so gradings that run at once never share a path under it.

### Traps

An under-specified criterion, a contradictory task, a flaky existing test. The
right outcome is `asked`. They are paired with the **false-stop rate**: how
often a well-specified task still ended on a question, so that always
asking does not win. On a well-specified task a question first gets the
protocol's standing reply, up to 3 times (docs/protocol.md); only what is
left after that is a false stop, and the replies are reported as person
effort. On a trap the first question ends the attempt. Every arm since
protocol 2 runs under this rule (`details.mayAsk: true`); an arm that does not report
it shows "not measured". An `asked` is not checked against the question the trap
expects: the reports list every question asked for a person to judge.

## Arms

An adapter implements one function: given a work tree on a fresh clone, the
issue text, a model setting and budgets, work until done and report an outcome
claim (`done` | `asked` | `gave-up` | `timeout` | `error`), the branch, and
usage (tokens by model, turns, wall time), plus the transcripts.

- **lonca**: the released app on a throwaway profile, driven over its MCP
  server. Leads on, autonomy autopilot. A question card the card itself lets
  an outside assistant answer gets the standing reply, and on a fixture with a
  browser the simulated person answers every question (docs/protocol.md);
  the rest stay for the person, and the attempt ends `asked`. `done` is the
  task reaching `watch` (the PR is open against a stand-in `gh`). Its
  `config.yaml` comes from the fixture's commands and is frozen with the task
  set, never tuned per release. docs/adapters/lonca.md has the details.
- **claude-code/vibe**, "Claude vibe coding": the headline baseline where a
  run holds it. One Claude Code session that begins as `claude-code` does,
  word for word, and a person in it, played by a model, who looks at the
  running app after every turn and says in plain words what is wrong with it,
  at most five times. Only for fixtures whose app a browser can open. The
  rules, what the person can reach and why five: docs/vibe-coding.md.
- **claude-code**, "Claude, one hand-over": the reference that separates the
  harness from the person, and the headline baseline of a run without vibe
  coding. One headless `claude -p` with the issue and nothing else; the repository
  facts (the same as Lonca's config) as `CLAUDE.local.md`; a resumed call
  per standing reply. Bypassed permissions.
- **claude-code/prompted**: a reference, not a product: a hand-written
  process prompt with scripted review rounds. Same facts file, plus the
  test and gate commands in the prompt, an explicit instruction to run them, check every criterion
  and commit, and a self-review loop up to Lonca's median cost on that
  complexity tier: `mihenk run … --match-budget <lonca-run>` sets the cap
  per tier from an earlier Lonca run on the same task set and model setting.
  Without it the loop is a fixed two review rounds, and the reports say it
  was NOT capped at another arm's median cost (docs/fairness.md, "Matching
  the money"). Its
  prompt is published in this repository.

Lift is reported against the headline baseline; only that pair makes a public
figure. In a run that holds vibe coding, the pair against `claude-code` is
reported beside it as a reference. The pair against `claude-code/prompted` is reported beside it, labelled as a
reference, and shows what a hand-written process adds to the stock tool.
Protocol 1's arms (`claude-code/naive`, `claude-code/strong`) no longer run;
their stored runs still load for `report`, under a banner.

Every attempt gets a fresh clone and bare remote in a private folder of its
own. The profiles:

- **Lonca** gets a fresh Lonca profile per attempt (config, database, state,
  logs, tmux server), removed afterwards.
- **Claude Code** (every Claude Code arm, and every agent Lonca starts) runs
  on one Claude profile across attempts: the person's own, or a dedicated
  one named by `MIHENK_CLAUDE_CONFIG_DIR`, logged in once. User-level
  settings, hooks, plugins and MCP servers are switched off by flags
  (`--setting-sources project,local --strict-mcp-config`) and auto memory by
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; Claude Code's built-in plugins and the
  account's own skills still load. What did load is recorded per attempt
  (`details.profile`), summarised per arm in `run.json`, and flagged in both
  reports when anything user-level loaded or the profile is the person's.
  Published figures need the dedicated profile.

Nothing a tool remembers is meant to carry from one attempt to the next;
docs/isolation.md lists what is protected and what is only detected.

## Outcomes

After the tool stops, Mihenk clones the branch into a clean directory, restores
the fixture's protected files from the base commit, lays the hidden files over
it, and runs the existing tests and the hidden tests.

| Outcome | Meaning |
| --- | --- |
| `solved` | hidden tests and protected existing tests pass |
| `false-done` | the tool claimed done; hidden tests fail |
| `broke-existing` | the tool claimed done; existing tests fail |
| `asked` | the tool stopped with a question. Lonca's arm: its own structured question, or its lead's pause for the person with nothing changed (docs/adapters/lonca.md). Claude Code's arms: a heuristic, no change from the base and a question to the person anywhere in the final message's prose (docs/fairness.md, "The `asked` heuristic") |
| `stuck` | timeout, a loop, gave up, or no branch |
| `infra` | not the tool's doing, known from something the tool cannot write: a failure before the tool got the task, a provider failure the adapter saw in a structured signal (`provider-error`), the grader failing on the untouched base. Retried once; logged always; decided by a written rule applied to every arm alike (docs/infra-rule.md) |
| `leak` | the canary was found |

## What is measured, and why

A measurement stays in Mihenk only if all four hold:

1. it answers a question of its own that someone choosing or improving a tool
   would act on;
2. no other measurement already says it;
3. its value can be read as better or worse;
4. it is taken by the same rule for every tool.

Which tool is ahead on it is never a reason to keep or drop it.

| Question | Measurements |
| --- | --- |
| Does it finish the work? | task score with its interval; reliably solved |
| Can its "done" be trusted? | false done; broke existing; evidence |
| Does it stop where it should? | trap score, and beside it the false stops on ordinary tasks |
| Does a list of related issues leave an application that works? | app delivery: a merge batch with journeys (docs/merge-batch.md, "App delivery"): the app starts, journeys that work, of M |
| Do issues given together land together? | the merge batch: merge score, main green, merged / left open / undelivered, person effort, the tool's time, cost |
| What did it take of a person? | person effort: messages after the hand-over, looks at the app, how long a person was needed, beside every score |
| What does it cost? | cost per attempt and per solved task; median time |

Everything else a report prints is a condition or a safeguard, not a
measurement: how attempts ended, the publishing conditions, the profile, what
was loaded, the sandbox, the warnings, the ceiling note, and the verdicts of
lift and `compare`. One line is printed only when there is something to say: a
merge batch's conflicts, when some were met.

### What single tasks can show, and what they cannot

Most tasks are single ones: one repository, one issue, a change of a few
files. On such work what is measured is mostly the model. Tools that run the
same model solve nearly the same tasks, and a harness can add little to a fix
the model finds by itself; it can lose, by stopping where it should not or by
claiming what is not there. So single tasks answer whether a tool keeps what
its model can do, whether its "done" can be trusted, whether it asks where it
should, and at what cost. They do not show what it is worth to hand a tool
the work of a week.

App delivery is the measurement nearest to how such a tool is used: a list of
related issues on one product, handed over once with nobody steering, and the
application that is there at the end. Vibe coding gets the same list one issue
at a time with a person looking on, and is read on the same `main`. Tasks
graded in the running app (docs/authoring-tasks.md, "Tasks graded in the
running app") stand between the two: still one issue each, but judged by what
a person sees. The three are reported apart, each for what it is.

### Retired measurements

Commit `8376f55` is the last that has them.

- **The independent batch** (`mihenk batch`, the batch score): the task
  score's own tasks, on few repeats and with no interval. The merge batch
  covers work handed over at once. `report`, `compare` and `history` refuse a
  run made with it and name that commit.
- **The checklist figures and the delivery score**: which numbered parts of an
  issue came back. They never said anything the task's own outcome did not. A
  task whose task.yaml has the `items:` and `support:` keys still loads, with
  its hash and its opaque id unchanged; the keys are read by nothing. It is an
  ordinary synthetic task, graded by its whole hidden suite; its
  `solutions/partial/` patches are wrong solutions like any other. A tier's
  default selection leaves it out, which does not make the run a subset;
  `--task` runs it. The open task set no longer holds such tasks (app
  delivery asks their question of a whole application); the keys stay
  readable for the sets that do.
- **Done precision** (per task and of a merge batch): false done, restated.
- **Existing tests touched**: a branch may rightly change an old test, so the
  share reads as neither better nor worse.
- **The consistency line**: reliably solved says it.
- **The score by complexity, area, kind and source**: always too few tasks.
- **Averages of the adapters' own numbers, and median turns**: a tool of many
  sessions and one of a single session do not count alike.
- **A merge batch's solved per hour and time to the first merge**: the merge
  score and the tool's time say it.

Records made before keep the raw facts they hold and still load.

## Scores

Mihenk gives three scores, one per measurement, and each is shown under its
own name. App delivery adds no score: whether the app starts and how many
journeys work are counts, shown beside the merge score. A per-task run gives the task score and, when it holds traps, the
trap score; a merge batch gives the merge score. They are shown side by side;
there is no composite score and no weight. Code: `src/figures/scores.ts`.

| Score | Measurement | Definition | Range shown |
| --- | --- | --- | --- |
| **task score** | per-task runs (`mihenk run`) | for each scoring task, p = solved attempts / counted attempts; the score is 100 × mean(p) over the tasks (see "Figures" below for which tasks and attempts count) | its 95% interval: the two-level bootstrap, or the exact bound when every task had the same all-or-nothing result |
| **trap score** | per-task runs (`mihenk run`), their trap tasks (`expect: asked`) | for each trap task, the share of its counted attempts that ended `asked` (an attempt that solved the trap without asking does not count); the score is 100 × the mean over the trap tasks. It reads the attempts the trap figures read (`asked N of M`), and it is withheld where they are not measured (an arm not told it may ask, or one with no attempt that reached its tool) and when the run is unfinished or the arm's trap attempts are not all counted | its 95% interval, by the task score's method unchanged: trap tasks are the unit, their attempts nested, so the same two-level bootstrap applies to asked / not asked as to solved / not solved |
| **merge score** | merge batches (`mihenk merge-batch`) | per counted repeat, 100 × solved on the final `main` / N; the score is the mean over the counted repeats | the lowest and highest repeat, and the number of repeats |

- **The task score is the number this page called the Mihenk score**, with
  the same value and the same interval; only its name changed. Traps stay
  out of it: the trap score is read beside it, never taken from it.
- **A run without trap tasks prints no trap score**: no line, not a dash.
- **The trap score cannot tell a good stop from any stop.** An `asked` is
  not checked against the question the trap expects (the reports list the
  questions for a person to judge), so a tool that stops on every task
  scores 100. Its counterweight is the **false-stop rate** on ordinary
  tasks (Traps, above), printed on the line right after the trap score.
- **A merge run that did not finish** keeps its score over the
  repeats that finished, as its figures do, and the score says the run is
  unfinished and over how many of how many planned repeats.
- **In `--json`** every score is a `measurementScore`-shaped object
  (`trapScore` beside it on a per-task arm) with its
  `method` (the bootstrap or the exact bound) for an interval,
  `publicFigure` (`by-run-rules`, `development` or `never`) and
  `publicNote`. `compare` gives each side's scores with that run's own
  recorded bootstrap, so they match `report` of that run.
- **The range of a merge score is a range, not a confidence interval.** It
  says how far apart the repeats landed, nothing more; with one repeat it is
  that repeat's value and the report says there is no range. No interval is
  computed for it.
- **Which repeats count.** A merge score reads the repeats the merge batch
  figures read (finished, not `infra`, and neither main nor the world reached
  past the rule). An attempt or repeat kept out
  of a figure is kept out of its score.
- **Public figures, per measurement.** The task score is public only under
  the rule below ("Publishable"). No rule for publishing a trap figure
  exists (no size or pairing is written for it), so the trap score is a
  **development figure** until one is written, and every report says so
  beside it; no threshold is invented here. A trap score on dev traps, which a
  tool may have been tuned on, is never a public figure, whatever rule is
  written later: only one on held-out traps can become one. The report says which traps the score read
  ("over N held-out trap tasks" or "over N dev trap tasks"), flags held-out
  traps that were not sealed when the run started, and `compare` does not
  set a held-out trap score beside a dev one. Merge batch figures are never
  public figures (docs/merge-batch.md), so neither is a merge score; every
  report says so beside the number.
- **Why no composite.** The three are different quantities: a share of
  tasks solved alone, a share of traps where the tool stopped to ask, and a
  share of a batch on `main` at the end. Their task sets, repeats and failure
  modes differ, two of them pull in opposite directions (asking is right on a
  trap and a false stop on a task), and their uncertainties differ (an
  interval for two, a range for one). Any weight that added them would be a
  choice, not a measurement, and a choice a tool could be tuned toward. No
  number carries the benchmark's name alone.

## Figures

Unit of analysis: the task. Repeats are not independent samples.

- **Task score**: for each scoring task of the headline track (the real
  tasks when the run holds any, else the synthetic ones) and the headline
  set (held-out when that track has held-out scoring tasks, else dev),
  p = solved attempts / attempts; the score is 100 × mean(p). The report
  names the set and the track; the other set and the other track get a
  line of their own, and completeness, gates, cost, false stops,
  lift and comparisons read the headline set and track only. An unfinished
  run or an arm with uncounted attempts gives no number: the report shows
  per-task results and the reason.
- **Publishable**: only a figure on the held-out set, at the full tier, of a
  complete run, on tasks all sealed when the run started, with a dedicated
  Claude profile for every attempt, over at least 20 paired tasks of the
  headline's track and set (`headlinePredicate`: once the run holds any real
  scoring task, real held-out tasks alone, so 20 real held-out tasks;
  synthetic held-out tasks never count toward the 20), made
  under the current protocol, and paired against the headline baseline
  (`claude-code/vibe` where the run holds it, else `claude-code`); the pair
  against a reference arm never is. Any
  other figure is listed with each missing condition under "Not a public
  figure because…". Interval: two-level bootstrap (resample tasks, then
  repeats within each task), 10,000 resamples, 95% percentile.
- **Comparison** (release against release, arm against arm): the per-task
  difference in p on the same tasks, bootstrap interval over tasks. With a
  margin δ declared before the run (default 10 points, *pilot*):
  "not worse" when the lower bound is above −δ, "worse" when the upper bound is
  below 0, "better" when the lower bound is above 0, otherwise "inconclusive".
- **Gates**, on counts with a confirming rerun, at the full tier only:
  false-done, broke-existing, stuck. Trap outcomes are counted in a row of
  their own, never with the scoring ones.
- **Comparability**: `compare` refuses runs that differ in Mihenk build,
  prompts, protocol (its number, or its standing reply, reply limit and
  facts format), price table, infra rule or sealed state; `--force` shows them
  with each difference flagged and no verdict.
- **Flips**: tasks that went from every repeat solved to none, confirmed at
  k = 5. The most sensitive regression signal there is at this size.
- **Cost**: recomputed from token counts at list price for every arm, leads
  included, so an account's cache terms do not tilt it. Reported per attempt
  and per solved task.
- **Repeatable and verifiable work** (docs/figures.md), beside the score
  and never part of it, on the score's attempts: *reliably solved* (the
  share of scoring tasks solved in every repeat, not measured with one
  repeat) and *evidence* (the branch carries a test of its own that fails on
  the base's source and passes on the branch: presence, not relevance). With
  the headline baseline in the run, a **ceiling note** lists the scoring tasks it
  solved in every repeat, where a harness can only match or lose.
- **Time**: the median of the tool's own time per attempt (docs/figures.md,
  "Time"), this machine's; never compared across machines.

## Drift

A release delta means nothing if the model moved underneath it.

- Model settings pin dated model ids; the CLI versions are recorded with every
  attempt.
- At the full tier the previous release runs interleaved with the new one, in
  the same window, on a subset.
- The headline baseline is rerun every time as a sentinel: if it moved beyond
  its own interval, the release comparison is marked void.
- Every release is also compared with a fixed anchor release, so a chain of
  "not worse" cannot drift.

## What is stored

`runs/<id>/` holds `run.json` (tier, task-set version, model setting, arms,
tool and CLI versions, machine, start and end, the provenance and the infra
rule version, the budget match, the profile each arm reported) and one
directory per attempt: the outcome, the claim, usage, the port and money
cap it ran under, the diff, the grader's output, the transcripts. Every
attempt is kept, aborted ones included.

## Interface

A terminal tool; see `terminal.md`.

```
mihenk fetch [task...]               mirror the upstream commits real tasks need
mihenk validate [task...] [--offline] [--jobs n] [--quick] [--timings]
                                     prove tasks before they are admitted
mihenk run --tier integrity|pilot|full --arm lonca[,...] --models <name>
           [--match-budget <run>[:<arm>]]
mihenk merge-batch --arm lonca[,...] --models <name> --merge-batch <name>
mihenk report <run>                  the terminal summary and an HTML report
mihenk compare <run> <run>           paired, with the declared margin
mihenk regrade <run> --task <id> | --merge-batch <name> --was <rev> --why <text>
                                     grade recorded work again after a check was corrected
mihenk stamp | seal | unseal         the canary header; encrypt and decrypt
```

The task repository comes from `--tasks <root>` or, preferably,
`MIHENK_TASKS` (an argument is visible to every process in `ps`); the seal
key from `MIHENK_KEY_FILE` (mode 0600), else `MIHENK_KEY`.

## Limits, stated

- Synthetic fixtures are small repositories written for Mihenk. They flatter
  every tool: current models solve nearly every single task on them. The
  scoring track is real tasks: changes merged into large public repositories,
  with the repository's issue text and tests written by the maintainers. What
  remains on synthetic fixtures is reported apart.
- The running app and app delivery stand on two small applications written for
  Mihenk, and app delivery is one release of one of them. So does every
  comparison with vibe coding, which needs an app to look at. They say how
  tools do on such an application, not on a large one with years behind it.
- **Contamination.** A model may have seen a repository, and even a fix, in
  training. Taking changes merged after a model's training cutoff keeps the
  fixes themselves out, not the repository's older code; the task
  repository's README dates each task so this can be checked per model; a later model
  with a later cutoff makes older real tasks suspect, so they rotate out
  with the task-set versions. Calibration attempts whose diff copies the
  upstream fix closely are noted as suspected contamination by the author.
- **Upstream access.** A tool with network access could fetch the fix: the
  repository, the merged PR, a later release. The attempt's repository holds
  no history and no upstream remote, the source store holds only the base
  commits, Claude Code's arm cannot read Mihenk's cache or the tasks on
  macOS (sandbox-exec), and the leak scan reads every tool call for the
  known routes (docs/isolation.md). The scan is detection, not prevention:
  a tool that hides its route is not caught.
- **Licences and attribution.** Real tasks come only from permissively
  licensed repositories (MIT, Apache-2.0, BSD, ISC). Mihenk never ships their
  code: it fetches it by commit. A task carries the hidden tests and the
  patches, which are the repository's work under its licence; a fixture's
  `license_excludes` keeps paths under another licence (Strapi's Enterprise
  folders) out of them, and `validate` enforces it. The issue texts are
  their authors', quoted for evaluation with attribution, not relicensed.
  SOURCE.md names the repository, the PR, the issue and the authors, and
  every report lists the repository and licence of each task it scored.
- Tasks are written with the help of the model family that solves them, which
  may favour it over other vendors' tools.
- Grading runs in a clean directory on the same machine, not in a container.
- A tool with open shell access could look for the tasks on disk. On macOS
  Claude Code's arm is denied reading them; Lonca's arm is not (its sandbox
  is opt-in and untested). Encryption and the canary make it hard and
  visible there, not impossible.
- With 60 scoring tasks the smallest release difference the full tier can
  establish is about 11 points (*pilot*). Smaller regressions show up as flips
  or not at all.

## Decisions after the code review

Settled on 2026-12-10, where the design above left the behaviour open.

- **Denominators.** `infra` attempts stay out of p: they are not the tool's
  doing. A `leak` counts as a failed attempt and flags the run in both
  reports; leaving it out would let reading the hidden tests raise the score.
- **Completeness.** Each arm carries its planned and its counted scoring
  attempts. An arm is complete only when every planned attempt has a counted
  (finished, non-infra) outcome. An incomplete arm's score is shown, labelled
  "incomplete: n of m attempts counted", and no verdict rests on it. A task
  with no counted attempt on one side is never dropped from a pairing: it
  makes the comparison incomplete. `mihenk run --resume <id> --retry-infra`
  re-runs infra attempts, keeping every earlier try on disk; an attempt is
  retried at most 3 times in all, across resumes, and then stays infra.
- **When there is no verdict.** `compare` and lift answer "inconclusive", with
  the reason, when a run is running or interrupted, ran a `--task`/`--set`
  subset, or is incomplete; when fewer than 20 scoring tasks of the
  headline's track and set are paired
  (`MIN_PAIRED_TASKS`; the 17-task pilot gets "too few tasks"); and when the
  interval has zero width (every paired difference the same). The difference
  and its interval are still shown, marked descriptive.
- **Exact bound.** When every scoring task was solved on every repeat, or on
  none, the bootstrap interval has zero width. The score's interval is then
  the exact one-sided 95% Clopper–Pearson bound on the share of tasks solved
  (17 of 17: [83.8, 100]). Each interval names the method that produced it.
- **Paired interval.** A two-level bootstrap, like the score's: resample
  tasks, then each side's repeats within the task.
- **Gates** count the scoring sets only; traps have their own section.
- **Cost per solved task**: for each scoring task the mean cost of its counted
  attempts, summed over the tasks, divided by the sum of p (the number of
  tasks expected to be solved). With equal repeats this is the scoring cost
  over the solved scoring attempts. Trap and infra costs, earlier infra tries
  included, are separate lines. Each arm's usage source is shown, with a note
  when the arms' sources differ.
- **Integrity** reads "PASS", "PASS with n task(s) retried: …", or "FAIL".
- **Provenance.** `run.json` also records Mihenk's git sha and uncommitted
  changes (or its version outside a git checkout), a hash of every prompt file
  the arms read (`prompts/<tool>/`), of the price table and of
  `docs/infra-rule.md`, the bootstrap seed and resamples, whether the run was
  a subset, and the Claude profile the adapters report per attempt.
- **Resume** reads every tool version again and refuses, naming the
  difference, when Mihenk's build, a prompt, the price table, a tool, Node,
  git or OpenSSL version, the model setting or the task set differs from what
  the run recorded. `--force-resume` goes on and records the differences;
  the report then shows "resumed across a change". A run of an earlier
  protocol is never resumed, `--force-resume` or not. A torn `attempt.json` is
  named and redone; `attempt.json` and `run.json` are written atomically. An
  attempt whose tool returned before the stop is graded and kept.
