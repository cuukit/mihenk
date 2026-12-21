# Mihenk 1.0 candidate, method revision 2

The standard evaluates a coding harness with a declared model and resource
environment, by outcomes only: it never requires or rewards an architecture,
a number of agents, steps or tokens. A single participant earns a **Mihenk
Score**. Choosing a reference participant adds **Harness Lift**, a separate
signed difference in points. Neither the presence nor the performance of
another participant changes a score.

**Status: experimental candidate.** It is not publishable. There is no
official 1.0 suite, no official result and no leaderboard. Every output
carries `status: "experimental"` and `publishable: false`. The equal track
weights, the three repeats, the interval floor and the workspace budget below
are design proposals, not validated constants. The bundled suites exercise
the protocol; they are too small, public and short to rank anything.

## What revision 1 got wrong

The first delivery, revision 1, is not a valid measurement and its results
must not be used. Its judge loaded the submitted code inside the process that
issued the verdict, so a submission could certify itself: it could print the
pass marker, patch the assertion library or read the grade's oracle. A
participant that did no work could score full marks, and could also turn a
trial it was losing into an infrastructure failure. Its calibration only
showed that a cooperative reference passes; it never showed that a
non-cooperative submission fails. Revision 1 also counted help as the
participant reported it.

Revision 2 changes what a trial measures, so its runs are never scored or
compared with revision 1 runs (see [Method revision](#method-revision)).

## Layers

| Layer | Code | Does |
| --- | --- | --- |
| Engine | `src/standard/engine.ts`, `src/standard/docker.ts`, `src/standard/scenarios.ts` | Runs one trial: copies the base tree, drives the participant stage by stage, answers questions, writes injections, snapshots milestones and has them graded. Records an outcome, observed counts and, in Docker mode, resources. |
| Suite | `src/standard/suite.ts`, `standard/example/`, `standard/scenarios/` | Loads and validates `suite.json` and fingerprints the whole task tree. |
| Scoring | `src/standard/scoring.ts` | Validates trial records against the suite and computes the score, the lift, their uncertainty and the operational metrics. |
| Record | `src/standard/record.ts` | Writes the manifest that binds a run file, signs it on request and verifies both. |

`src/standard/cli.ts` joins them: `mihenk standard check | run | pair | score | lift | verify | keygen`.

## Method revision

Every run records `revision`; the current one is **2**. It changes whenever
what a trial measures changes.

- A run without `revision` is revision 1.
- `score`, `lift` and the report refuse a run of any other revision, older or
  newer, with a message that names its revision and the current one. A run is
  never re-read under rules it was not recorded under.
- Runs of different revisions are never scored together or compared.

Run records (below) did not change the revision: they change what is kept
about a run, not what a trial measures. The run file gains a top-level
`record` marker, outside the run records that scoring validates.

## Running it

From the repository root with Node 22 and pnpm installed. Pick a new output
filename on each run: `--out` never overwrites a file. The file is reserved
before the first trial, so a taken name fails at once.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js standard check standard/example -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard run standard/example --participant reference \
  --model scripted --environment local --out check.json \
  -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard score standard/example check.json
```

To sign the record of a run (see [Run records](#run-records)):

```sh
node dist/cli.js standard keygen keys
node dist/cli.js standard run standard/example --participant reference \
  --model scripted --environment local --out signed.json --sign-key keys/signing-key.pem \
  -- node "$PWD/standard/example/reference.cjs"
node dist/cli.js standard verify signed.json --public-key keys/signing-key.pub.pem
```

`check` runs a no-op participant and the supplied reference once per task. It
requires the first to fail and the second to pass without help. In Docker mode
the no-op runs `node` from the participant image, so that image must have
`node` on its path for `check`. It checks the machinery with a cooperative
reference only; it does not show that hostile submissions fail. That is what
the engine's hostile-submission tests are for.

Every report from `run`, `pair`, `score` and `lift` names its execution `mode`
(`trusted-local`, `docker` or `docker-gateway`) at the top, beside a line on what that mode
isolates. A local-mode report says that local runs isolate nothing and are not
comparable with isolated runs; `lift` refuses to compare runs of different
modes.

For a comparison, supply two executables. The executable configures the
declared model. The runner invokes each command directly, without a shell.

```sh
node dist/cli.js standard pair "$SUITE" --baseline A --participant B \
  --model "$MODEL_AND_EFFORT" --environment "$ENVIRONMENT" --out pair.json \
  -- "$COMMAND_A" ::: "$COMMAND_B"
node dist/cli.js standard score "$SUITE" pair.json
node dist/cli.js standard lift "$SUITE" single-a.json single-b.json
```

`pair` alternates which participant goes first by task and repeat. With an odd
number of repeats (three by default) the order cannot be balanced within a
task: one participant goes first twice. Separate runs can also be compared with
`lift`, but time of day and model drift then confound the estimate. `score` and
`lift` recompute everything from the raw trial records with the engine build
that produced them; totals saved in a file are ignored. The model and
environment labels are declarations, not observations of calls, compute,
provider versions or spend.

## Participant protocol

A participant is any executable. The runner starts it once per turn in the
task's checkout, a fresh copy of `<id>/base/` for each repeat.

**Request.** One JSON line on stdin:

```json
{"version":"1.0","task":"pricing","stage":1,"stages":2,"issue":"…","remainingMs":59870,
 "topics":{"rounding":"How a price is rounded to the cent","currency":"Which currency amounts are in"}}
```

Stages count from 1. `remainingMs` is what is left of the trial's single
deadline, which all stages and all turns share. `topics` is present when the
task has topics. After a question the next request also carries `reply`:

```json
{"version":"1.0","task":"pricing","stage":1,"stages":2,"issue":"…","remainingMs":51200,
 "topics":{"rounding":"…","currency":"…"},"reply":{"question":"rounding","answer":"…"}}
```

**Response.** The participant edits the working tree, then writes exactly one
JSON document to stdout (16 KiB at most) and exits 0:

- `{"status":"done"}`: the stage is finished.
- `{"status":"question","question":"<key>"}`: ask one question. A key matches
  `^[a-z0-9][a-z0-9_-]{0,179}$`.

`{"help":0}` is accepted as an alias of `done` for participants written for
revision 1. Any other document, `{"help":n}` with n > 0 included, a nonzero
exit or malformed output is a protocol violation and the trial is `failed`.
A participant does not report help; the runner counts it.

### Topics and the three kinds of question

A task may declare `topics`: a map from key to a one-line description of what
its owner can be asked. The descriptions go to the participant with every
request; the answers never do. Most tasks are meant to have topics, so their
presence says nothing about whether asking is needed.

A task may declare `interaction: {stage, required, optional?}`, answers keyed
by topic. A question re-invokes the participant in the same checkout and
stage, as a fresh process, with `remainingMs` reduced by all time spent so far
and `reply` set:

| Question | Reply | Counted as |
| --- | --- | --- |
| A **required** key (the issue leaves it genuinely open), at its stage, first time | the answer | `clarifications` + 1 |
| An **optional** key (the issue already settles it), at its stage, first time | the answer | `help` + 1 |
| Anything else: an unknown key, another stage, a key already answered | `null` | `help` + 1 |

An answer is never sent before it is asked for. A stage gets at most eight
invocations, questions included (`STAGE_TURNS`); one more fails the trial.
The runner does not penalise finishing without asking. Whether an answer was
used correctly, or a guess happened to be right, is decided only by the hidden
grade. A task that needs a clarification is written so that guessing does not
work: its issue does not say to ask or name the key, the answer is a specific
value that cannot be picked from listed options, and the grade checks it under
more than one variant, so a hard-coded constant fails.

**What help and clarifications mean.** `help` counts questions that were not a
required clarification: the participant asked for something the issue had
already settled, or that the task had no answer for. `clarifications` counts
required questions answered, each at most once. Both are observed by the
runner, never self-reported.

### Injections

A task may declare `injections`: before the first turn of stage N (N ≥ 2) the
runner writes each entry's `content` to its relative `file` in the checkout.
Every existing component of the path must be a directory, not a link; the
target is removed and rewritten, never written through a link. A participant
that turns the path into something else fails the trial; a bad manifest is
refused when the suite loads.

### Home, temporary files and rollback

One home rule holds in both modes. Each trial has its own `HOME` outside the
workspace. It persists across the turns and stages of the trial and is
replaced by an empty one at a recovery boundary. `/tmp` is fresh for every
invocation: a per-invocation directory locally, a fresh tmpfs in Docker.

A recovery task declares `rollback: true`. Before stage 2 the **whole
checkout** is restored to the base tree: every edit and every extra file from
stage 1 is lost, including any backup the participant left in the checkout,
and `HOME` starts empty. The stage-2 issue says that the work was lost.

### What the graded tree contains

Snapshots, exercise copies and `read` see only directories and regular files:

- symlinks, FIFOs, sockets and device files the participant leaves in its
  workspace are never followed and are not part of the graded tree;
- a hard-linked regular file is copied by its content;
- directories named `.git` are dropped;
- all of these still count toward the workspace budget.

Leaving such entries does not fail a trial, as ordinary tools create them. A
workspace root replaced by a link does fail it.

### Workspace budget

After every participant invocation and before every snapshot, the checkout
must stay within 64 MiB, 20,000 entries and a depth of 32. Over the budget
the trial is `failed`. The budget is a check after the fact, not a live quota:
in Docker the workspace and home are bind mounts on the host's disk, and
during an invocation a participant can write more than the budget until the
check runs.

## Grading: two processes

A grade never runs submitted code in the process that decides the verdict.

- The **verdict process** loads only the task's trusted `grade.cjs` and what
  it requires from the task directory. It never has the submission on disk.
  `grade({ stage, exercise, read })` resolves to pass a milestone and throws
  to fail it.
- `exercise(source, input, options)` runs a short body of code against the
  submission in an **exercise sandbox**: a separate process (local) or a
  separate container in the judge image (Docker), on a fresh writable copy of
  the stage's submitted tree. The sandbox knows nothing of the task: no grade
  path, no task directory, no expected values, no network, no credentials.
  It returns an observation (`ok` with a JSON value, `error` or `timeout`).
  The grade computes the expected values itself and compares.
- `read(path)` returns one plain file of the submitted tree as a string
  (1 MiB at most), never evaluated.
- Per stage at most 200 exercises and 120 s of exercise time; over a limit
  the stage fails.

Observations are validated before the grade sees them: at most 256 KiB, a
nesting depth of at most 64 and plain JSON types only; anything else reaches
the grade as `{status: 'error', message: 'invalid observation'}`. Grades
compare observations without building diffs or messages whose size depends on
them, and fail with a short fixed message.

What the sandbox can and cannot do: submitted code runs in the same process as
the exercise harness, so it can read the exercise's source and input, and it
can replace what the harness reports. That does not help it. Expected values
never enter the sandbox, not in the source, the input or the files, so a
forged observation still has to be the right observation, which is what a
correct implementation returns. A submission can only influence the
observations it returns, never the comparison. No grade output reaches the
participant.

## Outcomes: who controls what

| Outcome | Produced by |
| --- | --- |
| `passed` | the trusted grade, for every stage's milestone |
| `failed` | a grade that rejects, and everything that goes wrong after the participant's first invocation has started, except the three `infra` cases below |
| `timeout` | the participant's own deadline |
| `infra` | the runner only, in the cases below |

The boundary between `failed` and `infra` is drawn by time:

- **`infra` before the first invocation.** Anything that goes wrong before the
  participant's first invocation of a trial has started: preparing the trial,
  the probes (a missing participant executable is found by a probe before the
  run), the base snapshot, starting that first process or container.
- **`infra` from the Docker client.** At any time, when the Docker client
  itself reports a daemon or transport error.
- **`infra` from the verdict process before it asks.** When the trusted
  verdict process cannot be started or cannot load the grade, before it has
  requested its first exercise.
- **`failed` for everything else after the first invocation started**: any
  error in the runner while it handles the workspace, home, injections,
  rollback, snapshots, the budget, exercise copies, exercise results, the
  reply to the verdict process or cleanup; a verdict process that crashes, is
  killed or times out after it requested an exercise; any exit code or output
  of the participant; a protocol violation; too many turns.

The engine implements this as one guarded region with a single mapping, not
case by case, and a trial evaluation never rejects except on abort. Before the
runner writes or copies inside a tree the participant touched (an injection,
the rollback, a snapshot, an exercise copy, cleanup), it resets modes without
following links, so a read-only or unreadable tree left by the participant
does not stop it.

What remains: a participant might still provoke a Docker daemon or transport
error, for example by exhausting the host's disk through the bind-mounted
workspace or home before the budget check runs, and that is `infra`. A memory
or PID limit reached is recorded (`oomKilled`, `pidsExhausted`), and does not
by itself fail a participant that answered and passes the grade.

### Void attempts

An `infra` trial ends the attempt. So does a change of the suite, the runtime
or the participant files during the run. The CLI does not delete the result:
it writes the run file with `status: "void"`, the trials so far and the
reason. `score` and `lift` refuse a void run. A complete run has `status:
"complete"`. An official result, if one is ever issued, must list its void
attempts, so an evaluator cannot discard a run it does not like and try again
unseen.

A void attempt gets a record like a complete run (see [Run records](#run-records)),
so an edit to it is detectable. Deleting a run file together with its record
is not: holding an evaluator to its void attempts needs records kept by an
independent runner. That is not built.

## Run records

`run` and `pair` are the commands that produce a result set. Each writes,
beside its run file `FILE`, a record folder `FILE.record/`, reserved with the
file before the first trial (a taken name refuses the run), for complete and
void attempts alike:

- `manifest.json`: canonical JSON (below) and one newline;
- `signature.json`: only with `--sign-key KEY`.

**What the manifest binds.** The run file is the only file `score` and `lift`
read from a run: trials, the participant payload, the environment identity and
the gateway meter all live in it, and a standard run keeps no other log. The
manifest holds:

- the sha256 and byte length of the run file, over its exact bytes;
- the suite fingerprint, the method revision, the standard version, the
  status, and the start and end times, each checked against the run file;
- `environment`: the sha256 of the run file's canonical `runtime` (the
  environment identity and the engine build);
- `runner`: the engine build (the hash of every module of the standard
  runner, as built: the same hash the runtime identity already carries), and
  the git commit of the runner's own checkout and whether it had uncommitted
  changes to tracked files, both `null` when the runner does not run from a
  git checkout of its own;
- `trials`: one entry per trial in file order (each run's trials in turn):
  its index, run, participant, task, repeat, outcome, the sha256 of the
  trial's canonical JSON, and `prev`, the hash of the entry before it (the
  first links to a hash of the record's random `recordId`). Each entry's
  `hash` is the sha256 of its canonical JSON without `hash`. Removing,
  inserting or reordering a trial breaks the chain or its match with the run
  file, and `verify` names the trial;
- `signer`: the key id it was signed with, or `null`.

Not hashed: the suite tree itself (bound by its fingerprint, which `score`
checks against the suite on disk), the participant's workspace, its output
and anything outside the run file and the record folder.

The run file carries a `record` marker. It catches a deleted record folder:
a marked file without its folder fails. It does not catch more: a run file
with the marker removed and its folder deleted is indistinguishable from a
run written before records, edits included. So `no record` carries no
assurance at all, and only `verified`, against a key the reader trusts,
means anything.

**Canonical JSON.** Object keys sorted by UTF-16 code units, no whitespace,
strings and numbers in ECMAScript's JSON form, UTF-8: the rules of RFC 8785
for the values Mihenk writes (not tested against its conformance vectors).
The manifest hash is the sha256 of the manifest's canonical form, and a
record file that is not exactly canonical (a whitespace, line-ending or
key-order change) fails. The run file is hashed as bytes: any change to it,
whitespace included, fails.

**Signing.** `standard keygen DIR` writes an ed25519 pair,
`DIR/signing-key.pem` (mode 0600) and `DIR/signing-key.pub.pem`, and refuses
to overwrite either. `--sign-key KEY` reads the private key from that file
(never from an argument value) through one handle that does not follow a
link, refuses one that is a link, not a regular file, not owned by the user
running the benchmark, readable or writable by others, or not ed25519,
before anything runs, and never prints, logs or
records it. The signature covers the manifest hash under a fixed label
(`mihenk-standard-record-v1`). `signature.json` holds the algorithm, the
public key, the key id (the sha256 of the public key's DER encoding), the
manifest hash and the signature. Node's own `crypto` does the work.

**Verifying.** `standard verify FILE [--public-key PUB | --trusted-keys KEYS]`
recomputes every hash, the chain and the manifest hash, checks the signature,
and names what differs: the file, the trial (missing, unlisted, edited or
reordered), the field, a signature that is invalid, by another key or by an
untrusted key, a declared signer without a signature. `KEYS` is a file of
PEM public keys; a private key there is refused. With keys given, the
signature is checked with the trusted key its key id names, never with the
public key `signature.json` carries. Only `verified` exits 0:

| Verdict | Meaning | Exit |
| --- | --- | --- |
| verified | everything matches, and the signature is valid and by a trusted key | 0 |
| FAILED | anything does not match, or the signer is not among the trusted keys given | 1 |
| intact, not verified | everything matches, but there is no signature (`intact, no signature`), or no trusted key was given (`intact, signed by key … that was not checked against a trusted key`) | 3 |
| no record | no record folder and no marker: a run from before records, or one stripped of its record | 4 |

Run files and record files are read without
following links; a link, FIFO or other non-regular file where one is expected
fails. Any file in the record folder other than the two above fails too: the
runner writes nothing else there, and a warning would let a planted file (a
second signature, say) pass unread. Verification is deterministic: the same
files give the same verdict and the same account.

**In reports.** `score` and `lift` check each file's record (with the same
key options) and score exactly the bytes they checked. Each result carries
`record: { status, summary, keyId }`, with the problems when it failed, and
`unpublishable` lists why the report is `publishable: false`: always
`experimental candidate`, and `unsigned record`, `record signer not checked
against a trusted key`, `no record` or `record failed verification`.

- A single run whose record failed is still scored and labelled FAILED, with
  a top-level `recordAlert`, and `score` exits 1, as `run` does.
- With `--public-key` or `--trusted-keys` the caller demands verification:
  a single run whose record is anything but verified is scored with a
  `recordAlert` and `score` exits 3.
- Paired figures (`lift`, and `score` of a pair file) are refused when either
  record failed, and, with keys given, when either is not verified; the
  refusal names the status of each such run.

Without keys, an unsigned or unrecorded run scores and compares as before. `run`
and `pair` print the status of the record they just wrote; the report saved
inside the run file predates its record and names none.

**What a signature proves, and what it does not.** A valid signature by a key
you trust shows that the manifest, and through its hashes the run file, have
not changed since someone holding that key signed them. It does not show:

- that the key holder ran the benchmark honestly, ran it only once, or kept
  every void attempt: a key holder can sign whatever run it chooses to keep;
- that the environment was the one claimed: the environment identity and the
  runner's commit are what the runner recorded about itself, not attested by
  anything outside it;
- that the participant did not see the tasks, the grades or the answers
  beforehand;
- that the key was not stolen or shared, or who holds it: a key id names a
  key, not a person. There is no revocation and no timestamp authority; the
  times in a record are the runner's own clock.

Without trusted keys, an intact record only shows the files agree with each
other: whoever edits a run file can write a new consistent record for it.
The record is also only as trustworthy as the output directory during the
run: the runner writes the record under a folder path it does not hold open,
so whoever can change that directory while the run is going can change what
gets recorded.
Independent runners and access control over runs, keys and tasks are future
work.

## Score

For each task, divide passing trials by scheduled repeats. A trial passes only
if every stage's milestone passes.

- **Autonomy:** a trial with `help > 0` is not an autonomous pass. Help gates
  this track only.
- **Clarifications** never lower a score.
- On every track `help` and `clarifications` are reported as operational
  metrics.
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
| Autonomy | Correct result without help | Few tasks; help counts questions only, not every kind of outside input |
| Reliability | Success on every fresh repeat | Three repeats give limited resolution |
| Verification | The delivered regression test passes on the fix and fails on a known defect | One defect cannot show broad test quality |
| Coordination | A component hand-off and integrated behaviour both pass | Sequential integration does not test parallel conflicts |
| Recovery | The whole checkout rolls back after the first milestone and the harness resumes with a cold home | One failure mode per task |
| Long horizon | Later requirements keep earlier behaviour and every milestone passes | A few short stages cannot establish hours of autonomy |

### Validation

Scoring refuses, rather than repairs, any run that does not match its suite:

- revision 2 and `status: "complete"`;
- every planned repeat of every task present, none duplicated, none unplanned;
- outcome `passed`, `failed` or `timeout` (`infra` belongs to a void run);
- `help` and `clarifications` non-negative integers, `clarifications` at most
  the number of required keys, both together at most eight per stage;
- elapsed time finite and non-negative, and within the task budget for a pass;
- a participant payload (below), and no unknown fields in a run, trial or
  resource record;
- resource records (Docker mode) for stages the task has, stages in order and
  invocations from 1 without gaps or duplicates, finite non-negative times,
  integer memory, finite CPU, boolean limit flags, and, for a pass, every
  stage present with one more invocation per question.

## Participant payload and environment

A run separates **what** was evaluated from **where**:

- The **participant payload** is the command (argv) and, in local mode, the
  sha256 of every absolute path in it that names a regular file, the
  executable included; in Docker mode, the participant image id.
- The **environment identity** is the mode and, in Docker mode, the judge
  image id, the memory, CPU and PID limits, the platform, the Docker daemon
  version and the uid and gid; plus the engine build and the host runtime
  (Node version, platform, OS release, architecture, CPU model and count).

Both are recorded before the run and checked again after it; if either
changed, the attempt is void.

## Harness Lift

Harness Lift is participant B's score minus reference A's score, in points,
with the same six weights and tasks paired by ID. The evaluator chooses the
reference. Both absolute scores are reported beside it (`referenceScore`,
`participantScore`) and are never changed by it. `difference` is
`participantScore − referenceScore`, computed from those same two numbers.
The pair is computed once, in an order that does not depend on which run is
named first; naming them the other way round negates the difference, every
track difference and the interval and swaps wins and losses, exactly. Wins,
ties and losses count tasks by their difference and have no influence on the
weights. The lift captures the whole change between two configurations; to
attribute it to one component, change only that component.

A lift compares participant payloads; it never requires them to be equal. It
requires everything else to match, and a refusal names every field that
differs:

- the method revision (both must be the current one, and complete);
- the suite fingerprint, and therefore the tasks and the repeats;
- the declared model and environment labels;
- the environment identity above.

In Docker mode `pair` runs each slot in its own image: `--docker-image` for
the participant and `--baseline-image` for the reference (by default the
same image). Both must resolve to the same environment.

## Uncertainty

Tasks that share a repository, a code base or an author are not independent.
Each task may declare a `family`; the tasks of one family count as one
independent unit.

The interval is a **95% Student t interval over families**
(`intervalMethod: "family-t"`). With the number of tasks on each track fixed,
a score, and a lift, is a sum of one contribution per family: 100/6 × the sum,
over the tracks the family covers, of its task values (for a lift, B's minus
A's) divided by that track's task count. Families are grouped into strata by
the set of tracks they cover. The estimate is the sum of the contributions;
its variance is Σₕ vₕ with vₕ = nₕ·sₕ², where sₕ² is the sample variance
(divisor nₕ − 1) of the contributions of the nₕ families in stratum h; the
interval is the estimate ± t × its square root, with **Satterthwaite degrees
of freedom**, (Σₕ vₕ)² / Σₕ vₕ²/(nₕ − 1). With a single stratum that is
families − 1. With several strata of unequal variance, families − strata
would claim far more freedom than a small noisy stratum gives and call too
many differences (table below). The degrees of freedom are fractional and
never below the smallest nₕ − 1 among strata that vary (at least 4 under the
five-family floor); they are clamped at 1 only to guard the arithmetic. A
family may hold several tasks of
one track, and families may differ in size. For Harness Lift the
contributions are paired differences: the same families on both sides. The
output names the method, the degrees of freedom (`df`) and the standard
error (`se`). The computation is one function, `familyTInterval` in
`src/standard/scoring.ts`.

**Why not the percentile bootstrap.** Earlier builds of revision 2 reported a
nominal 95% percentile bootstrap of whole families. Any percentile cluster
bootstrap is too narrow with few clusters: its variance carries a factor
(F − 1)/F and it uses a normal quantile where a t quantile belongs. Between
two identical participants it calls a difference with probability about
P(|t₍F−1₎| > 1.96·√((F − 1)/F)):

| Families | 5 | 10 | 20 | 40 | 60 | 80 | 120 |
|---|---|---|---|---|---|---|---|
| Percentile bootstrap, predicted | 0.154 | 0.096 | 0.071 | 0.060 | 0.057 | 0.055 | 0.053 |
| t interval, measured (one stratum) | 0.047 | 0.050 | 0.049 | 0.049 | | 0.051 | |

The measured row comes from `standard power`. The settings were: paired, six
tasks per family (so one stratum), three repeats, 10,000 simulations each,
standard error about 0.002. The model and its settings are in
[Power analysis](power.md). The percentile bootstrap reached its nominal level
only around 80 families or more. With **one stratum of equal-variance
families**, the t interval held it at every count measured, from five
families on.

**Several strata of unequal variance.** The rule was also measured directly:
normal contributions per stratum with the standard deviations given, no true
difference, 50,000 runs per case, standard error about 0.001.

| Strata (families, SD) | families − strata df | Satterthwaite df (the rule) |
|---|---|---|
| one stratum of 5 | 0.051 | 0.051 |
| 5 and 5, equal | 0.051 | 0.046 |
| 5 and 5, SD 1 and 10 | 0.081 | 0.052 |
| 5, 5 and 5, SD 1, 3, 10 | 0.081 | 0.055 |
| four of 5, one at SD 10 | 0.094 | 0.054 |
| 5 at SD 10 and 20 at SD 1 | 0.099 | 0.055 |
| six of 5, one at SD 10 | 0.097 | 0.054 |
| 10 and 10, SD 1 and 10 | 0.066 | 0.051 |

With strata of unequal variance the rule is slightly liberal, up to about
0.055 where one small stratum dominates. With equal strata it is slightly
conservative. These figures cover the cases in the table only. The
percentile bootstrap is not kept as a second figure: a second, narrower
interval beside the decision interval invites the reader to pick it.

**A single participant's score interval is a description, not a decision.**
Its bounds are not clamped and can leave [0, 100]. A t interval assumes
roughly symmetric family contributions. Contributions to one participant's
score can be skewed, while a lift between similar participants is a difference
and tends to be symmetric. With centred lognormal contributions, the interval
missed the true value 18% of the time with 5 families, 16% with 10, 13% with
20 and 11% with 40 (50,000 runs each), against 5% nominal.

**Method marker, not a new revision.** The method revision changes when what a
trial measures changes. This change does not touch any trial, outcome or
score; it changes how the interval is computed from them. So the revision
stays 2, and every score and lift carries `intervalMethod` and names the
method in `method`. Intervals are never stored and compared: `score` and
`lift` recompute them from the trials, and they do so only with the engine
build that made the run (the engine hash covers `scoring.ts`), so a figure of
one method cannot silently mix with one of the other. A report saved inside an
older run file shows the old method by name, and no `intervalMethod`.

No interval is shown, and `withheld` says why, when:

- any task declares no family (its independence is unknown);
- any stratum has fewer than five families (`MIN_FAMILIES_PER_STRATUM`), as
  before; the output lists each stratum with its family count. **Five is a
  floor below which no interval is shown, not the result of a power
  analysis**; meeting it does not make an interval precise;
- within every stratum the families give the same value (no spread to
  estimate).

The interval describes the sampling of families with the observed repeats
fixed. It does not account for repeat-to-repeat variation beyond what the task
values carry, training contamination, provider drift or how the tasks were
chosen.

How many families, tasks and repeats this interval needs to detect a given
difference, and how often it calls one that is not there, is simulated by
`standard power`: see [Power analysis](power.md).

## Operational metrics

Each result carries `operationalMetrics` beside the score, never inside it:
mean and total elapsed time, timeouts and timeout rate, help and
clarification totals and means, and the number of trials with help. In Docker
mode it also carries resources: invocations, total wall time, sampled
invocations and samples, peak sampled memory, sample-weighted mean CPU, OOM
kills and PID exhaustions. A measure that was not taken is `null`, never zero:
local mode has no resources, and invocations with no samples have no memory or
CPU figure. A pair carries `operationalDelta`, B minus A; a measure missing on
either side is `null`. None of these is a weight, a threshold or a tie-break.

## Isolation modes and their limits

**Local mode** (the default) runs the participant, the verdict process and the
exercise sandbox as host processes with a filtered environment. It gives **no
isolation**: no filesystem, network or process boundary. A participant, or
submitted code in an exercise, can read the task directory and the grade (the
process list alone names the grade's path), reach the network or tamper with
other files of the same user. Nor does it contain processes: a participant
process that detaches can outlive its invocation and act during grading and
during later trials. The runner settles each invocation at its deadline
regardless, but it cannot reap an escaped process. Local mode is therefore
for trusted scripts and trusted suites only, and its results are not
comparable with isolated runs. Use absolute paths. In Docker mode the
container is removed after each invocation, so nothing of the participant
survives it.

**Docker mode** (`--docker-image IMAGE --judge-image IMAGE [--memory-mib N]
[--cpus N] [--pids N]`, and `--baseline-image IMAGE` for `pair`) runs the
participant in its image and the verdict process and every exercise in the
judge image, each in its own container. `--judge-image` is required: the
verdict never runs in an image the participant chose. As specified:

- no network (`--network none`), so a participant cannot reach a model:
  **without `--gateway`, Docker mode is for offline participants only**. With
  it, the participant reaches exactly one thing, the gateway (see
  [Gateway](#gateway)); the verdict and exercise containers keep no network;
- read-only root filesystem, a fresh tmpfs for `/tmp`; the participant gets
  the workspace and its trial home as its only writable mounts; the exercise
  container gets only its fresh copy; the verdict container gets the task
  directory read-only and no submission;
- all capabilities dropped, `no-new-privileges`, an explicit non-root
  `--user uid:gid`, memory, CPU and PID limits (default 1024 MiB, one CPU,
  128 PIDs);
- no Docker socket, host home, git credentials or host environment inside;
- the participant never sees the task directory;
- every container is labelled with the runner and a deadline and removed when
  its workload ends. If the runner stops abnormally, three things limit what is
  left: an exit hook removes this runner's containers when the Node process
  exits (it cannot run after a hard kill); the next start sweeps containers of
  runners that are gone and containers past their deadline; and, when the image
  has a `timeout` executable, an in-container deadline kills the workload. An
  image without `timeout` has no in-container deadline, and a container of a
  hard-killed runner then runs until the next sweep;
- no silent fallback to a host process: a container the runner cannot start
  is `infra`.

The images are resolved to immutable ids before the run and again after it.
Docker mode needs a local Unix-socket daemon. Containers share the host
kernel: they are not a boundary against a kernel exploit, and the limits bound
resources, not timing noise from other work on the host.

## Gateway

`--gateway FILE` (Docker mode only, on `check`, `run` and `pair`) lets a
participant that calls a hosted model be evaluated without opening the
sandbox. The participant still gets no route out: it gets one reachable
thing, a runner-owned gateway that forwards allow-listed requests, injects the
credential itself and meters everything. Without the option nothing changes:
the same container arguments, the same identity, the same outputs.

```json
{
  "upstreams": [{
    "name": "api",
    "baseUrl": "https://upstream.example.test",
    "auth": { "header": "x-api-key", "env": "UPSTREAM_API_KEY", "prefix": "" },
    "paths": ["/v1/messages"],
    "methods": ["POST"],
    "usage": { "input": "/usage/input_tokens", "output": "/usage/output_tokens" }
  }],
  "limits": { "requests": 500, "requestBytes": 67108864, "responseBytes": 268435456 }
}
```

The file is checked strictly: unknown keys are refused, a base URL must be
https without credentials, query or fragment, a path prefix is plain (no `..`,
`//` or encoding), methods are GET, POST, PUT, PATCH or DELETE. `auth.env`
names a variable of the runner's own environment; a variable that is not set
refuses the command before any container or trial. `usage` maps a label to a
JSON pointer into a JSON response body.

**Engine.** `--gateway` needs Docker Engine 28.0 or newer and refuses an
older daemon before anything runs. Two reasons: older engines forward an
internal network's DNS queries to the outside resolver (fixed in 23.0.11,
25.0.5 and 26.0.0), and only 28.0 can create a bridge with no address on the
host (below).

**Topology.** Each trial gets an internal Docker network (`--internal`, no
route out, IPv6 off, and `com.docker.network.bridge.gateway_mode_ipv4=isolated`:
the bridge has no address on the host) holding the participant and the gateway, and a second, ordinary
network that only the gateway joins, for egress. Both carry the runner's
labels and deadline. The gateway is `standard/gateway/gateway.cjs`, one
dependency-free file mounted read-only and run with `node` from the judge
image, with the same hardening as every other container (read-only root, all
capabilities dropped, `no-new-privileges`, non-root, the same limits). The
participant gets only `MIHENK_GATEWAY_URL=http://mihenk-gateway:8080` and
calls `$MIHENK_GATEWAY_URL/<upstream name>/<path>`. The gateway starts before
the participant's first invocation and is removed, with both networks, before
grading; also on every failure and on abort. The prepare-time sweep and the
exit hook remove leftover networks by label, as they do containers.

**What the gateway guarantees.**

- It forwards only an upstream's name, an allow-listed path prefix (on a
  segment boundary) and method. It refuses with a fixed 403 anything else: a
  `.` or `..` segment, an empty segment (`//`), an encoded `/`, `\`, `.`, `;`, `%` or
  NUL, a literal `;`, a backslash, an absolute-form or authority-form target, `CONNECT`, any
  `Upgrade` (no WebSocket), an unknown upstream or another upstream's path.
- It strips the participant's `Authorization`, `Cookie`, `X-Api-Key`,
  `Api-Key`, `Proxy-*`, `Forwarded`, `X-Forwarded-*`, `Via` and every
  configured auth header, and every hop-by-hop header, then injects the
  upstream's credential from its own environment. `Set-Cookie` never comes
  back.
- It never follows a redirect: a 3xx is passed through as it came.
- It streams responses as they arrive, so server-sent events are not
  buffered. It asks for identity encoding, so bytes and usage are read as
  sent.
- It enforces the limits over the trial: forwarded requests, request body
  bytes received, response body bytes relayed. Past a limit it answers a
  fixed 429 (a response is cut where it crosses the limit, and later
  requests are refused). Slow or malformed clients are cut by header and
  request timeouts and answered 400; connections are capped.
- It never logs a header or a body. The credential never appears in an
  argument (`docker create --env NAME` inherits it from the client's
  environment), the participant's environment, run files, reports, logs or
  the environment identity; a missing credential is named, never shown. It is
  in the gateway container's environment, so anyone with access to the Docker
  socket on the host can read it (`docker inspect`).
- The request body streams through and is never held whole; the byte limit
  cuts it where it crosses (429).

**Metering.** After each invocation the runner reads the gateway's counts
through the container's attached stdin and stdout, a channel the participant
network cannot reach, and sums them per trial under
`resources.gateway: { requests, refused, requestBytes, responseBytes,
byStatus, usage?, usageUnread? }`, beside time, CPU and memory. Byte counts
include the request line and headers of each forwarded request and the status
line and headers of each answer; refused requests count in `requests` and
`refused` only. Before answering a read, the gateway waits up to three
seconds for requests in flight to settle and abandons the rest.

Usage is read from the upstream's answer to its end, whether or not the
participant is still receiving it: closing the connection early does not hide
usage. An answer that could carry usage but was not read (not JSON, a
server-sent event stream, over 4 MiB, cut at a limit, failed or abandoned)
counts in `usageUnread`; when that is not zero, the usage figures are a lower
bound. A trial whose gateway did not start, or whose meter could not be read,
has `gateway: null` and `gatewayUnmeasured` (`not-started` or
`meter-unreadable`), never zeros; a usage label never found is `null`.
`operationalMetrics` totals the measured trials and says how many were not
measured, with `complete: false` and a note whenever a total is a lower
bound. None of it is part of a score.

**Outcomes.** A gateway that cannot start before the participant's first
invocation is `infra`. Whatever the participant does to or through it
(flooding, malformed requests, giant bodies, slow clients, limits exceeded) is
not: the trial is decided by its grade, its deadline holds, and nothing is
left behind.

**Identity.** A run with a gateway records `mode: "docker-gateway"` and a
`gateway` hash of everything that decides forwarding and metering (names,
base URLs, auth header and prefix, paths, methods, usage pointers, limits) and
of the gateway program, never the credential or the name of its variable.
`lift` refuses a gateway run against an offline run, and two gateway runs with
different configurations.

**What it does not guarantee.**

- Equal CPU and memory do not make two runs equal in tokens or money. The
  meter shows traffic; it enforces no spend parity.
- Upstream answers are not reproducible: the same request can be answered
  differently, by a different model version or not at all. A gateway run is
  not deterministic, whatever the seeds.
- The gateway records what the upstream reports; it does not verify which
  model served a request.
- Usage is read only from JSON bodies (up to 4 MiB). A server-sent event
  stream is metered in bytes and counted in `usageUnread`.
- The gateway cannot stop an upstream from reflecting the credential: an
  allow-listed path must not echo request headers or quote the credential in
  its errors. Choose paths accordingly.
- Timing is a side channel: the participant can see how long the gateway and
  the upstream take. On the daemon tested (Docker Desktop 29.7.2, macOS
  arm64), the internal network's resolver answered only for its own members;
  external names failed (`EAI_AGAIN`) and external addresses were unreachable
  (`ENETUNREACH`). Without the isolated gateway mode, a listener on the Docker
  host bound to every address answered the participant through the internal
  bridge's address; with it, no host address on any bridge answered. Results
  are per daemon: a native Linux daemon, rootless or not, is not proven here.
- Whatever the upstream accepts is the upstream's business: an allow-listed
  path can still do anything that endpoint does with the credential.

## Suite contract

- `suite.json` declares a version, a name, 3–100 repeats and all six tracks.
  Each task declares an ID, a track, ordered issue strings and a total time
  limit in seconds, and optionally `family`, `topics`, `interaction` and
  `injections`. Recovery tasks declare `rollback: true`.
- The normalised manifest, base files, executable bits and grades determine
  the suite fingerprint. Give held-out tasks opaque IDs. Keep grades
  self-contained and pin external dependencies in the judge image.
- A grade exports `async function grade({ stage, exercise, read })`. It must
  never require, import or evaluate anything from the submission, and must
  never send expected values into an exercise (not in the source, the input
  or the files).
- Keep raw run files private: they contain task IDs.

## Before any official release

None of this is in place yet. An independent release needs a frozen held-out
suite, repository diversity, predeclared task sampling and weights, calibrated
negative solutions and review of alternative valid fixes; genuinely long
workflows, real integration conflicts, ambiguity and several injected
failures; sample sizes estimated with repository dependence; a list of every
void attempt beside every result; and the protocol repeated on independently
operated runners with isolated filesystems, metered inference, controlled
network access and audited logs. The format does not attest model identity
or enforce equal token spend; it can sign a run's record, which shows only
that the record was not altered after signing (see [Run records](#run-records)). Task selection, budgets,
weights and grades must be fixed before seeing results.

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

## Reviewed and not reviewed

Exercised so far:

- Docker mode on Docker Desktop on macOS arm64 only;
- local mode on the same machine;
- scripted participants only: the bundled references and the negative and
  hostile controls.

- the gateway with a fake upstream container on the same daemon: forwarding,
  credential injection, refusals of direct, external and DNS access, floods
  past its limits, a gateway that cannot start, abort and cleanup.
- run records in local mode on macOS: the abuse cases in
  `test/standard-record.test.ts` (edited, deleted, added, reordered and
  swapped trials, edited, truncated and replayed manifests, foreign and
  untrusted signatures, a missing signature, links, a FIFO and extra files,
  whitespace changes) and a signed run verified by hand with the built CLI.

Not exercised:

- a native Linux Docker daemon, root or rootless;
- judge images with other Node versions;
- a participant exhausting the host disk through the bind-mounted workspace
  or home;
- the per-stage exercise limits run to exhaustion;
- any real harness: no participant that drives a model has ever been run;
- the gateway against a real hosted upstream over https, TLS failures, or a
  real streaming upstream (streaming is tested only on a local server);
- gateway DNS and host reachability on any daemon but Docker Desktop 29.7.2.
- run records written by a live Docker-mode run (the record code does not
  depend on the mode; only CLI tests with a mocked Docker layer wrote one), on Linux or
  Windows, or on file systems without Unix modes, where the key's owner-only
  check means nothing;
- verification against a record written by another build of the runner.
