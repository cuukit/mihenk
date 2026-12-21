# Power analysis for the 1.0 candidate (experimental)

## First finding: the earlier interval called too many differences

Revision 2 first reported Harness Lift with a nominal 95% **percentile
bootstrap** of whole families. Simulating that rule showed that it calls a
difference between two identical participants far more often than 5% when
families are few. That is the known small-cluster behaviour of any percentile
cluster bootstrap: its variance carries a factor (F − 1)/F, and it uses a
normal quantile where a t quantile belongs. Its false-positive rate is about
P(|t₍F−1₎| > 1.96·√((F − 1)/F)):

| Families | 5 | 10 | 20 | 40 | 60 | 80 | 120 |
|---|---|---|---|---|---|---|---|
| Percentile bootstrap (predicted) | 0.154 | 0.096 | 0.071 | 0.060 | 0.057 | 0.055 | 0.053 |

It is near nominal only from about 80 families on. A difference it called with
10 or 20 families was much weaker evidence than its "95%" claimed, and its
power was overstated to the same degree.

**The standard now uses a Student t interval over families** (`family-t`,
docs/standard.md, Uncertainty). This tool simulates that rule by calling the
same function `lift` uses (`familyTInterval` in `src/standard/scoring.ts`).
These are the measured false-positive rates of the t interval. The settings
were: six tasks per family, three repeats, baseline 0.5, family variance 0.5,
task variance 1, seed 3 and 10,000 simulations each.

| Families | 5 | 10 | 20 | 40 | 80 |
|---|---|---|---|---|---|
| Paired (the standard's rule) | 0.047 ± 0.002 | 0.050 ± 0.002 | 0.049 ± 0.002 | 0.049 ± 0.002 | 0.051 ± 0.002 |
| Unpaired (proposal) | 0.051 ± 0.002 | 0.045 ± 0.002 | 0.052 ± 0.002 | 0.053 ± 0.002 | 0.051 ± 0.002 |

(± one standard error.) These designs have **one stratum of families of equal
variance**, the case the table covers. All are within two standard errors of
0.05, except unpaired at 10 families, which is slightly conservative. The
tests check the paired rule at 5, 10, 20, 40 and 160 families, with 4,000
simulations each. (These figures were measured with families − strata degrees
of freedom; with one stratum that equals the Satterthwaite degrees of freedom
the rule now uses, so they stand.)

**Strata of unequal variance.** With families − strata degrees of freedom the
rule was anti-conservative when strata differ in variance: 0.081 for two
strata of five at SD 1 and 10, about 0.10 when one noisy stratum of five sits
beside quieter ones. The rule now uses Satterthwaite degrees of freedom.
Measured on normal contributions with no true difference, 50,000 runs per
case (± 0.001):

| Strata (families, SD) | families − strata df | Satterthwaite (the rule) |
|---|---|---|
| one stratum of 5 | 0.051 | 0.051 |
| 5 and 5, equal | 0.051 | 0.046 |
| 5 and 5, SD 1 and 10 | 0.081 | 0.052 |
| 5, 5 and 5, SD 1, 3, 10 | 0.081 | 0.055 |
| four of 5, one at SD 10 | 0.094 | 0.054 |
| 5 at SD 10 and 20 at SD 1 | 0.099 | 0.055 |
| six of 5, one at SD 10 | 0.097 | 0.054 |
| 10 and 10, SD 1 and 10 | 0.066 | 0.051 |

**Still off nominal:** where one small stratum dominates the variance, the
rule is slightly liberal, about 0.054–0.055 against 0.05. With two equal
strata of five it is slightly conservative, 0.046. The tests pin the first
three cases to within three standard errors of 0.05. For the last two they
record the finding as a range, 0.045 to 0.065, without widening a tolerance.
Through the full model (`--stratum-scale`, 20,000 null simulations, three
repeats, seed 3), the measured rates were:

| Design | Stratum scale | False-positive rate |
|---|---|---|
| 10 × 3 | 1, 4 | 0.044 ± 0.0015 |
| 20 × 3 | 1, 4 | 0.048 ± 0.0015 |
| 15 × 2 | 1, 1, 4 | 0.044 ± 0.0015 |
| 30 × 1 | 4, 1, 1, 1, 1, 1 | 0.045 ± 0.0015 |
| 10 × 6 | (one stratum) | 0.051 ± 0.0016 |

Binary outcomes over three repeats bound how far one stratum can dominate, so
there the rule came out slightly conservative.

## What the tool does

`mihenk standard power` estimates how many task **families**, tasks per family
and repeats a comparison needs before the standard's own interval can tell two
participants apart. It also reports how often that interval calls a difference
that is not there. It answers a planning question with a model. It never
measures a harness, and nothing it prints is a result: the output carries
`status: "experimental"` and `publishable: false`.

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
gives an interval at all; with three tasks per family there are two. Each
stratum also costs a degree of freedom. A simulation with no interval counts as
no call, and the share is reported as `withheld`.

**Strata of unequal variance.** Families that cover different track sets can
differ in how much their outcomes spread. `--stratum-scale 1,4` multiplies
every between-task standard deviation (family, task and heterogeneity) of the
second stratum's families by 4. The median task stays where it is. Strata are
in the order the layout gives them: with three tasks per family, families
covering tracks 1–3 first, then 4–6. Give one value per stratum. Every design
on the grid must then have the same number of strata. It exists to check the
rule's false-positive rate when one stratum is noisier. Nothing in a run
estimates it.

## The decision rule

Paired, the rule is the one `standard lift` reports: the 95% Student t
interval over the families' paired contributions, stratified by track set,
with Satterthwaite degrees of freedom, (Σₕ vₕ)² / Σₕ vₕ²/(nₕ − 1), and the
same five-family floor. A
difference is **called** when the interval excludes zero. The tool calls the
standard's own function; a test checks that the interval it gets equals
`lift`'s on the same runs. `--alpha` sets the level (0.05 matches the
standard).

The **unpaired** rule is a proposal, because the standard never compares runs
over different tasks. Each side's stratified variance is estimated on its own,
the two are added, and the Satterthwaite degrees of freedom run over the strata
of both sides. It
lives in `decide` in `src/standard/power/simulate.ts`.

**Power** is the share of simulations whose interval lies wholly on the side of
the true effect. `wrongSign` is the share that calls the opposite side.
**The false-positive rate** is the share of simulations between two identical
participants (no effect, no heterogeneity) whose interval excludes zero. It is
reported with its standard error next to every power figure, from
`--null-simulations` (default 10,000) simulations per design.

## Reading the output

Each row of the grid: families, tasks per family, repeats, tasks, trials (both
participants, every task and repeat), `E[diff]`, power ± its Monte Carlo
standard error, the false-positive rate ± its standard error, the withheld
share, and, with `--cost-per-trial` and `--minutes-per-trial`, the total cost
and the hours if the trials run one after another.

A `!` after a false-positive rate means the rate is significantly above alpha:
the lower Clopper–Pearson bound exceeds alpha, at one-sided 95% confidence
Bonferroni-adjusted over the designs shown. The flag is descriptive. It
excludes nothing, and with the adjustment a calibrated grid shows a flag by
chance in under 5% of analyses.

`--solve` evaluates designs from the fewest trials up and reports the first that
reaches `--power` (default 0.8) and is **eligible**. A design is eligible only
if the one-sided 95% Clopper–Pearson upper bound of its false-positive rate is
at most alpha + `--fpr-margin` (default 0.01). That asks for evidence that the
rule is calibrated there, not only for the absence of evidence against it. With
10,000 null simulations a design whose true rate is exactly 0.05 fails this test
by chance about 0.2% of the time, so a search through a few designs rarely
skips a good one. `--solve` refuses, with "increase --null-simulations", when
there are so few null simulations that a design whose rate is exactly alpha
would be excluded by chance more than 1% of the time.

Power has Monte Carlo error too. With the default 1,000 simulations a power
near 0.8 is known to about ±0.025, so a design just above the target may be just
below it. Raise `--simulations` for a decision.

With `--solve`, a **sensitivity view** solves again while varying the two least
known inputs, the others held fixed:

- the family share of both between-task variances (difficulty and effect),
  with their totals fixed (`--sensitivity-family-share`, default 0, 0.25, 0.5,
  0.75, 1);
- the effect heterogeneity τ² (`--sensitivity-heterogeneity`, default 0, 0.1,
  0.25, 0.5), with δ solved again so the mean effect in points stays the same.

`--json` prints everything machine-readable, with every assumption echoed:
seed, simulations, null simulations, alpha, the margin, the rule and whether
the standard has it, the interval method, the model's parameters in both forms,
and, with `--from`, the estimates.

Random numbers come from separate sfc32 streams (128-bit state) seeded through
splitmix32 from the seed and the stream's name. A design's figures depend only
on the seed and its own parameters, not on what else is evaluated with it.

## Why families matter more than tasks

Tasks of one family share a code base, so their outcomes move together. With
`T` tasks per family and a within-family correlation ρ, a family of `T` tasks
carries the information of about `T / (1 + (T − 1)ρ)` independent tasks, which
can never exceed 1/ρ. Past that, more tasks in the same families buy almost
nothing. More families keep adding information, and each adds a degree of
freedom to the interval.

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
holding such files. The file's record marker and its `.record/` folder are not
needed and not read. Each run is validated as the scoring engine validates it,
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
- **The estimate is right-skewed with few tasks.** We simulated 2,000 suites of
  30 tasks with three repeats and a true logit variance of 1. The estimate
  averaged 1.31 (31% high) and its median was 0.97; 8% of the estimates were
  zero. At 100 tasks it averaged 1.08. The output notes this below 60 tasks.
- Every estimate carries a 95% bootstrap interval over tasks. The variance
  interval is taken on the proportion scale and converted at the point
  baseline. **It ignores families**, so with correlated families it is too
  narrow; the output says so on the same line.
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
  tracks differ. Power and the false-positive rate under another model can
  differ.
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
refuses an analysis that would take more than a few minutes, saying what to
lower. With the defaults (1,000 simulations, 10,000 null simulations) a
24-design grid takes about 16 seconds, and `--solve` with the sensitivity view
about 8.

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

Part of the grid (same parameters, without `--solve`; seed 1):

    families  tasks/fam  repeats  tasks  trials  E[diff]        power       false+
          10         12        5    120    1200     7.65  0.488±0.016  0.050±0.002
          40          3        5    120    1200     7.65  0.700±0.014  0.050±0.002
          20         12        3    240    1440     7.95  0.712±0.014  0.046±0.002
          40          6        3    240    1440     7.95  0.815±0.012  0.049±0.002
          80          3        3    240    1440     7.95  0.838±0.012  0.051±0.002

At 1,200 trials, 40 families of 3 tasks reach 0.70 against 0.49 for 10
families of 12. At 1,440 trials, 80 × 3 beats 20 × 12. Every design keeps its
false-positive rate near 5%. `--solve` chose 80 × 3 × 3 (1,440 trials, cost
576, 144 hours). The sensitivity view kept 80 × 3 × 3 for most family shares
and heterogeneities, with power from 0.81 to 0.88. At a family share of 0.75
it moved to 80 × 3 × 5: 80 × 3 × 3 fell just short of 0.8 there, within Monte
Carlo error. Under these made-up inputs, the number of families decides the
design.
