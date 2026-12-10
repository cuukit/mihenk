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

**In development. Nothing here runs yet, and there are no results.** The
design is in [docs/design.md](docs/design.md).

## What it measures

Every task is a repository at a base commit, an issue with acceptance
criteria, and acceptance tests the tool never sees. A tool is given the
repository and the issue, and gives back a branch. Mihenk grades the branch in
a clean copy: the hidden tests must pass and the repository's own tests must
still pass.

- **The Mihenk score** (0–100): the share of tasks solved, always shown with
  its interval, tier, task-set version and models. It is computed on real
  tasks: changes merged into public open-source repositories after the
  models' training cutoff, with the issue as a person wrote it and the
  maintainers' tests. Small synthetic tasks are kept for the integrity check
  and as traps, and reported apart. To contribute tasks, see
  [docs/authoring-tasks.md](docs/authoring-tasks.md).
- **Comparisons** are paired on the same tasks against a margin declared
  before the run. The verdict is "better", "not worse", "worse" or
  "inconclusive"; a wide interval is never read as "no difference".
- **Gates** outside the score: a false "done", broken existing tests, stuck.
- **Lift**: the same tasks given to a plain agent on the same model, with the
  same commands and a matched budget.
- **Traps**, reported apart: tasks where the right outcome is to stop and ask.

## Tiers

- **integrity**: a few stable tasks, once each, for every patch release. It
  says the pipeline still completes work. It gives no score.
- **full**: every task, repeated, with the baselines and the previous release
  run alongside. The score and every claim come from here.

## Tools under test

Each tool is an adapter: *this repository, this issue; give back a branch when
you are done*. First: Lonca, driven from outside over its MCP server, and
Claude Code, headless. Later: Codex, Copilot CLI.

## Limits

Read [the limits](docs/design.md#limits-stated) before reading a number.
