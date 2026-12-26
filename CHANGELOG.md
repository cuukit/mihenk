# Changelog

Mihenk's versions are its own. The number changes when the commands, the task
format, a rule or a measurement changes, and every such change is listed here.
A rule that decides outcomes also has a version of its own (the protocol, the
infra rule, the merge rules, the person's rules): each run records them, and
two runs made under different ones are not compared.

## Unreleased

- **Protocol 5**: where vibe coding can run (an app a browser opens), the
  simulated person also answers Lonca's question cards, the ones Lonca keeps
  for the person among them, from the issue and in place of the standing reply
  ([docs/protocol.md](docs/protocol.md), "The person at the card"). Their time
  and their messages are counted, and what playing them costs is shown apart.
  No other arm, fixture or trap is given anything else than before. Runs under
  protocols 4 and 5 are not compared.
- On a trap, a question Lonca asks after it has begun the work no longer counts
  as asking, as it never did for Claude Code
  ([docs/fairness.md](docs/fairness.md), "Asking late, in either arm").
- **Person rules 2** (Claude vibe coding): the simulated person goes through
  all of their request instead of trying it "once or twice", sees the screen
  after every step, and can scroll a part of the page sideways. Runs under
  rules 1 and 2 are not compared.
- `scripts/check-person.mjs` checks the person against finished work whose
  state is known (docs/vibe-coding.md, "Checking the person").
- `mihenk cache prune` removes the cached dependency versions no task of the
  set needs any more, or with `--set`/`--task` all but those tasks'; until now
  the cache only grew. `--dry-run` lists them.
- `mihenk regrade --merge-batch <name>` grades the recorded final `main` of
  every delivery of a run again after a hidden test or a journey was corrected,
  as `--task` does for single attempts
  ([docs/merge-batch.md](docs/merge-batch.md), "Grading a delivery again").
  The standing report counts the second grading. `regrade` now also refuses a
  task whose title or repository is not the one the run was given.

## 0.9.0 (24 December 2026)

The first stable release. The commands, the task format and the measurements in
the README are settled; from here on a change to them is a new version. The
name *Mihenk 1.0* is kept for the separate, experimental standard
([docs/standard.md](docs/standard.md)), whose results stay unpublishable.

### What it measures

- **Tasks**: a tool gets a repository and an issue once, and its branch is
  graded with hidden tests: the task score, reliably solved, false done, broke
  existing, evidence.
- **Traps**: tasks where asking is right: the trap score, read beside false
  stops.
- **Tasks graded in the running app**: the hidden tests open the application
  the branch builds in a real browser.
- **Merge batches**: several issues of one repository handed over together, and
  what works on the final `main`.
- **App delivery**: a merge batch that is one release of one product, walked in
  a browser from end to end: whether the app starts, and how many journeys work.
- **What it took**: cost, the tool's own time, the messages a person sent, how
  often they looked, and how long they were needed.

### New since the development versions

- **Claude vibe coding** (`claude-code/vibe`) is the headline baseline: one
  Claude Code session, and a person played by a model who sees only the running
  app and says what is wrong with it. The hand-over without a person stays as a
  reference, under the name "Claude, one hand-over". Runs made before this arm
  existed are never shown as vibe coding.
- Fixtures whose app a browser can open. Every tool is told how to start it, in
  the same words, and finds the same browser.
- The strongest model and effort of a setting is a ceiling: an orchestrating
  tool may run a role on less, never on more.
- Time is the tool's own: looks at the app, standing replies and Mihenk's waits
  are off its clock.

### Rules that changed

- **Infra rule 4**: a provider failure is read by one rule for every arm.
  Before, only Claude Code's arms could claim one, which counted against Lonca.
- **Merge rules 4**: a repeat in which a task could not be graded has no score,
  for every arm; work already merged is graded whatever failed later; a leak
  always counts.
- A question left open for the person counts as needing them, however the tool
  words its stop. Older records read "not recorded" there.

### Fixed

- The grader followed the numbers of ended processes. On a busy machine the
  system gives such a number to a new program, whose children could then be
  ended by mistake. Of the recorded gradings, the 1,434 logs of open tasks that
  were read show no trace of it.
- A port that was taken, or a browser that would not start, could read as the
  tool's failure.
- Mihenk ended by a signal, or by a second Ctrl-C, left the commands it had
  started running, an app under grading among them.

### Removed

- The independent batch, the checklist figures and the report lines that
  restated others ([why](README.md#retired-measurements)).
- From the open task set: the synthetic single tasks and the checklist tasks,
  two kinds that told nothing another kind does not
  ([the rule](docs/design.md)). They stay in its history. (The changelog
  under the tag v0.9.0 says here that this removal helps Lonca. That was
  wrong: the two attempts it meant were right, and failed a hidden test that
  asked for more than the issue. The task set's README has the details.)

### Not tried yet

- Vibe coding, the tasks graded in the running app and app delivery are proven
  with reference solutions, wrong solutions and stand-in tools. No figures have
  been produced with them yet.
- Only macOS has been used.
