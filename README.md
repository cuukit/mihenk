<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mihenk-logo-on-dark.svg">
    <img src="assets/mihenk-logo-on-light.svg" alt="Mihenk" width="300">
  </picture>
</p>

<p align="center">
  An independent benchmark for AI coding harnesses.
</p>

## Mihenk 1.0 candidate

The [experimental standard](docs/standard.md) (method revision 2) scores a
single harness on autonomy, reliability, verification, coordination, recovery
and long-horizon work, by outcomes only. Any executable can implement its JSON
interface: it finishes a stage or asks about one of the task's topics, and the
runner counts required clarifications apart from help. In revision 2 a grade
runs in its own process and observes the submission only through a separate
sandbox, so that a submission cannot certify itself. Revision 1, the first
delivery, ran submitted code inside the judging process: a submission could
certify itself, and its results are not valid.

The **Mihenk Score** weights the six tracks equally. **Harness Lift** is a
separate signed difference against a reference the evaluator chooses, only
between complete runs of the same revision, suite, model and environment, and
it never changes either score. Intervals are 95% Student t intervals over
independent task families (Satterthwaite degrees of freedom over the strata), withheld
with the reason when the families cannot support one. Operational metrics
(time, timeouts, questions, resources) sit beside the score, never in it. A runner failure is `infra` only before the
participant's first invocation, on a Docker daemon or transport error, or
when the verdict process cannot start or load its grade; anything else after
the participant starts is a failure. An attempt that stops on `infra` is kept
as a void attempt and never scored. Every run file gets a record beside it: a
manifest of hashes, optionally signed with an ed25519 key, that `standard
verify` checks, so later edits are detectable. A signature does not show that
the run was honest or the environment the claimed one, so keeping evaluators
to their void attempts still needs an independent runner, which is not built
(see [Run records](docs/standard.md#run-records)).

Every report names its execution mode at the top. Local mode isolates nothing:
submitted code can find the grade through the process list, and a detached
participant process can outlive its invocation and act during grading and
later trials. It is for trusted scripts only and not comparable with isolated
runs. Docker mode runs the participant, the verdict and each exercise in
containers with no network and removes them after each invocation, so on its
own it is for offline participants only. With `--gateway FILE` the participant
reaches only a runner-owned, metered gateway to allow-listed upstreams, which
injects the credential itself; see [Gateway](docs/standard.md#gateway). Symlinks, FIFOs, sockets, device files
and `.git` directories left in a workspace are not graded, though they count
toward its budget.

So far only scripted participants have been run, and Docker mode only on
Docker Desktop on macOS arm64; a native Linux daemon and any real harness are
untested (see [Reviewed and not reviewed](docs/standard.md#reviewed-and-not-reviewed)).

This is an experimental candidate: every result is `publishable: false`,
there is no leaderboard, and the equal weights and three repeats are design
proposals, not validated constants. Run `node dist/cli.js standard --help`
after building. No official 1.0 results have been issued.

## Existing issue-to-branch experiments

The commands below use the earlier product comparison protocol. Each tool
receives a repository and an issue. Mihenk grades the returned branch with
hidden tests. For this protocol the stock Claude Code adapter serves as the
baseline. The [fairness notes](docs/fairness.md) explain differences in
permissions, delivery and accounting. A new per-task run can request a
common cap with `--shared-budget-usd 2`. See the [comparison controls](docs/standard.md#existing-product-experiments).

*Mihenk* is the Turkish word for a touchstone: the stone a goldsmith rubs gold
on to see how pure it is.

![The report of a run](assets/screenshots/example-report.svg)

The screenshots on this page are the output of one real run of the example
tasks, made with the commands under [Quick start](#quick-start) under
[protocol 3](docs/protocol.md), before the five scores were named. All four
are stale in their wording, and a run today differs from them:

- `assets/screenshots/example-run.svg` and
  `assets/screenshots/example-report.svg` label the headline "Mihenk score";
  today it is the **task score**, and a run that holds traps prints the
  **trap score** right after it (on dev traps here, so never public).
- `assets/screenshots/example-report-html.png` titles its headline panel
  "Mihenk score of …"; today's page says "Task score".
- `assets/screenshots/example-compare.svg` prints the line `score  A … B …`;
  today it reads `task score  A … B …`.

Protocol 4 also adds one sentence about dependencies to what every arm is
told, and a note on an attempt whose branch changed a dependency file; how
outcomes are decided did not change. The figures in the screenshots are the run's own and are unchanged by
any of this.

## Contents

- [Status](#status)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Reading a report](#reading-a-report)
- [A summary across runs](#a-summary-across-runs)
- [Comparing two runs](#comparing-two-runs)
- [Tiers, sets and tracks](#tiers-sets-and-tracks)
- [Tasks](#tasks)
- [Tools under test](#tools-under-test)
- [Batches](#batches)
- [Merge batches](#merge-batches)
- [Fairness and isolation](#fairness-and-isolation)
- [Limits](#limits)

## Status

Mihenk 0.1 runs end to end: it proves tasks, runs them through three arms,
grades the branches, and reports a task score with its interval (and a batch score and a merge score for the batch measurements). It was started to
measure [Lonca](https://cuukit.com) on every release, and is built so
that any tool can be put under it.

What is not there yet, said plainly:

- **No public figure has been produced.** A figure is public only when it
  comes from the held-out set, at the full tier, on sealed tasks, with at
  least 20 tasks paired against stock `claude-code`. Those 20 are counted on
  the headline's track: once a run holds any real scoring task, only real
  held-out tasks count, so a public figure needs 20 real held-out tasks;
  synthetic held-out tasks never make up the number. Mihenk checks these conditions
  itself and prints "Not a public figure because…" on every report that
  misses one.
- **The real task set is small.** The open set has 14 real tasks from seven
  repositories. It has to grow to several dozen from many repositories
  before a score means much.
- **Part of the set has never been run.** The open set is task set 0.7. No
  tool has been run on its checklist tasks or on nine of its twelve traps
  yet.
- **No long task.** Every task is one pull request's worth of work, most of
  them bug fixes of a few files. Work that takes hours, spans repositories
  or has to be split into several changes is not measured.
- **Only macOS has been used.** The read sandbox for the Claude Code arms
  uses `sandbox-exec`; elsewhere those arms run without it and the report
  says so.

## How it works

A **task** is a repository at a base commit, an issue, and hidden tests.

1. Mihenk makes a fresh clone of the repository at the base commit, with no
   upstream history, and a bare remote next to it.
2. The **tool under test** gets the clone, the issue text and the
   repository's facts (its test, check and run commands) in its own native
   form. It hands back a branch, or stops with a question. A question on an
   ordinary task gets one fixed standing reply, up to three times, and the
   work goes on; the replies are reported as human effort. On a trap the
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

The **task score** is the share of tasks solved, from 0 to 100: each task
counts once, by the share of its repeats that were solved. It always comes
with a 95% interval, and a report never shows it without the tier, the task
set, the models and the number of tasks. Beside it a per-task run gives a
**trap score** (on traps, how often the tool stopped to ask) and a
**delivery score** (on checklist tasks, the share of the request's parts
delivered); batches and merge batches have a **batch score** and a **merge
score**. The five are shown side by side and never added into one number
(see
[Reading a report](#reading-a-report)).

Three things are kept out of the task score on purpose:

- **Gates**: false "done", broken existing tests and stuck attempts are
  counted on their own. A tool cannot buy its way past them with a higher
  score.
- **Traps**: tasks where the right outcome is to stop and ask (an issue that
  contradicts a rule in the repository, leaves out a number or a unit, names
  a document or a target that does not exist, or asks for two things that
  cannot both hold). They are reported apart.
- **Cost and time**: per attempt and per solved task, recomputed from token
  counts at list price.

## Quick start

You need Node 22 or newer, pnpm and git. The `claude-code` arms need the
[Claude Code](https://claude.com/claude-code) CLI, signed in. The `lonca` arm
needs the Lonca app.

```bash
git clone https://github.com/cuukit/mihenk.git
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

![A run](assets/screenshots/example-run.svg)

Here both arms solved the ordinary task every time. On the trap, the
prompted arm, whose prompt says to stop when the issue leaves a decision to
its author, asked each time; the stock arm, given the issue alone, guessed
and said it was done.

**Read the result.** `run` prints the run's id when it ends.

```bash
node dist/cli.js report <run-id>
```

```bash
node dist/cli.js report <run-id> --html --out report.html
```

![The HTML report](assets/screenshots/example-report-html.png)

Every command explains itself with `--help`.

## Reading a report

- **One score per measurement**, each under its own name; there is no
  composite and no weight ([docs/design.md](docs/design.md#scores) says why:
  the units differ, and any weight would be a choice a tool could be tuned
  toward).
  - **task score** (`mihenk run`): 100 × the mean over tasks of each task's
    solved share, with its 95% interval. The interval comes from a two-level
    bootstrap: tasks are resampled, then the repeats inside each task. With
    few tasks it is wide, and the report leaves it wide. It is the number
    earlier versions called the Mihenk score, unchanged.
  - **trap score** (`mihenk run`, its trap tasks): per trap task, the
    share of counted attempts that stopped and asked (solving a trap
    without asking does not count); 100 × the mean over trap tasks, with a
    95% interval by the task score's bootstrap. Not measured for an arm not
    told it may ask. Printed only when the run holds traps. It reads the
    held-out traps (`heldout: true`) alone when the run holds any, else the
    dev traps, never both, and says which; on dev traps it is never a public
    figure. An `asked` is
    not checked against the question the trap expects, so a tool that
    always stops scores 100: the false-stop rate on ordinary tasks, printed
    right after it, is its counterweight.
  - **delivery score** (`mihenk run`, its checklist tasks): the checklist
    figure *items delivered*, named: per task the mean share of items
    delivered, 100 × the mean over checklist tasks, with its 95% interval.
    Printed only when the run holds checklist tasks.
  - Trap and delivery scores are development figures: no rule for
    publishing them exists yet, and the report says so beside them.
  - **batch score** (`mihenk batch`): per repeat, 100 × solved / N; the mean
    over repeats, with the lowest and highest repeat and the number of
    repeats. That is a range, not a confidence interval.
  - **merge score** (`mihenk merge-batch`): per repeat, 100 × solved on the
    final `main` / N; the mean, the range and the repeats, as for a batch.
  - The repeats that count are the ones the batch and merge figures already
    count (an `infra` repeat, or a merge repeat whose main or world was
    reached past the rule, stays out). Batch and merge scores are never
    public figures, and the report says so beside them.
- **scoring / traps**: how many attempts ended in each outcome.
- **gates**: the three counts that sit outside the score.
- **consistency**: how many tasks were solved every time, never, or only
  sometimes. A tool that solves a task two times in three is not reliable on
  it.
- **repeatable and verifiable work**: four figures beside the score, never
  part of it ([docs/figures.md](docs/figures.md)). *Reliably solved*: the
  share of tasks solved in every repeat. *Done precision*: of the attempts
  that claimed done, the share the hidden tests confirmed. *Evidence*: the
  share of attempts whose branch carries a test of its own that fails on
  the base and passes on the branch (it measures presence, not relevance).
  *Existing tests touched*: the share of attempts that modified or deleted
  a test the repository had (information, not a fault).
- **ceiling**: when `claude-code` is in the run, the tasks it solved in
  every repeat; on those a harness can only match or lose.
- **cost** and **time**: per attempt and per solved task.
- **profile / loaded / sandbox**: what the tool's sessions had loaded
  (plugins, MCP servers, hooks, memory) and what they were kept from reading.
- **by complexity / area / kind**: the score per slice, shown only when the
  slice holds enough tasks.
- **human effort**: the standing replies an arm needed per scoring attempt,
  and the share of attempts that needed one. Not a failure; a person would
  have spent that time.
- **Not a public figure because…**: the conditions this run misses. When the
  line is absent, the figure may be published.

## A summary across runs

`templates/summary-report.html` is one self-contained page (light and dark, charts,
a table under each group of charts) for a comparison across tools, versions and
tiers. It is filled from a data file:

```bash
node scripts/render-summary.mjs examples/summary-report.sample.json out.html
```

The sample holds made-up numbers and says so. [docs/summary-report.md](docs/summary-report.md)
describes the data and the chart types.

## Comparing two runs

```bash
node dist/cli.js compare <run-a> <run-b>
```

![A comparison](assets/screenshots/example-compare.svg)

A comparison is paired: it looks only at tasks both runs attempted, and at
the difference per task. The repeatable and verifiable figures of both sides
are shown beside it, with no verdict. The verdict is one of `better`, `not worse`, `worse`
or `inconclusive`, against a margin (10 points unless the run declared
another) fixed before the run. Fewer than 20 paired tasks give no verdict
(each run counts only its headline's track and set: its real tasks alone
once it holds a real scoring task),
and a wide interval is never read as "no difference".

`compare` refuses two runs that differ in the Mihenk build, the protocol, the
prompts, the prices, the infra rule or the task set. `--force` compares them anyway, marks
the result and gives no verdict.

Use it for two versions of one tool on the same tasks (did the release keep
its quality?) or for a tool against a baseline arm (what does the tool add?).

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
on these. **Synthetic** tasks are written by hand on small repositories; they
are the integrity tasks and the traps, and are reported apart.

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
```

[`examples/`](examples) is a complete small task repository. Point Mihenk at
another with `--tasks <folder>` or the `MIHENK_TASKS` variable.

**The open task set** is [cuukit/mihenk-tasks](https://github.com/cuukit/mihenk-tasks):
the development, integrity, trap and merge tasks of task set 0.7, with their hidden
tests and solutions. Real tasks come from Mantine, Radix Primitives, React
Hook Form, Strapi, Zod, ESLint and GraphQL.js.

```bash
git clone https://github.com/cuukit/mihenk-tasks.git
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
- **Checklist tasks**: an issue of 5 to 9 numbered requirements, each
  proven by hidden tests of its own. The 5 to 9 is a hard limit: the loader
  refuses a checklist task with fewer or more items. They run like any task; the report
  adds how much of the request came back and how often "done" was said
  with parts missing, never in the score ([docs/checklist.md](docs/checklist.md)).
  The examples hold one: `node dist/cli.js validate --tasks examples/checklist`.
- **The canary**: every hidden file and solution carries the task set's
  canary string. Finding it in a tool's transcript or branch is a `leak`.
  Please do not publish hidden tests or solutions of a held-out set, and keep
  the canary in anything derived from a task.

## Tools under test

Each tool is an **arm**. Three exist today:

| Arm | What it is |
| --- | --- |
| `lonca` | [Lonca](https://cuukit.com), driven from outside over its MCP server on a throwaway profile ([how](docs/adapters/lonca.md)) |
| `claude-code` | Claude Code as a person uses it, headless: the issue alone, the repository facts as `CLAUDE.local.md`, the standing reply to its questions. The headline baseline |
| `claude-code/prompted` | a reference, not a product: Claude Code with a hand-written process prompt (plan, run the repository's checks, review its own work until clean) and scripted review rounds; with `--match-budget` it is capped at the first arm's median cost. Its comparison is reported, labelled, and never a public figure |

Every arm gets the same repository facts and the same answer to a question
(docs/protocol.md). Protocol 1's arm names, `claude-code/naive` and
`claude-code/strong`, are refused by `run`; their runs still load for
`report`.

The models are named by a setting in [`models/`](models): `low` puts Claude
Haiku in every role, `mid` Claude Sonnet. Arms are compared on the same
setting, so a difference is the tool's and not the model's.

**Adding a tool** is one adapter: a class that implements `Adapter` in
[`src/adapters/types.ts`](src/adapters/types.ts) and an entry in
[`src/adapters/registry.ts`](src/adapters/registry.ts). The adapter receives
the clone, the issue, the model setting and a budget; it returns what the tool
claimed (`done`, `asked`, `gave-up`, …), the branch, and the token usage. It
knows nothing about hidden tests or grading, and the tasks and the grader know
nothing about the tool.

## Batches

A per-task run hides what an orchestrating tool is for, because Mihenk does
the orchestrating. `mihenk batch` hands N tasks to an arm once, at t0, and
then withdraws. It then reports how much of the batch comes back solved, how
fast, and with how many person actions. The arms are:

- Lonca, on one app instance;
- stock Claude Code in one session (the headline baseline);
- a fanout reference, which Mihenk starts as N stock sessions at once.

```bash
MIHENK_TASKS=$PWD/mihenk-tasks node dist/cli.js batch --arm claude-code,claude-code/fanout --models low --task fe-real-01 --task fe-real-02 --task fe-real-03
```

`report <run-id>` then shows, per arm, the **batch score** (per repeat
100 × solved / N, the mean over repeats, and the range from the lowest to
the highest repeat: a range, not a confidence interval; never a public
figure), and per repeat:

| Figure | Meaning |
| --- | --- |
| solved, of N | the tasks whose branch passes the hidden tests and the repository's own; the headline batch figure |
| delivered / undelivered | the tasks that came back with a branch and a done claim, and those that did not |
| done precision | of the done claims, the share that were solved |
| wall time | from t0 to the last task settled |
| time to the first solved task | how long a person waits for the first finished piece of work |
| person actions | the standing replies given, and the questions only a person could answer |
| interference | a task's branch found in another task's repository |
| cost | of the batch, and per solved task |
| peak parallelism | the tasks in progress at once, where the tool lets Mihenk see it |

Mihenk does not set a tool's concurrency and never hands the tasks over in
waves. A batch holds an installed copy of every task's repository at once,
so a batch of large repositories needs the disk for all of them.

A batch's per-task results never enter a per-task score. See
[docs/batch.md](docs/batch.md) for the rules, the figures and their limits.

## Merge batches

A batch's tasks live in repositories of their own and never meet. A merge
batch hands over N issues of ONE repository: some change the same lines,
some need another issue's work first. Every arm works against one remote
that merges a clean pull request against `main` at once and keeps a
conflicting one open until its branch merges cleanly. What is graded is the
final `main`: its own tests, and each task's hidden tests on it.

```bash
node dist/cli.js validate --merge-batch tiny-merge --tasks examples
```

```bash
node dist/cli.js merge-batch --arm claude-code,claude-code/fanout --models low --merge-batch tiny-merge --tasks examples
```

`validate --merge-batch` admits a merge batch only when its seven rules
hold: among them, that every task's hidden tests fail at the base and pass
with all the references applied, that each test needs its own task's work,
and that every declared conflict and dependency is real.

The headline is solved on main, of N, and the **merge score** is made of it:
per repeat 100 × solved on main / N, the mean over repeats, and the range
from the lowest to the highest repeat. Beside it are main green, merged,
left open, undelivered, done precision, the times, person actions, cost and
the conflicts met. A merge batch figure is never a public one. `tiny-merge`
is three small issues on `tiny-shop`; the open task set holds `shop-merge`,
eight issues of one repository. See
[docs/merge-batch.md](docs/merge-batch.md) for the rules.

## Fairness and isolation

- [docs/protocol.md](docs/protocol.md): the five rules every arm runs under,
  the standing reply, and the freeze.
- [docs/fairness.md](docs/fairness.md): what each arm is given, how the money
  is matched, and the differences that remain between arms.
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
- Wall time is this machine's.

## Licence

Apache-2.0. See [LICENSE](LICENSE). The logo's story is in
[assets/logo-story.md](assets/logo-story.md).
