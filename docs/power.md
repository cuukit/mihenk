# Power analysis for the 1.0 candidate (experimental)

`mihenk standard power` estimates how many task **families**, tasks per family
and repeats a comparison needs before the standard's own interval can tell two
participants apart, and how often that interval calls a difference that is not
there. It answers a planning question with a model. It never measures a
harness, and nothing it prints is a result: the output carries
`status: "experimental"` and `publishable: false`, like every other output of
the candidate.

The earlier planning figure for the suite size was an assumption, not a
minimum. This tool replaces it with a figure that follows from four inputs: the
effect to detect, how much tasks vary, how strongly tasks of one family move
together, and what a trial costs.

## The model

Three levels: families, tasks within a family, repeats within a task. For task
*j* of family *f*, the reference's chance to pass a trial is

    logit p_A = μ₀ + u_f + v_fj

and the participant's is

    logit p_B = logit p_A + δ + w_f + w_fj

with `u_f ~ N(0, σ²_family)`, `v_fj ~ N(0, σ²_task)` and the effect deviations
`w_f ~ N(0, s·τ²)`, `w_fj ~ N(0, (1−s)·τ²)`. Each repeat passes or fails
independently with that chance. In the unpaired design the participant's tasks
are drawn on their own (their own `u` and `v`).

Each simulated run is scored exactly as `src/standard/scoring.ts` scores a run:
a task's value is its pass rate over the repeats, except on the reliability
track, where it is 1 only if every repeat passed; a track is the mean over its
tasks; the score is 100 × the mean of the six tracks, weighted equally. A pass
in the model is a pass as the score counts it (for autonomy: a pass without
help).

### Parameters and conversions

| Flag | Meaning |
|---|---|
| `--baseline P` | the reference's **mean** chance to pass a trial, over tasks (a marginal rate, not the median task's). μ₀ is solved from it. |
| `--family-var`, `--task-var` | σ²_family, σ²_task on the logit scale. |
| `--family-icc`, `--task-icc` | the same as latent-scale ICCs: `ICC = σ² / (σ²_family + σ²_task + π²/3)`; π²/3 is the variance of the logistic residual. Two ICCs give `σ²_x = ICC_x · (π²/3) / (1 − ICC_family − ICC_task)`. |
| `--effect POINTS` | the change in the participant's mean chance to pass a trial, in points (8 means 40% → 48%). δ is solved so that the participant's **marginal** rate moves by exactly this much, given its variance (σ²_family + σ²_task + τ²). |
| `--effect-logit D` | δ directly. |
| `--heterogeneity-var V` | τ², how much the effect varies across tasks (default 0: a constant effect). |
| `--heterogeneity-family-share S` | s, the part of τ² that a family's tasks share (default: the family share of the difficulty variance). |
| `--unpaired` | the two sides run different tasks. The default, paired, is what `pair` and `lift` do. |

The table also shows `E[diff]`, the expected Mihenk Score difference for that
design. It is close to the effect in points but not equal: the reliability
track scores all-pass, so the score difference changes with the repeats.

### The simulated suite

Task *i* of a design (family-major order) is on track *i* mod 6. A family of six
or more tasks covers every track; a smaller family covers some tracks only.
This matters, because the standard stratifies families by the set of tracks they
cover and shows **no interval when any stratum has fewer than five families**.
With one task per family there are six strata, so 30 families is the least that
gives an interval at all; with three tasks per family there are two. A
simulation with no interval counts as no call, and the share is reported as
`withheld`.

## The decision rule

For the paired design the rule is the one `standard lift` reports today, not a
new one: the nominal 95% percentile interval of B − A from a bootstrap of whole
families, stratified by track set, with the same stratum floor, the same
withholding rules and the standard's own seed (20261210) for every simulated
pair, as a real run would get. A difference is **called** when the interval
excludes zero. A test pins it: on the same data it reproduces `lift`'s interval
draw for draw.

Two settings differ by default, both echoed in the output: 1,000 draws instead
of the standard's 10,000 (`--resamples` goes up to 10,000), and `--alpha`,
which sets the interval's level (0.05 matches the standard).

The **unpaired** rule (each side's families resampled on its own) is a proposal:
the standard never compares runs over different tasks. It lives in one function
(`decide` in `src/standard/power/simulate.ts`) so it can be replaced.

**Power** is the share of simulations whose interval lies wholly on the side of
the true effect. `wrongSign` is the share that calls the opposite side.
**The false-positive rate** is the share of simulations between two identical
participants (no effect, no heterogeneity) whose interval excludes zero. It is
reported next to every power figure. A rule that calls differences too often is
not powerful but wrong, so `--solve` passes over any design whose false-positive
rate exceeds alpha by more than two Monte Carlo standard errors (marked `!` in
the table).

### What the rule does at small designs

The standard already says that a percentile bootstrap over few families
under-covers. Simulation puts numbers on it. These were measured with the tool
under one model (baseline 0.5, family variance 0.5, task variance 1, three
repeats, no effect, 2,000 simulations, 1,000 draws, seed 3). They describe the
rule, not any harness:

| Design (families × tasks) | Paired false-positive rate | Unpaired |
|---|---|---|
| 5 × 6 | 0.154 | 0.108 |
| 10 × 6 | 0.100 | 0.074 |
| 20 × 6 | 0.072 | 0.066 |
| 40 × 6 | 0.049 | 0.056 |
| 80 × 6 | 0.059 | 0.055 |
| 30 × 1 (six strata of five) | 0.106 | 0.082 |

(Standard error about 0.005 each.) At the five-family floor the nominal 95%
interval calls a non-existent difference about three times as often as it
claims. Below about 40 families the rule over-detects, and so its power there
is overstated. The floor of five is a floor for showing an interval, not one for
trusting it. A test records this finding; it is not a tolerance.

## Reading the output

Each row of the grid: families, tasks per family, repeats, tasks, trials (both
participants, every task and repeat), `E[diff]`, power ± its Monte Carlo
standard error, the false-positive rate, the withheld share, and, with
`--cost-per-trial` and `--minutes-per-trial`, the total cost and the hours if
the trials run one after another.

`--solve` evaluates designs from the fewest trials up and reports the first that
reaches `--power` (default 0.8) without over-detecting. With 400 simulations a
power near 0.8 is known to about ±0.04, so a design just above the target may
be just below it. Raise `--simulations` for a decision.

With `--solve`, a **sensitivity view** solves again while varying the two least
known inputs, the others held fixed:

- the family share of both between-task variances (difficulty and effect),
  with their totals fixed (`--sensitivity-family-share`, default 0, 0.25, 0.5,
  0.75, 1);
- the effect heterogeneity τ² (`--sensitivity-heterogeneity`, default 0, 0.1,
  0.25, 0.5), with δ solved again so the mean effect in points stays the same.

`--json` prints everything machine-readable, with every assumption echoed:
seed, simulations, draws, alpha, the rule and whether the standard has it, the
model's parameters in both forms, and, with `--from`, the estimates.

## Why families matter more than tasks

Tasks of one family share a code base, so their outcomes move together. With
`T` tasks per family and a within-family correlation ρ, a family of `T` tasks
carries the information of about `T / (1 + (T − 1)ρ)` independent tasks, which
can never exceed 1/ρ. Past that, more tasks in the same families buy almost
nothing. More families keep adding information.

Which correlation counts depends on the design:

- **Paired** (both participants on the same tasks): a family that is hard for
  both cancels in the difference. What hurts is a **gain that clusters by
  family**: the participant helps much on one repository and not on another.
  That is `τ²` with a family share `s`. With a constant effect, the family share
  of difficulty barely changes power.
- **Unpaired**: nothing cancels, and the family share of difficulty itself
  lowers power.

Tests pin both directions: at equal trials, raising the family share lowers
power, and when it is high, twice the families with half the tasks each gives
more power than the reverse.

## Estimating from runs: `--from`

    standard power --from RESULT... --suite DIR (--family-share S | --family-var V) --effect POINTS

`RESULT` is a result file written by `standard run` or `pair`, or a folder
holding such files. Each run is validated as the scoring engine validates it,
against the suite given with `--suite`, and must have that suite's fingerprint.
The first run (in a pair file, the reference) provides the parameters; every
run's estimate is shown.

The estimator is the method of moments on the proportion scale: with `p̂ᵢ =
kᵢ/R`, the between-task variance of the true pass rates is the sample variance
of `p̂` less `mean(p̂(1 − p̂)) / (R − 1)`, floored at zero. The mean and that
variance are then matched to a logit-normal (μ, σ²). The result is the
baseline and the **total** between-task variance on the logit scale. The
within-task (repeat) variance is reported as the mean `p(1 − p)` of a trial,
with the proportion-scale ICC.

How far to trust it:

- **Below 10 tasks no estimate is made**, because a variance from so few
  tasks fits almost any value. The bundled suites have six tasks and are refused.
- Below 30 tasks the estimate is labelled **weak**.
- Every estimate carries a 95% bootstrap interval over tasks. The variance
  interval is taken on the proportion scale and converted at the point
  baseline. It treats tasks as independent, so with correlated families it is
  too narrow.
- **Family variance cannot be estimated** from these runs: the estimate holds
  family and task variance together. You give the family's share of it
  (`--family-share`) or the family variance itself, and then vary it in the
  sensitivity view.
- One baseline is fitted across all tracks. Tracks that differ in difficulty
  inflate the between-task variance.
- The share of tasks that passed every repeat or none is compared with what the
  fitted model implies. A clear excess is reported as bimodal outcomes, which
  the model does not describe.

## What this tool cannot tell you

- It assumes its model. Real harness outcomes may be **bimodal per task** (a
  task is solved every time or never), effects may depend on difficulty, and
  tracks differ. Power under another model can be lower.
- Estimates from a handful of tasks are weak, and the family share is a guess
  until a suite with many families has been run.
- It plans the interval the standard reports. It says nothing about task
  selection, contamination, provider drift or what a difference means.
- Monte Carlo error: every rate is an estimate with the standard error shown.

## Bounds

Probabilities must lie strictly between 0 and 1, variances between 0 and 25 on
the logit scale, an effect must keep the participant's rate inside (0, 100),
and repeats must be 3 to 100 (the standard's own range). A grid has at most 200
designs, families up to 2,000 and tasks per family up to 200, and the smallest
design needs six tasks. Before simulating, the command estimates its work and
refuses an analysis that would take more than a couple of minutes, saying what
to lower. The defaults (400 simulations, 1,000 draws) run a 24-design grid in a
few seconds.

## Worked example (illustrative)

**The parameters below are made up to show how to read the output. They are
not Mihenk figures and describe no harness.** Suppose a reference passes 40% of
trials, families explain 10% and tasks 20% of the latent variance, the effect
to detect is 8 points with heterogeneity variance 0.5, a trial costs 0.40 in
some currency and takes 6 minutes:

    mihenk standard power --baseline 0.4 --family-icc 0.1 --task-icc 0.2 \
      --heterogeneity-var 0.5 --effect 8 --families 10,20,40,80 \
      --tasks-per-family 3,6,12 --repeats 3,5 --cost-per-trial 0.4 \
      --minutes-per-trial 6 --solve

Part of the grid (same parameters, without `--solve`; seed 1, 400 simulations):

    families  tasks/fam  repeats  tasks  trials  E[diff]        power  false+
          10         12        5    120    1200     7.65  0.620±0.024  0.098!
          20          6        3    120     720     7.95  0.557±0.025  0.083!
          40          3        3    120     720     7.95  0.568±0.025   0.055
          20         12        3    240    1440     7.95  0.770±0.021  0.077!
          40          6        3    240    1440     7.95  0.785±0.021   0.060
          80          3        3    240    1440     7.95  0.853±0.018   0.065

At 1,440 trials, 80 families of 3 tasks reach more power than 20 families of
12, and only the designs with 40 or more families keep the false-positive rate
near 5%. `--solve` chose 80 × 3 × 3 (1,440 trials, cost 576, 144 hours). The
sensitivity view kept that answer across family shares from 0 to 1, with power
from 0.88 down to 0.82. With a constant effect (τ² = 0) the cheapest design
fell to 40 × 3 × 5 (1,200 trials). Under these made-up inputs, the number of
families decides the design, and the rule's behaviour below 40 families matters
as much as its power.
