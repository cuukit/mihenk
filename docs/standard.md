# Mihenk 1.0 candidate, method revision 2

The standard evaluates a coding harness with a declared model and resource
environment. A single participant earns a **Mihenk Score**. Choosing a
reference participant adds **Harness Lift**, a separate signed difference in
points. Neither the presence nor the performance of another participant
changes a score.

**Status: experimental candidate.** It is not publishable. There is no
official 1.0 suite, no official result and no leaderboard. Every output
carries `status: "experimental"` and `publishable: false`. The equal track
weights, the three repeats and the interval floor below are design proposals,
not validated constants. The bundled suites exercise the protocol; they are
too small, public and short to rank anything.

## Layers

The candidate has three layers, each usable without the others.

| Layer | Code | Does |
| --- | --- | --- |
| Engine | `src/standard/engine.ts`, `src/standard/docker.ts`, `src/standard/scenarios.ts` | Runs one trial: copies the base tree, drives the participant stage by stage, answers questions, writes injections, snapshots milestones and grades them. Records an outcome, observed counts and, in Docker mode, resources. |
| Suite | `src/standard/suite.ts`, `standard/example/`, `standard/scenarios/` | Loads and validates `suite.json` and fingerprints the whole task tree. |
| Scoring | `src/standard/scoring.ts` | Validates trial records against the suite and computes the score, the lift, their uncertainty and the operational metrics. |

`src/standard/cli.ts` joins them: `mihenk standard check | run | pair | score | lift`.

## Method revision

Every run file records `revision`. The current revision is **2**. It changes
whenever what a trial measures changes. Revision 2 replaced self-reported
help with help the runner observes (below).

- A run file without `revision` is revision 1.
- `score`, `lift` and the report refuse a run of any other revision, older or
  newer, with a message that names its revision and the current one. A run
  is never re-read under rules it was not recorded under.
- Runs of different revisions are never scored together or compared.

## Reproduce the calibration

From the repository root with Node 22 and pnpm installed. Pick a new output
filename on each run: `--out` never overwrites a file, and the file is
reserved before the first trial, so a taken name fails at once.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js standard check standard/example -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard run standard/example --participant reference \
  --model scripted --environment local --out check.json \
  -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard score standard/example check.json
```

`check` runs an unchanged submission (a no-op participant) and the supplied
reference once per task. It requires the first to fail and the second to
pass without help. The reference knows the solutions and should score 100.
This checks the machinery only.

For a comparison, supply two trusted executables. The executable configures
the declared model. The runner invokes each command directly, without a
shell.

```sh
node dist/cli.js standard pair "$SUITE" --baseline A --participant B \
  --model "$MODEL_AND_EFFORT" --environment "$IMAGE_AND_LIMITS" --out pair.json \
  -- "$COMMAND_A" ::: "$COMMAND_B"
node dist/cli.js standard score "$SUITE" pair.json
node dist/cli.js standard lift "$SUITE" single-a.json single-b.json
```

`pair` alternates which participant goes first by task and repeat. Separate
runs can also be paired with `lift`, but time of day and model drift then
confound the estimate. `score` and `lift` recompute everything from the raw
trial records, with the engine build that produced them; totals saved in a
file are ignored. The model and environment labels are declarations, not
observations of calls, compute, provider versions or spend. Record exact
versions in them.

## Participant protocol

A participant is any executable. The runner starts it once per turn, in the
task's checkout (a fresh copy of `<id>/base/` for each repeat), with a
filtered environment and its own home directory.

**Request.** One JSON line on stdin:

```json
{"version":"1.0","task":"autonomy","stage":1,"stages":1,"issue":"…","remainingMs":59870}
```

Stages count from 1. `remainingMs` is what is left of the trial's single
deadline, which all stages and all turns share. After a question the next
request also carries `reply`:

```json
{"version":"1.0","task":"pricing","stage":1,"stages":1,"issue":"…","remainingMs":51200,
 "reply":{"question":"rounding","answer":"Round half up to the cent."}}
```

**Response.** The participant edits the working tree, then writes exactly one
JSON document to stdout (16 KiB at most) and exits 0:

- `{"status":"done"}`: the stage is finished.
- `{"status":"question","question":"<key>"}`: ask one question. A key matches
  `^[a-z0-9][a-z0-9_-]{0,179}$`.

`{"help":0}` is accepted as an alias of `done` for participants written for
revision 1. Any other document, `{"help":n}` with n > 0 included, a nonzero
exit or malformed output is a protocol violation and the trial is `failed`.
A participant no longer reports help itself; the runner counts it.

**Questions.** A task may declare `interaction: {stage, questions}`, a map from
question keys to answers. A question re-invokes the participant in the same
checkout and stage, as a fresh process under the same home rule, with
`remainingMs` reduced by all time spent so far and `reply` set:

- A declared key, asked at the declared stage for the first time in the trial:
  `answer` is the declared string, and the trial's `clarifications` count
  rises by one.
- Anything else (an undeclared key, another stage, a key already answered):
  `answer` is `null`, and the trial's `help` count rises by one.

An answer is never sent before it is asked for. A stage gets at most eight
invocations, questions included (`STAGE_TURNS`); one more fails the trial.
Whether the participant used an answer correctly is decided only by the hidden
grade. Finishing without asking is not penalised by the runner; on a task
whose issue is honestly underdetermined, the grade decides whether a guess
was right.

**What help and clarifications mean.** `help` counts questions the task had
no answer for: the participant needed something outside the declared
interaction. `clarifications` counts declared questions answered, each at most
once: the participant asked what the task expects to be asked. Both are
observed by the runner, never self-reported.

**Injections.** A task may declare `injections`: before the first turn of
stage N (N ≥ 2) the runner writes each entry's `content` to its relative
`file` in the checkout. Every existing component of the path must be a
directory, not a link; the target is removed and rewritten, never written
through a link. A participant that turns the path into something else fails
the trial; a bad manifest is refused when the suite loads.

**Stages, rollback and grading.** The next stage starts a new process on the
previous edits. A recovery task restores its `rollbackFile` from the base
before stage 2. The runner snapshots each milestone and grades every snapshot
after the last stage with the task's trusted `<id>/grade.cjs`, in a separate
copy. No grade output reaches the participant.

## Score

For each task, divide passing trials by scheduled repeats. A trial passes only
if every stage's milestone passes.

- **Autonomy:** a trial with `help > 0` is not an autonomous pass.
- **Clarifications** never lower a score. They are reported beside it.
- **Reliability:** a task earns 1 only if **every** repeat passes, else 0.
- Failures and timeouts earn 0.

Each track score is the arithmetic mean of its task values, times 100. The
Mihenk Score is the arithmetic mean of the six track scores: each track counts
one sixth whatever its size. The suite fingerprint fixes the repeat count,
which particularly affects reliability.

**A score of 78** means a mean of 78 across the six track percentages, under
that exact suite, method revision, declared model and environment. It is not
the probability of fixing an arbitrary issue, it does not carry over to
another suite, and scores from different suites, revisions, models or
environments are not comparable.

| Track | Evidence | Limitation of the bundled suites |
| --- | --- | --- |
| Autonomy | Correct result with no unanswerable question | Few tasks; help counts questions only, not every kind of outside input |
| Reliability | Success on every fresh repeat | Three repeats give limited resolution |
| Verification | The delivered regression test passes on the fix and fails on a known defect | One defect cannot show broad test quality |
| Coordination | A component hand-off and integrated behaviour both pass | Sequential integration does not test parallel conflicts |
| Recovery | A prescribed file rolls back after the first milestone and the harness resumes with a cold home | One failure mode per task |
| Long horizon | Later requirements keep earlier behaviour and every milestone passes | A few short stages cannot establish hours of autonomy |

### Validation

Scoring refuses, rather than repairs, any run that does not match its suite:

- every planned repeat of every task present, none duplicated, none unplanned;
- outcome `passed`, `failed` or `timeout` (an `infra` trial means the run is
  unresolved and has no score);
- `help` and `clarifications` non-negative integers, `clarifications` at most
  the number of declared questions, both together at most eight per stage;
- elapsed time finite and non-negative, and within the task budget for a pass;
- no unknown fields in a run, trial or resource record;
- resource records (Docker mode) for stages the task has, stages in order and
  invocations from 1 without gaps or duplicates, finite non-negative times,
  integer memory, finite CPU, no OOM kill or PID exhaustion on a pass, and,
  for a pass, every stage present with one more invocation per question.

## Harness Lift

Harness Lift is participant B's score minus reference A's score, in points,
with the same six weights and tasks paired by ID. The evaluator chooses the
reference. The lift is reported beside both absolute scores
(`referenceScore`, `participantScore`), which it never changes. Swapping A and
B flips the sign of the difference, of every track difference and of the
interval, and swaps wins and losses; both scores stay as they were. Wins,
ties and losses count tasks by their difference and have no influence on the
weights. The lift captures the whole change between two configurations; to
attribute it to one component, change only that component.

Two runs are compared only if all of these match; otherwise there is no lift,
and the refusal names every field that differs:

- the method revision (both must be the current one);
- the suite fingerprint, and therefore the tasks and the repeats;
- the declared model and environment labels;
- the engine build and the host runtime (Node version, platform, OS release,
  architecture, CPU model and count);
- the execution identity: the mode and, in Docker mode, the participant and
  judge image ids, the memory, CPU and PID limits, the platform, the Docker
  daemon version and the uid and gid the containers run as.

## Uncertainty

Tasks that share a repository, a code base or an author are not independent.
Each task may declare a `family`; the tasks of one family are resampled
together.

The interval is a 95% percentile bootstrap: 10,000 draws, seed 20261210, the
same draws whatever the order of trials or tasks. Families are grouped into
strata by the set of tracks they cover, and each draw resamples, with
replacement, as many families as each stratum holds. Every draw therefore
keeps every track, and a family that spans tracks keeps its tasks together.
A family may hold several tasks of one track, and families may differ in
size; each track score in a draw is the mean over the tasks drawn.

For Harness Lift the resample is paired: each draw takes the same families for
A and B, and the interval is that of the difference, not a combination of two
intervals.

No interval is shown, and `withheld` says why, when:

- any task declares no family (its independence is unknown);
- any stratum has fewer than five families (`MIN_FAMILIES_PER_STRATUM`); the
  output lists each stratum with its family count. **Five is a floor below
  which no interval is shown, not the result of a power analysis**; meeting
  it does not make an interval precise;
- every draw gives the same value.

The interval describes the sampling of families, with the observed repeats
fixed. It does not account for repeat-to-repeat variation beyond what the
task values carry, training contamination, provider drift or how the tasks
were chosen.

## Operational metrics

Each result carries `operationalMetrics` beside the score, never inside it:
mean and total elapsed time, timeouts and timeout rate, help and
clarification totals and means, and the number of trials with help. In Docker
mode it also carries resources: invocations, total wall time, sampled
invocations and samples, peak sampled memory, sample-weighted mean CPU, OOM
kills and PID exhaustions. A measure that was not taken is `null`, never
zero: local mode has no resources, and invocations with no samples have no
memory or CPU figure. A pair carries `operationalDelta`, B minus A; a measure
missing on either side is `null`. None of these is a weight, a threshold or a
tie-break.

## Isolation modes

**Local mode** (the default) runs the participant and the judge as host
processes in scratch directories with a filtered environment. It is for
trusted commands and trusted suites only. It enforces no filesystem or
network boundary: a same-user process could read a judge, reach the network
or tamper with records. Use absolute script paths.

**Docker mode** (`--docker-image IMAGE [--judge-image IMAGE] [--memory-mib N]
[--cpus N] [--pids N]`) runs the participant and the judge each in their own
container. As specified:

- no network (`--network none`), so a participant cannot reach a model:
  **Docker mode is for offline participants only**; it has no model access
  yet;
- the workspace is the only writable bind mount; the root filesystem is
  read-only, with a bounded tmpfs for `/tmp` and `HOME`;
- all capabilities dropped, `no-new-privileges`, an explicit `--user uid:gid`,
  memory, CPU and PID limits (default 1024 MiB, one CPU, 128 PIDs);
- no Docker socket, host home, git credentials or host environment inside;
- the participant command is a path inside the image; the participant never
  sees the task directory; the judge gets the task directory and the stage
  snapshot read-only;
- containers are always removed, also on abort and timeout;
- a timeout is `timeout`, an exhausted memory or PID limit is `failed` with the
  cause recorded, and any daemon, image or mount error is `infra`. There is
  never a silent fallback to a host process.

The images are resolved to immutable ids before the run and again after it.
If the execution identity or the host runtime changed in between, the run is
refused and no result file is kept. Docker mode needs a local Unix-socket
daemon. Containers share the host kernel: they are not a boundary against a
kernel exploit, and the limits bound resources, not timing noise from other
work on the host.

## Suite contract

- `suite.json` declares a version, a name, 3–100 repeats and all six tracks.
  Each task declares an ID, a track, ordered issue strings and a total time
  limit in seconds, and optionally `family`, `interaction` and `injections`.
  Recovery tasks name one top-level `rollbackFile`.
- The normalised manifest, base files, executable bits and judges determine
  the suite fingerprint. Give held-out tasks opaque IDs. Keep judges
  self-contained and pin external dependencies in the environment.
- A judge uses `process.cwd()` for the submission and
  `Number(process.argv[2])` for the milestone, throws an assertion on failure
  and may export a promise. Exit 1 fails; other errors or a 30 s judge timeout
  are infrastructure failures.
- Keep raw run files private: they contain task IDs.

## Before any official release

None of this is in place yet. An independent release needs a frozen held-out
suite, repository diversity, predeclared task sampling and weights, calibrated
negative solutions and review of alternative valid fixes; genuinely long
workflows, real integration conflicts, ambiguity and several injected
failures; sample sizes estimated with repository dependence; and the protocol
repeated on independently operated runners with isolated filesystems,
metered inference, controlled network access and audited logs. The format
does not attest model identity, enforce equal token spend or sign
submissions. Task selection, budgets, weights and graders must be fixed
before seeing results.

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
