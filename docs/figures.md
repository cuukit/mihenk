# Repeatable and verifiable work

The task score answers "how often does the tool solve the task?". A
harness also claims that its work is repeatable and verifiable. Two
figures state that claim in numbers, and a ceiling note says where a run
can show it at all. Code: `src/figures/repeatable.ts`,
`src/grader/evidence.ts`. Person effort and time, which are no part of that
claim, are defined here as well.

They are reported next to the score, per arm, and never blended into it.
They change no outcome, no score and no gate. Each is measured from the
branch and the attempt records alone, by the same mechanical rule for every
arm: nothing here reads a tool's process (its stages, its plans, its PR
text). They read the same attempts as the score: the scoring tasks of the
headline's track and set, counted attempts only (finished, not infra).

`mihenk report` shows them in the terminal, in `--json` (each arm's
`repeatable`, the run's `ceiling`) and on the HTML page; `mihenk compare`
shows both sides' figures side by side, with no verdict.

## The two figures

**Reliably solved.** The share of scoring tasks the arm solved in every
repeat, shown as `n of m tasks (x%)` with the repeat count. The task
population is the score's: a task's infra attempts are out of it, as they
are out of p, and when the score is withheld (an unfinished run, an
incomplete arm) so is this figure, for the same reason. With fewer than 2
repeats per task it reads "not measured (one repeat)". The interval
resamples tasks with replacement (10,000 resamples, 95% percentile, the
run's seed); when every task had the same result the bootstrap has zero
width, and the interval is the exact one-sided Clopper–Pearson bound, as for
the score.

**Evidence.** Per attempt, decided by the grader: does the branch carry at
least one test of its own that fails on the base's source and passes on
the branch? Mechanically:

1. The test files are the paths the branch added or modified that match
   the fixture's `protected` globs (the task's, where it replaces them),
   less the manifests, lockfiles and runner configurations every fixture
   protects (`ALWAYS_PROTECTED`), which are never tests.
2. They are run with the fixture's `test_files` command (below) twice, each
   in a fresh clone with the base's dependencies and the fixture's build:
   (a) on the branch, its protected files restored as for the grade but
   those test files kept as the branch has them; (b) on the base commit
   with only those test files laid over.
3. Evidence is (a) passing and (b) failing.

Per attempt it is `yes`, `no` (a branch with no test changes, a test that
fails on the branch, a test that passes on the base too), `not measured`
(a timeout, an install or build that failed in the step, a grade that
stopped before it, a record written before the figure existed) or `not
measurable` (the fixture names no test files, or has no `test_files`
command). The step runs only when the branch touched a test file, after the
existing tests and before any hidden file is decrypted; its limit per
command is the task's test limit. Nothing in it changes the outcome.

Reported per arm: among the solved attempts, the share with evidence; and
among all scoring attempts, where an attempt the grader never graded (no
`done` claim, a leak) delivered no branch to check and has none. Attempts
not measured or not measurable are counted apart and left out of both
shares.

## Person effort

What an arm asked of a person, by one definition for every arm (docs/fairness.md
says why it stands beside the score). Code: `src/runner/person-time.ts`; every
adapter writes down what a person had to do as it happens (`acts`), and one
computation reads them.

- **Messages** and **looks at the app**, the means per scoring attempt.
- **How long a person was needed**: from the hand-over to the last thing they
  had to do. That is a message sent, a look at the app (its end), the next
  issue given, or a question answered. A question nobody answered counts up to
  the moment it was put, since a person was needed at least until then. Every
  card Lonca leaves open is one, whatever it is about (a loop, retries, a
  limit, an environment, an E2E check nobody could verify), also under a pause,
  and whatever ended the attempt, the budget included. So is a variable it waits
  for, and a lead's pause before any work, with its reason for the person. It is
  wall time, a person's looking included, so it can be longer than the tool's
  own time.
- **Hand-overs**, in a merge batch: how many times issues were given, with the
  issues and the time of each. All of them in one go is one hand-over, however many
  calls it takes; an issue given after the tool had stopped is another.

A side nobody had to come back to reads **zero**. It says for how long someone
could not leave the work alone. **It is not minutes of attention**: between two
messages they may have done something else, and nobody measured that. It is not
the tool's speed either, though a slow tool that needs a person keeps them
longer. The looks of vibe coding's person are a model's and take as long as a
model takes.

Stored as `neededMs` on an attempt and in `personActions` (`neededMs`,
`handOvers`) of a merge batch. Records made before it was measured (24 December
2026) read 0 where nothing was asked of anyone, and "not recorded" otherwise,
also where Lonca stopped on a card or paused or, in a merge batch, where a Lonca
task did not end done, since those records do not say whether it left one: an
arm with one such attempt shows no mean, since the attempts left would all be
zeros.

## Time

The time a report shows is **the tool's own**: from the call to the arm until it
returned, without preparation and grading and without what Mihenk itself held
it up for, which stops the tool's clock (`toolMs`). Attempts made before it was
recorded have their wall time only, preparation and grading in it; the label
then says "wall time", or that the two are mixed. In a merge batch it runs from
t0, the call to the arm, to the last task settled. It is this machine's and is
never compared across machines.

What stops the clock:

- **A person's looks** in vibe coding (docs/vibe-coding.md).
- **Mihenk's wait on a Lonca card.** A stop must hold for 60 seconds before it
  is taken as one, since Lonca's leads may still take it up
  (docs/adapters/lonca.md), while a Claude Code session that has stopped gets
  its standing reply at once. Where the stop was a card, answered or left open,
  or a lead's pause for the person, the wait is out of Lonca's time, and a
  single attempt gets it back on its limit too. Where Lonca moved on by itself the time was Lonca's. In a merge
  batch the wait is one task's while the others go on, so it is taken from that
  task's own time to settle or to merge, and the batch's limit stays as it is.
  A batch that a budget ended reads its whole time.

What does not, and differs between the arms:

- **Starting the tool.** Lonca's app starts on Lonca's clock, in a single
  attempt and in a merge batch alike, as every start of `claude` is on Claude
  Code's. Before merge rules 4 a batch's t0 was the first hand-off, after the
  start; the record holds it (`details.launchMs`).
- **Installing dependencies.** Every arm's clone is installed before its clock
  starts. Lonca works in a worktree of its own per task and installs each on
  its clock. That is how Lonca works, and it counts against it.

## The ceiling note

A run is only meaningful where the baseline does not saturate. When the
headline baseline (`claude-code/vibe`, or `claude-code` in a run without it)
is in the run, the report lists the scoring tasks it solved in every repeat
(held-out ones by their opaque id) and says `<its name> solved all repeats on k of m scoring tasks: on those
a harness can only match or lose; r leave room`. It is reporting only: no
task is dropped.

## `test_files` in fixture.yaml

```yaml
test_files: { command: [npx, jest, --ci, "{files}"], match: ["**/*.test.ts", "**/*.test.tsx"] }
```

- `command`: an argv with exactly one element `{files}`, replaced by the
  test files (paths from the repository's root, one argument each). It runs
  from the repository's root with the grader's environment.
- `match`: optional globs that narrow which of the branch's test files are
  named to the command (a changed helper or data file under the protected
  globs is laid over but not named). A branch whose test files match none
  has no evidence.

The key changes no outcome and nothing an arm receives, so it is kept out
of the fixture's hash: adding it changes no task hash, no fingerprint and
no held-out task's opaque id. For that it must be written on one top-level
line; the loader refuses it otherwise. A fixture without it reports
evidence as "not measurable" for its tasks.

## Known limits

- **Evidence measures presence, not relevance.** A branch that adds a
  trivial test of a file it also added (fails on the base because the file
  is missing, passes on the branch) has evidence. The figure says the work
  carries a check that the base fails; it does not say the check is about
  the issue.
- **Evidence depends on the fixture's runner.** A test file whose runner
  needs its own working folder or configuration (a monorepo package run
  from its folder) may not be runnable by one root command; such fixtures
  leave `test_files` out and report "not measurable".
- **A test that fails on the base for a reason unrelated to the change**
  (an environment difference, a flaky test) would read as evidence; the
  same holds for every arm.
