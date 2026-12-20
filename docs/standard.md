# Mihenk 1.0 candidate

The standard evaluates a coding harness with a declared model and resource
environment. A single participant earns a **Mihenk Score**. Selecting a
baseline adds **Harness Lift** in points. Neither the presence nor the
performance of another participant changes the score.

**Status: experimental.** There is no official 1.0 suite or leaderboard yet.
Every result carries `publishable: false`. The six examples exercise the
protocol. They are too small, public and short to rank products.

## Reproduce the calibration

From the repository root with Node 22 and pnpm installed, run the following
commands. Pick a new output filename on each run.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js standard check standard/example -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard run standard/example --participant reference \
  --model scripted --environment local --out check.json \
  -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard score standard/example check.json
```

The check runs an unchanged submission and the supplied reference once per
task. It requires the first to fail and the second to pass unaided. The
reference script knows the solutions and should score 100. This is a check
of the machinery only.

For a comparison, supply two trusted executables. Use absolute script paths.
The executable is responsible for configuring the declared model. The
runner invokes each command directly, with no shell interpolation.

```sh
node dist/cli.js standard pair "$SUITE" --baseline A --participant B \
  --model "$MODEL_AND_EFFORT" --environment "$IMAGE_AND_LIMITS" --out pair.json \
  -- "$ADAPTER_A" ::: "$ADAPTER_B"
node dist/cli.js standard score "$SUITE" pair.json
node dist/cli.js standard lift "$SUITE" single-a.json single-b.json
```

The pair command alternates the first participant by task and repeat.
Separate runs can also be paired, but time of day and model drift can then
confound the estimate. Recompute from the raw records using the original
build. The CLI checks the suite fingerprint and engine build. Lift requires
the same model and environment labels and matching runtime metadata.
Record exact participant versions in the labels. The labels are declarations,
not independent observations of calls, compute, provider versions or spend.

## Score and sampling unit

For each task, divide successful trials by scheduled repeats. An autonomy
trial must also report zero interventions. A reliability task earns one only
if **every** repeat passes. Failures and participant timeouts earn zero.
Every stage must pass for the trial to pass. Each track is the arithmetic
mean of its task values, multiplied by 100. The Mihenk Score is the
arithmetic mean of the six track scores. Each track therefore accounts for
one sixth regardless of its size. These are proposed weights. The suite
fingerprint fixes the repeat count, which particularly affects reliability.

A score of 78 means a mean of 78 across the six track percentages under
that exact protocol, task distribution and environment. It cannot be
interpreted as the probability of fixing an arbitrary issue.

| Track | Evidence | Limitation of the example |
| --- | --- | --- |
| Autonomy | Correct result without human help | Intervention counts are self-reported |
| Reliability | Success on every fresh repeat | Three trials give limited resolution |
| Verification | The delivered regression test passes on the fix and fails on a known defect | One defect cannot demonstrate broad test quality |
| Coordination | A component hand-off and integrated behavior both pass | Sequential integration does not test parallel conflicts |
| Recovery | A prescribed file rolls back after the first milestone and the harness resumes with a cold home | One failure mode |
| Long horizon | Later requirements preserve earlier behavior and every milestone passes | Four short stages cannot establish hours of autonomy |

**Harness Lift** is B's score minus A's score. It uses the same six weights
and paired task IDs. Wins, ties and losses count tasks by their score
difference and have no influence on the weights. The estimate captures
the entire change between the two configurations. To attribute gains to
a particular component, change only that component across the pair.

The 95% percentile interval resamples whole tasks within each track,
preserving pairs, with 10,000 draws and seed 20261210. The engine withholds
the interval below five tasks in any track or when the interval collapses.
This guard is not a power analysis. The interval describes task sampling,
with observed repeats fixed. It does not account for shared repositories,
dependence between tasks, training contamination or provider drift.

## External participant and suite contracts

- `src/standard/suite.ts` loads `suite.json`. It requires a version, name,
  3–100 repeats and all six tracks. Each task declares an ID, track, ordered
  issue strings and a total time limit in seconds. Recovery tasks also name
  one top-level base file as `rollbackFile`. The normalized manifest, base
  files, executable bits and judges determine the suite fingerprint. Give
  held-out tasks opaque IDs. Keep judges self-contained and pin external
  dependencies in the environment.
- `src/standard/engine.ts` starts the participant in a new copy of
  `<id>/base/` for each repeat. Read a single JSON object from stdin with
  `version, task, stage, stages, issue, remainingMs`. Stages start at 1.
  Write the solution into the working tree and return exactly one JSON
  object such as `{"help":0}` on stdout (16 KiB maximum). Count every
  human intervention in that stage. A nonzero exit or malformed response
  fails the trial. The next stage starts a new process with the previous
  edits. Recovery replaces the named file from base before stage two.
- The grader snapshots each milestone and evaluates it after the last
  stage. The trusted `<id>/grade.cjs` runs in a separate copy. Use
  `process.cwd()` for the submission and `Number(process.argv[2])` for
  the milestone. Throw an assertion on failure and export a promise for
  asynchronous checks. The judge may invoke other languages. Successful
  completion must return normally. Exit 1 fails, other errors or a 30 s
  judge timeout are infrastructure failures. No judge output is returned
  to participants.
- `src/standard/scoring.ts` computes from trial records. Missing, duplicate,
  unknown or unresolved infrastructure trials invalidate the score. Saved
  totals are ignored. Preserve the raw JSON privately. It contains task IDs.
  Output files are created exclusively and cannot overwrite a previous run.

## Requirements before an official release

Only run trusted executables, judges and submissions on a disposable host.
Local scratch directories, filtered environments and process cleanup do
not enforce a filesystem or network boundary. A same-user process could
find a judge or tamper with records. The format does not attest model
identity, enforce equal token spend or sign submissions.

An independent release needs a frozen held-out suite, repository diversity,
predeclared task sampling and weights, calibrated negative solutions and
review of alternative valid fixes. Include genuinely long workflows, real
integration conflicts, ambiguity and several injected failures. Estimate
sample sizes and uncertainty with repository dependence. Repeat the
protocol on independently operated runners with isolated filesystems,
metered inference, controlled network access and audited intervention logs.
Publish the exact suite and environment identifiers with any future score.
Task selection, budgets and graders must be fixed before seeing results.

## Existing product experiments

The original `run` and `report` commands remain separate. They retain
their historical product adapters and task scores. For those runs
`--shared-budget-usd 2` requests the lower of $2 and the task cap for
every participant. This option is incompatible with `--match-budget`.
The cap is frozen across resumes. Adapter enforcement can overshoot.
Reports show results within budget, no-reply success, reliability, regression
and false completion rates, replies, tool time and cost differences.
A shared-cap overrun or missing usage blocks a paired verdict under that
option. Differences in permissions, delivery, isolation and provider error
handling remain visible. These results do not enter the 1.0 candidate.
