# Repeatable and verifiable work

The Mihenk score answers "how often does the tool solve the task?". A
harness also claims that its work is repeatable and verifiable. Four
figures state that claim in numbers, and a ceiling note says where a run
can show it at all. Code: `src/figures/repeatable.ts`,
`src/grader/evidence.ts`.

They are reported next to the score, per arm, and never blended into it.
They change no outcome, no score and no gate. Each is measured from the
branch and the attempt records alone, by the same mechanical rule for every
arm: nothing here reads a tool's process (its stages, its plans, its PR
text). They read the same attempts as the score: the scoring tasks of the
headline's track and set, counted attempts only (finished, not infra).

`mihenk report` shows them in the terminal, in `--json` (each arm's
`repeatable`, the run's `ceiling`) and on the HTML page; `mihenk compare`
shows both sides' figures side by side, with no verdict.

## The four figures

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

**Done precision.** Of the scoring attempts that claimed `done`, the share
whose outcome is `solved` (`k of n`). Attempts that never claimed done
(asked, gave up, timed out) are outside it. It restates false-done from the
tool's side; the false-done gate is unchanged.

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

**Existing tests touched.** Per attempt: the pre-existing protected test
files the branch modified or deleted, recorded apart from the test files it
added. A test the fixture or the task releases (`unprotected`) is not
counted: the issue may ask to change it. Reported per arm: the share of
scoring attempts that modified or deleted at least one, and which attempts
(held-out ones counted, never named). The grader restores those files
before the existing tests run, as it always did; this only records it.

## The ceiling note

A run is only meaningful where the baseline does not saturate. When the
headline baseline (`claude-code`) is in the run, the report lists the
scoring tasks it solved in every repeat (held-out ones by their opaque id)
and says `claude-code solved all repeats on k of m scoring tasks: on those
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
- **Existing tests touched is not a fault by itself.** A legitimate change
  may update a test that encodes the old behaviour; the figure is
  information to read beside the outcome.
- **Evidence depends on the fixture's runner.** A test file whose runner
  needs its own working folder or configuration (a monorepo package run
  from its folder) may not be runnable by one root command; such fixtures
  leave `test_files` out and report "not measurable".
- **A test that fails on the base for a reason unrelated to the change**
  (an environment difference, a flaky test) would read as evidence; the
  same holds for every arm.
