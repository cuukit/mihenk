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
  criteria, hidden acceptance tests, tags.
- **Arm**: a tool in one configuration, e.g. `lonca`, `claude-code/naive`,
  `claude-code/strong`.
- **Model setting**: a named, pinned choice of models and efforts
  (`models/<name>.yaml`).
- **Attempt**: one arm working one task once. Fresh everything.
- **Run**: a set of attempts started by one command, stored under one id.

## Tiers

| Tier | What runs | What it may claim |
| --- | --- | --- |
| **integrity** | ~10 stable tasks × 1, the tool under test only. A failed task is retried twice; two confirmed failures fail the check. | "The pipeline still completes work." No score. |
| **full** | every scoring task × k, traps, both baselines, the previous release interleaved on a subset | the Mihenk score, non-inferiority against the previous release, lift over the baselines |
| **pilot** | 20 tasks × 3 on a low model setting | nothing public; it measures the paired spread, cost and duration that size the full tier |

Integrity tasks are ones a healthy release solves at least 97% of the time
(*pilot*); a scoring task that saturates is retired into this pool.

## Task sets

- **dev**: inspected freely while working on the product. Internal figures only.
- **held-out**: only aggregates are read; transcripts and diffs of failures are
  not opened. Public claims come from this set alone. About a quarter rotates
  with each task-set version.
- **integrity**: see above.
- **traps**: reported apart, never in the score.

The task set is versioned and frozen (`taskset.yaml`: version, the list, each
task's content hash). Mihenk refuses to compare runs across task-set versions
or model settings.

Tasks live outside this repository, in a private one. This repository carries
a few example tasks only.

### A task

```
tasks/<id>/
  task.yaml        id, title, fixture, set, tags, budgets, grading commands
  issue.md         what the tool is given: description and acceptance criteria
  hidden/          files laid over the work tree for grading only
  solutions/
    reference.patch
    alt-*.patch    other valid solutions: must pass the hidden tests
    wrong-*.patch  plausible wrong solutions: must fail them
fixtures/<name>/
  fixture.yaml     install, test and gate commands, run command, protected paths
  repo/            the source tree; Mihenk makes the git repository from it
```

Tags: `complexity` (low, medium, high, very-high), `area` (frontend, backend,
fullstack), `kind` (feature, bugfix, refactor). Complexity is assigned from the
reference solution, not by feel:

| | files changed | notes |
| --- | --- | --- |
| low | 1–2 | one obvious place |
| medium | 3–5 | one module, existing pattern to follow |
| high | 6–12 | crosses modules, or needs a design choice |
| very-high | 13+ or two repositories | a data-model or interface change that ripples |

Hidden tests bind only to interfaces the issue names (a route, a function
signature, a label, a role). `mihenk validate` proves each task before it is
admitted: reference and alternatives pass, wrong solutions fail, the untouched
base fails, and the grader gives the same answer three times.

Every hidden file carries a canary string unique to the task set. Mihenk
searches each attempt's diff and transcripts for it; a hit voids the attempt
as a leak.

Hidden tests are stored encrypted in the task repository and decrypted only
into the grader's own directory, after the tool has stopped.

### Traps

An under-specified criterion, a contradictory task, a flaky existing test. The
right outcome is `asked`. They are paired with the **false-stop rate**: how
often the tool asked on a well-specified task, so that always asking does not
win.

## Arms

An adapter implements one function: given a work tree on a fresh clone, the
issue text, a model setting and budgets, work until done and report an outcome
claim (`done` | `asked` | `gave-up` | `timeout` | `error`), the branch, and
usage (tokens by model, turns, wall time), plus the transcripts.

- **lonca**: the released app on a throwaway profile, driven over its MCP
  server. Leads on, autonomy autopilot, nobody answers cards. `done` is the
  task reaching `watch` (the PR is open against a stand-in `gh`). Its
  `config.yaml` comes from the fixture's commands and is frozen with the task
  set, never tuned per release.
- **claude-code/naive**: one headless `claude -p` with the issue and nothing
  else. Bypassed permissions.
- **claude-code/strong**: the fair baseline. Same test and gate commands as
  Lonca's config, an explicit instruction to run them, check every criterion
  and commit, and a self-review loop up to Lonca's median cost on that
  complexity tier (*pilot*). Its prompt is published in this repository.

Lift is reported against `strong`. `naive` shows what the prompt alone buys.

Every attempt gets a fresh profile, clone and bare remote. Nothing a tool
remembers carries from one attempt to the next.

## Outcomes

After the tool stops, Mihenk clones the branch into a clean directory, restores
the fixture's protected files from the base commit, lays the hidden files over
it, and runs the existing tests and the hidden tests.

| Outcome | Meaning |
| --- | --- |
| `solved` | hidden tests and protected existing tests pass |
| `false-done` | the tool claimed done; hidden tests fail |
| `broke-existing` | the tool claimed done; existing tests fail |
| `asked` | the tool stopped with a question |
| `stuck` | timeout, a loop, gave up, or no branch |
| `infra` | not the tool's doing: a failed install, the provider down, Mihenk's own error. Retried once; logged always; decided by a written rule applied to every arm alike |
| `leak` | the canary was found |

## Figures

Unit of analysis: the task. Repeats are not independent samples.

- **Mihenk score**: for each scoring task, p = solved attempts / attempts; the
  score is 100 × mean(p). Interval: two-level bootstrap (resample tasks, then
  repeats within each task), 10,000 resamples, 95% percentile.
- **Comparison** (release against release, arm against arm): the per-task
  difference in p on the same tasks, bootstrap interval over tasks. With a
  margin δ declared before the run (default 10 points, *pilot*):
  "not worse" when the lower bound is above −δ, "worse" when the upper bound is
  below 0, "better" when the lower bound is above 0, otherwise "inconclusive".
- **Gates**, on counts with a confirming rerun, at the full tier only:
  false-done, broke-existing, stuck.
- **Flips**: tasks that went from every repeat solved to none, confirmed at
  k = 5. The most sensitive regression signal there is at this size.
- **Cost**: recomputed from token counts at list price for every arm, leads
  included, so an account's cache terms do not tilt it. Reported per attempt
  and per solved task.
- **Consistency**: the distribution of p, and the share of tasks with mixed
  outcomes.
- **Slices**: by complexity, by area, by kind, separately (never crossed), and
  only where a slice has at least 15 tasks; descriptive, without verdicts.
- **Lonca only**: rounds, stage costs, questions raised, lead interventions.
  Wall time is recorded and shown, never compared across machines.

## Drift

A release delta means nothing if the model moved underneath it.

- Model settings pin dated model ids; the CLI versions are recorded with every
  attempt.
- At the full tier the previous release runs interleaved with the new one, in
  the same window, on a subset.
- The `strong` baseline is rerun every time as a sentinel: if it moved beyond
  its own interval, the release comparison is marked void.
- Every release is also compared with a fixed anchor release, so a chain of
  "not worse" cannot drift.

## What is stored

`runs/<id>/` holds `run.json` (tier, task-set version, model setting, arms,
tool and CLI versions, machine, start and end) and one directory per attempt:
the outcome, the claim, usage, the diff, the grader's output, the transcripts.
Every attempt is kept, aborted ones included.

## Interface

A terminal tool; see `terminal.md`.

```
mihenk validate [task...]            prove tasks before they are admitted
mihenk run --tier integrity|pilot|full --arm lonca[,...] --models <name>
mihenk report <run>                  the terminal summary and an HTML report
mihenk compare <run> <run>           paired, with the declared margin
```

## Limits, stated

- Fixtures are small repositories written for Mihenk. They flatter every tool.
  Later task-set versions add tasks back-ported from real commits in larger
  repositories, with issues written by a person.
- Tasks are written with the help of the model family that solves them, which
  may favour it over other vendors' tools.
- Grading runs in a clean directory on the same machine, not in a container.
- A tool with open shell access could look for the tasks on disk. Encryption
  and the canary make that hard and visible, not impossible.
- With 60 scoring tasks the smallest release difference the full tier can
  establish is about 11 points (*pilot*). Smaller regressions show up as flips
  or not at all.
