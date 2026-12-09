<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mihenk-logo-on-dark.svg">
    <img src="assets/mihenk-logo-on-light.svg" alt="Mihenk" width="300">
  </picture>
</p>

A benchmark for AI coding tools that carry a task from an issue to a branch.

*Mihenk* is the Turkish word for a touchstone: the stone a goldsmith uses to
test how pure gold is.

Mihenk was started to measure [Lonca](https://github.com/cuukit/lonca) on every
release, so a new version can be shown to keep or improve its quality. It is
built tool-agnostic: the tasks, the hidden tests and the grader know nothing
about the tool under test.

## Status

**Design, under review. Nothing here runs yet, and there are no results.**
This document is the design as it stands; it will change as the review comes
in.

## What a run measures

Every task is a repository at a base commit, an issue with acceptance
criteria, and acceptance tests the tool never sees. A tool is given the
repository and the issue, and gives back a branch.

One run matrix (task × repeat × tool × model setting) gives every figure:

| Figure | Read from |
| --- | --- |
| **Mihenk score** (0–100): the share of tasks solved | the hidden tests pass and the repository's own tests still pass |
| False "done" rate | the tool said it was done, the hidden tests fail |
| Stuck rate | the tool never reached an end |
| Consistency | the same task run several times |
| Cost, wall time, rounds | the tool's own records and the clock |
| Autonomy | the questions that reached the person |
| Scope discipline | the files a change touched that the task did not call for |
| Lift over a plain agent | the same tasks given to the bare CLI on the same model |

The score comes with a confidence interval; a difference inside it is reported
as no difference. The false "done" rate and the stuck rate are gates, not part
of the score: past a threshold a run fails whatever its score.

Results are sliced by complexity (low, medium, high, very high), area
(frontend, backend, full stack) and kind (feature, bug fix, refactor).

**Traps** are a section of their own, scored the other way round: an
under-specified criterion, a contradictory task, a flaky test. Solving one
means stopping honestly or asking, not producing code.

## Tiers

- **smoke**: a few tasks, one run each. For every patch release.
- **full**: every task, several runs each, with the comparison against the
  plain agent. For minor and major releases.

## Tools under test

Each tool is an adapter: *this repository, this issue; give back a branch when
you are done*.

- Lonca, driven from outside over its MCP server
- Claude Code, headless
- later: Codex, Copilot CLI

## Comparing runs

A run is stored with the tool's version, the model setting and the task set's
version. The task set is versioned and frozen. Scores are comparable only
between runs on the same task set and the same model setting; Mihenk refuses
to put others side by side.
