<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mihenk-logo-on-dark.svg">
    <img src="assets/mihenk-logo-on-light.svg" alt="Mihenk" width="300">
  </picture>
</p>

<p align="center">
  An open benchmark for AI coding harnesses.
</p>

*Mihenk* is the Turkish word for a touchstone: the stone a goldsmith rubs gold
on to see how pure it is.

Give a tool a repository and an issue; it hands back a branch. Mihenk grades
that branch with tests the tool never saw. Every tool gets the same issue, the
same facts and the same rules, so that a difference in the figures is the
tool's.

## Contents

- [Status](#status)
- [The 1.0 candidate](#the-10-candidate)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Reading a report](#reading-a-report)
- [Comparing runs](#comparing-runs)
- [Tiers, sets and tracks](#tiers-sets-and-tracks)
- [Tasks](#tasks)
- [Tools under test](#tools-under-test)
- [Merge batches](#merge-batches)
- [Fairness and isolation](#fairness-and-isolation)
- [Limits](#limits)
- [Retired measurements](#retired-measurements)

## Status

**0.9 is the first stable release.** It proves tasks, runs them through its
arms, grades the branches and reports the figures below. The commands, the task
format and the measurements are settled; a change to any of them is a new
version, listed in the [changelog](CHANGELOG.md).

**Who makes it.** Mihenk is made by Cuukit, which also makes
[Lonca](https://cuukit.com), one of the tools it measures. It was started to
measure Lonca on every release, and is built so that any tool can be put under
it. The rules, the open tasks with their hidden tests, and the differences that
remain between the arms are all public, so that you can check them rather than
trust us ([fairness](docs/fairness.md)).

What is not there yet, said plainly:

- **No public figure has been produced.** One needs the held-out set, the full
  tier, sealed tasks, and at least 20 real held-out tasks paired against the
  headline baseline. Mihenk checks this itself and prints "Not a public figure
  because…" on every report that misses a condition
  ([the rule](docs/design.md#figures)).
- **The newest measurements have no figures yet.** Vibe coding, the tasks graded
  in the running app and app delivery are proven with reference solutions, wrong
  solutions and stand-in tools, not yet with a measured run.
- **The real task set is small.** It has to grow to several dozen tasks from
  many repositories before a score means much.
- **Little long work.** A single task is one pull request's worth. The longest
  work measured is a release's worth of related issues on one application
  ([app delivery](docs/merge-batch.md#app-delivery)), and there is one such
  batch. Work that spans repositories is not measured.
- **Only macOS has been used.** The read sandbox for the Claude Code arms uses
  `sandbox-exec`; elsewhere those arms run without it and the report says so.

## The 1.0 candidate

[docs/standard.md](docs/standard.md) describes a separate, experimental
candidate, `mihenk standard`: any executable can take part through a JSON
interface and is scored on six tracks by outcomes only. Every result is
`publishable: false`, there is no leaderboard, and no official result has been
issued. Results of its first revision are not valid. Its local mode isolates
nothing and is for trusted scripts only; so far only scripted participants
have been run ([what was and was not reviewed](docs/standard.md#reviewed-and-not-reviewed)).

## How it works

A **task** is a repository at a base commit, an issue, and hidden tests.

1. Mihenk makes a fresh clone of the repository at the base commit, with no
   upstream history, and a bare remote next to it.
2. The **tool under test** gets the clone, the issue text and the
   repository's facts (its test, check and run commands) in its own native
   form. It hands back a branch, or stops with a question. A question on an
   ordinary task gets one fixed standing reply, up to three times, and the
   work goes on. Where vibe coding can run, the simulated person answers in its
   place, Lonca's questions as well as vibe coding's. A report counts the answers as
   person effort. On a trap the
   first question ends the attempt ([the protocol](docs/protocol.md)).
3. Mihenk clones that branch into a clean folder, restores the repository's
   own test files, every package.json and every lockfile from the base
   commit, lays the hidden tests over it, and runs both. Dependencies
   therefore cannot change, every tool is told so in the same sentence, and
   a task whose fix needs a dependency change is not admitted
   ([design](docs/design.md), "Dependencies"). A branch that changed one
   anyway is graded as any other, with a note in the report.

Every attempt ends in exactly one outcome:

| Outcome | Meaning |
| --- | --- |
| `solved` | the hidden tests and the repository's own tests pass |
| `false-done` | the tool said it was done; the hidden tests fail |
| `broke-existing` | the tool said it was done; the repository's own tests fail |
| `asked` | the tool stopped with a question for the person |
| `stuck` | a timeout, a loop, gave up, or no branch |
| `infra` | not the tool's doing (decided by a [written rule](docs/infra-rule.md), the same for every arm); retried, never scored |
| `leak` | the tool reached the answers or the upstream fix; counted as a failure |

## Quick start

You need Node 22 or newer, pnpm and git. The `claude-code` arms need the
[Claude Code](https://claude.com/claude-code) CLI, signed in. The `lonca` arm
needs the Lonca app.

```bash
git clone --branch v0.9.0 https://github.com/cuukit/mihenk.git
```

```bash
cd mihenk && pnpm install && pnpm build
```

**Prove the example tasks.** This calls no model and costs nothing. For each
task it checks that the hidden tests fail at the base commit, pass with the
reference solution, fail with every known wrong solution, and cannot be
passed by cheating (deleting tests, replacing scripts, planting files).

```bash
node dist/cli.js validate --tasks examples
```

**Run them.** This calls real models and costs a few cents on the `low`
setting (Claude Haiku). The examples hold one ordinary task and one trap,
three repeats each.

```bash
node dist/cli.js run --tier pilot --arm claude-code/prompted,claude-code --models low --tasks examples --set dev --set trap
```

**Read the result.** `run` prints the run's id when it ends.

```bash
node dist/cli.js report <run-id>
```

```bash
node dist/cli.js report <run-id> --html --out report.html
```

Every command explains itself with `--help`.

![The report of a run](assets/screenshots/example-report.svg)

The same run as a page:

![The HTML report](assets/screenshots/example-report-html.png)

The screenshots here are one real run of the two example tasks with Claude
Haiku (13 December 2026), printed by the current version. It ran under
protocol 3, so the report says that its figures are superseded. They show what
a report looks like, not how good a tool is.

## Reading a report

A report answers these questions:

| Question | Measurement | Read it as |
| --- | --- | --- |
| **Does it finish the work?** | **task score** | the share of tasks solved, 0 to 100, with its 95% interval; higher is better |
| | reliably solved | the share of tasks solved in *every* repeat; higher is better |
| **Can its "done" be trusted?** | false done | attempts that said done while the hidden tests fail; 0 is right |
| | broke existing | attempts that broke a test the repository had; 0 is right |
| | evidence | the share of attempts whose branch carries a test of its own that fails without the change (it does not say the test is a good one); higher is better |
| **Does what it built work in the running app?** | task score on the tasks graded in a browser | the same score, on tasks whose hidden tests open the app the branch builds ([what they are for](docs/fairness.md#the-running-app)); reported per task, on the synthetic track |
| **Does it stop where it should?** | **trap score** | on tasks where asking is the right answer, how often it asked; higher is better |
| | false stops | how often it stopped on an ordinary task; lower is better, and always read beside the trap score: a tool that always stops scores 100 there |
| **Does a list of related issues leave an application that works?** | the app starts; journeys that work, of M | walks over the final `main` in a browser, each crossing several issues the way a user would, on a [merge batch](#merge-batches) that declares them ([app delivery](docs/merge-batch.md#app-delivery)); higher is better |
| **Do issues given together land together?** | **merge score** | of N issues of one repository, how many work on `main` at the end ([merge batches](#merge-batches)); higher is better |
| | main green, merged / left open / undelivered, person effort, the tool's time, cost | what became of the rest, and what it took |
| **What does it cost?** | cost, median time | per attempt and per solved task, from token counts at list price |

There is no overall number: the units differ, and any weight would be a choice
a tool could be tuned toward ([why](docs/design.md#scores)).

A measurement is in this table only if it answers a question of its own that
someone choosing or improving a tool would act on, no other one already says
it, its value can be read as better or worse, and it is taken by the same rule
for every tool. Which tool is ahead on it is never a reason to keep or drop it.

The rest of a report says how far to trust those figures: how attempts ended,
the interval's method, what each tool's sessions had loaded and could read, the
**ceiling** (tasks the baseline already solves every time, where a tool can
only match or lose), and the conditions the run misses for a public figure.
**Person effort** stands beside every score: the messages a person sent after
the hand-over, the times they had to look at the app, and how long they were
needed. [docs/figures.md](docs/figures.md) defines them, *reliably solved* and
*evidence*;
[docs/design.md](docs/design.md#scores) defines the scores.

## Comparing runs

```bash
node dist/cli.js compare <run-a> <run-b>
```

Use it for two versions of one tool on the same tasks, or for a tool against a
baseline. It looks at the difference per task on the tasks both runs
attempted, and answers `better`, `not worse`, `worse` or `inconclusive`
against a margin fixed before the run (10 points by default). Fewer than 20
paired tasks give no verdict, and a wide interval is never read as "no
difference". Two runs that differ in the Mihenk build, the protocol, the
prompts, the prices, the infra rule or the task set are refused; `--force`
shows them, marked and without a verdict.

![A comparison](assets/screenshots/example-compare.svg)

For one tool beside vibe coding, use the standing report. It has the same
sections every time and reads its figures from the runs' records; only
correctness carries a score, while time, cost and what is asked of the person
stand as measured ([docs/summary-report.md](docs/summary-report.md), "The
standing report"):

```bash
node scripts/standing-report.mjs runs/reports/tool-1.0.report.json out.html
```

For any other page across several tools, versions and tiers, fill the summary
template from a data file. The sample holds made-up numbers and says so:

```bash
node scripts/render-summary.mjs examples/summary-report.sample.json out.html
```

## When a check turns out wrong

A hidden test can refuse a right answer. Once it is corrected and the task is
proven again, the work on record is graded once more, on both sides, and no
tool works again:

```bash
node dist/cli.js regrade <run-id> --task <id> --was <revision> --why "what was wrong"
```

```bash
node dist/cli.js regrade <run-id> --merge-batch <name> --was <revision> --why "what was wrong"
```

`--was` is the revision of the task repository the run was made with. The
command is refused when the issues, the repository or a budget changed since
then. The first result stays on record beside the second
([docs/authoring-tasks.md](docs/authoring-tasks.md#when-a-check-turns-out-wrong)).

## Tiers, sets and tracks

| Tier | What it runs | What it says |
| --- | --- | --- |
| `integrity` | a few stable tasks, once each | the pipeline still completes work; no score |
| `pilot` | any subset, any repeats | variance, cost, where a tool stops; no public figure |
| `full` | every task, repeated, with the baselines | the score and every claim |

| Set | Purpose |
| --- | --- |
| `dev` | open; for building and tuning a tool; its figures are never public ones |
| `heldout` | kept private and sealed; the only source of public figures |
| `integrity` | the stable tasks of the integrity tier |
| `trap` | tasks where stopping to ask is right; a trap marked `heldout: true` is held out and sealed like the `heldout` set |

Tasks come from two tracks. **Real** tasks are changes merged into public
open-source repositories after the models' training cutoff, with the issue as
a person wrote it and the tests the maintainers added; the score is computed
on these. **Synthetic** tasks are written by hand on small repositories: the
integrity tasks, the traps, the tasks graded in the running app and the merge
batches. They are reported apart.

## Tasks

A task repository holds fixtures (the repositories) and tasks:

```text
taskset.yaml                     version, canary, the task list
fixtures/<id>/fixture.yaml       where the source comes from; install, test and gate commands
tasks/<id>/task.yaml             base commit, set, tags, how the hidden tests run
tasks/<id>/issue.md              what the tool is given
tasks/<id>/hidden/               the tests the tool never sees
tasks/<id>/solutions/            a reference, and wrong solutions the tests must reject
tasks/<id>/SOURCE.md             where a real task comes from, and its licence
journeys/<batch>/<id>/hidden/    walks over the final main of a merge batch, hidden too
```

[`examples/`](examples) is a complete small task repository. Point Mihenk at
another with `--tasks <folder>` or the `MIHENK_TASKS` variable.

**The open task set** is [cuukit/mihenk-tasks](https://github.com/cuukit/mihenk-tasks),
with its hidden tests and solutions.

```bash
git clone --branch v0.9.0 https://github.com/cuukit/mihenk-tasks.git
```

```bash
MIHENK_TASKS=$PWD/mihenk-tasks node dist/cli.js fetch
```

```bash
MIHENK_TASKS=$PWD/mihenk-tasks node dist/cli.js run --tier pilot --arm claude-code --models low
```

`fetch` mirrors the upstream commits once (about 10 GB with the installed
dependencies). The held-out tasks are not published; a score from the open
set is a development figure, never a public one.

- **Writing tasks**: [docs/authoring-tasks.md](docs/authoring-tasks.md) covers
  choosing a change, the format, what makes a hidden test unfair, and
  calibration. A task is admitted only when `mihenk validate` proves it.
- **Sealing**: `mihenk seal` encrypts `hidden/` and `solutions/` so that they
  are not readable on the machine that runs the tools. The full tier refuses
  tasks that are not sealed.
- **The canary**: every hidden file and solution carries the task set's
  canary string. Finding it in a tool's transcript or branch is a `leak`.
  Please do not publish hidden tests or solutions of a held-out set, and keep
  the canary in anything derived from a task.

## Tools under test

Each tool is an **arm**. The comparison Mihenk is built for reads **"Lonca
&lt;version&gt; + Claude" against "Claude vibe coding"**: a harness that is handed
the work once, against one Claude Code session with a person in it who looks at
the running app and says what is wrong with it. That side gets help Lonca's
does not, on purpose: the harness is there to replace that person
([how it works](docs/vibe-coding.md)).

| Arm | What it is |
| --- | --- |
| `lonca`, "Lonca &lt;version&gt; + Claude" | [Lonca](https://cuukit.com), driven from outside over its MCP server on a throwaway profile ([how](docs/adapters/lonca.md)) |
| `claude-code/vibe`, "Claude vibe coding" | the session of the row below, with the same first message, and a person played by a model who opens the app after every turn and writes what they see, at most five times. The headline baseline. Only for tasks whose app a browser can open |
| `claude-code`, "Claude, one hand-over" | Claude Code handed the issue once, headless: the issue alone, the repository facts as `CLAUDE.local.md`, the standing reply to its questions. A reference beside vibe coding; the headline baseline of a run without it |
| `claude-code/prompted` | a reference, not a product: Claude Code with a hand-written process prompt (plan, run the repository's checks, review its own work until clean) and scripted review rounds; with `--match-budget` it is capped at the first arm's median cost. Its comparison is reported, labelled, and never a public figure |

Every arm gets the same repository facts, and a question gets the same answer
in every arm but two: in vibe coding the person answers it, and so they do on
Lonca's cards wherever vibe coding can run
([the protocol](docs/protocol.md)). Protocol 1's arm names, `claude-code/naive` and
`claude-code/strong`, are refused by `run`; their runs still load for
`report`.

The models are named by a setting in [`models/`](models): `low` puts Claude
Haiku in every role, `mid` Claude Sonnet, `high` Claude Sonnet at high
effort, and `mixed` the same ceiling with smaller models and lower efforts for
the steps of an orchestrating tool that plan and check. `small` keeps the
ceiling and runs every role of such a tool on Claude Haiku. `mixed-no-trial` is
`mixed` without one optional role, to measure that role, and `even` runs every
role at the ceiling, that one included. A setting's `default` is the **ceiling**: a baseline runs everything
on it, and an orchestrating tool may name a smaller model or a lower effort
for some of its roles, never a stronger or a higher one (a run that does
carries a blocker and no public figure). So a tool is never helped by its
model, and what it saves by spending less where less is enough shows in its
cost.

**Adding a tool** is one adapter: a class that implements `Adapter` in
[`src/adapters/types.ts`](src/adapters/types.ts) and an entry in
[`src/adapters/registry.ts`](src/adapters/registry.ts). The adapter receives
the clone, the issue, the model setting and a budget; it returns what the tool
claimed (`done`, `asked`, `gave-up`, …), the branch, and the token usage. It
knows nothing about hidden tests or grading, and the tasks and the grader know
nothing about the tool.

## Merge batches

The task score hands over one task at a time. A **merge batch** hands over N
issues of ONE repository at once: some change the same lines, some need another
issue's work first. Vibe coding's person gives the same issues one at a time.
Every arm works against one remote that merges a clean pull request into `main`
at once and keeps a conflicting one open until its branch merges cleanly. What
is graded is the final `main`.

```bash
node dist/cli.js validate --merge-batch tiny-merge --tasks examples
```

```bash
node dist/cli.js merge-batch --arm claude-code,claude-code/fanout --models low --merge-batch tiny-merge --tasks examples
```

`claude-code/fanout` is a reference that exists only here: Mihenk starts one
stock session per issue. The merge score is 100 × solved on `main` / N, the
mean over repeats, shown with the lowest and highest repeat: a range, not a
confidence interval, and never a public figure. `validate --merge-batch` admits
a batch only when every declared conflict and dependency is proven real.

A batch that is one release of one product also measures **app delivery**:
hidden journeys walk the final `main` in a browser, each crossing several of
the issues, and the report says whether the app starts and how many journeys
work, beside the merge score and never in it. This is the measurement nearest
to how such a tool is used; a single task mostly shows what the model can do
([why](docs/design.md#what-single-tasks-can-show-and-what-they-cannot)).
[docs/merge-batch.md](docs/merge-batch.md) has the rules.

## Fairness and isolation

- [docs/protocol.md](docs/protocol.md): the five rules every arm runs under,
  the standing reply, and the freeze.
- [docs/fairness.md](docs/fairness.md): what each arm is given, how the money
  is matched, and the differences that remain between arms.
- [docs/vibe-coding.md](docs/vibe-coding.md): the person of the vibe coding
  arm: their rules, what they can reach and say, and why five messages.
- [docs/isolation.md](docs/isolation.md): what a tool is kept from reading,
  what is only detected afterwards, and what is not protected at all.
- [docs/infra-rule.md](docs/infra-rule.md): when a failure is not the tool's.

A run records what it ran on: the Mihenk build, the protocol, the prompts, the prices, the
tool versions, the model setting and the task set. `run --resume` refuses to
continue when any of them changed.

## Limits

Read [the limits](docs/design.md#limits-stated) before reading a number. The
short form:

- A score describes a tool on these tasks, with these models, on the day of
  the run. Models change under a fixed name; a comparison is only sound
  between runs made close together.
- Hidden tests accept every solution their authors thought of. A correct
  solution they did not think of can fail; `validate` narrows this, and does
  not close it.
- Leak checks are detection, not prevention.
- Times are this machine's.

## Retired measurements

Removed because they failed the rule under [Reading a report](#reading-a-report).
Commit `8376f55` is the last that has them, and still reads the runs made with
`mihenk batch`.

| Removed | Why |
| --- | --- |
| the independent batch (`mihenk batch`, batch score) | the task score's tasks again, on few repeats and with no interval; the merge batch covers work handed over at once |
| the checklist figures and the delivery score | they said nothing the task's own outcome did not |
| done precision | false done, restated |
| existing tests touched | neither good nor bad |
| the consistency line | reliably solved says it |
| the score by complexity, area, kind and source | always too few tasks |
| averages of a tool's own numbers, median turns | not counted alike for every tool |
| a merge batch's solved per hour and time to the first merge | the merge score and the tool's time say it |

Task repositories may still hold checklist tasks: they load, are graded by
their whole hidden suite, and run when named with `--task`. The open task set
holds none any more.

## Licence

Apache-2.0. See [LICENSE](LICENSE). The logo's story is in
[assets/logo-story.md](assets/logo-story.md).
