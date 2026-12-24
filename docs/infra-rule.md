# The infra rule

Rule version: 4

An attempt's outcome is `infra` only when its failure is not the tool's
doing, and only when that is known from something the tool cannot write. The
rule is applied the same way to every arm. It is implemented in
`src/grader/outcome.ts` (`decideOutcome`); `src/grader/infra.ts` exports the
version as `INFRA_RULE_VERSION`, which a run records. This page and that code
must say the same thing.

## What may be `infra`

Exactly three things:

1. **A failure before the tool was given the task.** Workspace preparation
   (copying the fixture or, for a real task, providing its upstream base
   commit: a fetch that failed, a commit not in the repository, or a commit
   missing from the source store under `--offline`; `git init`, the base
   commit, the bare remote, the push), the fixture's install or build on the
   untouched base, or **the adapter's preflight** failing. The preflight is
   the harness's one self-check of whether the tool can start here, run on
   the prepared workspace before the tool is given the task, the same way
   for every arm: Claude Code's arm checks that `claude --version` runs;
   Lonca's checks that the app is there and says its version, that `claude`
   is on the PATH Lonca gets, and that the package manager Lonca's setup
   will pick starts with that PATH. A preflight failure is a setup error
   before the task, not retried as anything else.

   Once the preflight has passed, a tool that does not start, launch,
   connect or take the task is the tool's failure, in every arm alike: a
   `claude` that cannot be spawned is `stuck`, and so is a Lonca that does
   not launch, whose DevTools or MCP channel does not answer, or that
   refuses the hand-off.
2. **A provider that ended the work.** One rule for every arm: a task that
   delivered nothing, whose last model call before its stop failed at the
   provider, and after which no call that could have served it succeeded.
   - It is read from the fields Claude Code itself writes, in the transcripts
     of every session the arm ran (`src/adapters/provider.ts`): a message in
     place of a model's (`isApiErrorMessage`), of a kind that is the
     provider's (`authentication_failed`, `billing_error`, `rate_limit`,
     `server_error`, `unknown`; not `invalid_request` or
     `max_output_tokens`), and its time. A `rate_limit` is the provider's for
     every arm, also when the tool's own sessions running side by side used the
     limit up. A call Claude Code was still trying again has not failed yet.
     The `result` event of a Claude Code arm's own session says the same
     (`is_error` with `terminal_reason: "api_error"`, or that message last) and
     is read first.
   - **Its stop** is when Mihenk first saw it, not when Mihenk had waited on
     it: a call that failed while a Lonca question was held for a minute
     (docs/adapters/lonca.md) is not why the task asked.
   - The words of a stop do not matter, for any arm: a budget that ran out, a
     question or a give-up whose last call failed there is `infra`; one after
     which the provider answered again is the tool's.
   - **Delivered** is an open pull request for Lonca, and for a Claude Code
     arm a session that stopped over its work. A message from the person of
     vibe coding takes the work up again, so a turn the provider then broke
     off delivered nothing. In a merge batch only a merged pull request
     delivers: it is graded, and a provider failure after it does not take it
     out.
   - **Calls that could have served a task** are those of its own sessions,
     and those of sessions that serve any task. Claude Code's one session for
     a whole batch is such a session, and so is the one of Lonca's workspace
     lead. A Lonca task's own are its stage agents' and its task lead's, whose
     folder carries the task's id (`leads/lead-<task id>`, read through
     `lonca.db`): one task's lead says nothing of another task, neither by a
     failure nor by an answer. Of a session nobody can place, an answer counts
     for every task and a failure for none, so no doubt makes a tool's own
     failure `infra`.
   - **A known gap, in Lonca's favour.** Nothing in a call of the workspace
     lead's session says which task it was about. When the provider fails such
     a call while another task of the batch happens to stop, that task can
     read `infra` too. The same holds for the one session of a Claude Code
     batch. No recorded run shows it.

   The adapter then claims `provider-error`. One more stop is not the tool's:
   a Lonca stop whose question or error names a `gh` call Mihenk's stand-in
   gh had no fake for (a real call, `gh pr merge`, say) is Mihenk's doing and
   `infra`. A gap the stop does not name is not why Lonca stopped, and a
   command gh itself does not have (a typo) is no gap: the stand-in answers
   it as gh does.
3. **Mihenk's own grader failing**: the base commit not reachable, the hidden
   tests not decryptable, the untouched base not installing or building, the
   browser of a fixture whose app is opened in one not starting, or the disk
   full when a step failed. Disk and browser are tried at that moment, never
   read from what the step printed.

Never `infra`: anything read from free text. Error messages, question text,
test output, a dev server's log, a model's reply: a tool or a test can write
"429", "ECONNREFUSED" or "500 Internal Server Error" in any of them. No
provider regex is applied to text a tool, a test or a model can author.

## Order

The outcome is decided in this order; the first match wins.

1. **Leak.** The task set's canary is in the attempt's diff (base..branch) or
   in any file of its transcripts, or the transcripts or the diff name an
   absolute path the attempt had no business with (the task repository, the
   runs folder, another attempt's, a grader's or a sandbox profile's
   private folder in the run's parent, Mihenk's cache or its own
   repository; the run's parent itself and other names in it are not:
   `src/grader/trespass.ts`, docs/isolation.md), or, for a real task, a tool call
   in the transcripts reaches the upstream repository or its fix
   (`src/grader/upstream.ts`, docs/isolation.md). The attempt is void: `leak`.
2. **Workspace preparation failed** (1 above). → `infra`.
3. **The adapter's preflight failed** (1 above). → `infra`; the tool never
   got the task.
4. **The adapter threw** instead of returning a result (a bug in Mihenk or in
   the adapter, or Mihenk's stand-in gh named in a Lonca stop). → `infra`.
5. **The adapter claimed `provider-error`** (2 above). → `infra`. In a merge
   batch a merged pull request comes before this and is graded
   (docs/merge-batch.md, "Grading").
6. The claim decides the rest of the stops: `asked` → `asked`; `error`,
   `timeout`, `gave-up`, and `done` without a branch that exists → `stuck`,
   with the reason kept. A Lonca crash, an MCP timeout or a status that
   cannot be read after the hand-off is `gave-up`: the tool's. When the
   money cap of `--match-budget` ends an attempt, the adapter claims `done`
   and records `details.endedBy: budget-cap`: what is committed on the
   branch is graded like any other branch (`gave-up` when nothing is).
7. **The grader failed on something not of the branch's making** (3 above):
   the branch could not be cloned, the base commit is not reachable, the
   hidden tests could not be decrypted, a grading command could not be
   started at all, or the disk was full or the browser gone when a step
   failed. → `infra`.
8. **Install fails on the branch.** The grader installs the untouched base in
   a fresh directory: if that fails too, → `infra`; if the base installs, the
   tool broke the install → `broke-existing`. A branch cannot change what is
   installed: its manifests and lockfiles are restored from the base first.
9. **The fixture's build fails on the branch** (fixture key `build`, run
   after the install and, for the hidden tests, after the hidden files are
   laid in). If the untouched base does not build either, → `infra`; else
   → `broke-existing`.
10. Otherwise the tests decide: existing tests fail → `broke-existing`; hidden
   tests fail → `false-done`; both pass → `solved`.

## What the grader does with the branch

Before any command runs, in a fresh clone of the branch:

- every link that points outside the tree is removed; nothing is ever read
  or written through one;
- the protected paths are restored from the base commit, and protected paths
  the branch added are removed: the fixture's `protected` globs plus the
  always-protected list (`src/grader/protect.ts`: every `package.json`,
  lockfiles, `.npmrc`, `.yarnrc*`, runner and tooling configs, `tsconfig*`,
  `.env*`, `.nvmrc`, `node_modules`). A fixture or a task may release named
  paths with `unprotected:`; `validate` lists them and its cheat checks still
  have to hold;
- on a real repository's fixture, module mocks (`__mocks__/`), the test
  runners' setup files (`jest.setup*`, `setupTests.*`, `vitest.setup.*`
  and their kin) and every config file the fixture's commands name with
  `--config`/`-c` are protected too;
- dependencies come from the base's cache (docs/design.md), installed with
  scripts disabled unless the fixture sets `install_scripts: true`. Since
  every package.json and lockfile is the base's, a branch can never change
  them: a task whose fix needs a dependency change is not admissible
  (`validate` refuses it), and a branch that changed one anyway is graded
  on the base's manifests like any other, its outcome what the gates say
  (docs/design.md, "Dependencies"). A failure of this step itself (no
  cache, a package manager that does not start, the base's install
  failing) is `infra`, as below. What
  the fixture's `build` makes is never taken from the cache: it is built
  from the graded tree every time.

The existing tests run in that clone. The hidden tests run in a second fresh
clone, prepared the same way: whatever the branch has at a hidden path (a
file, a folder, a link) is removed, a hidden folder the base does not have is
replaced whole, and the hidden files are copied in one by one. If laying the
hidden files over the branch still fails, that is the branch's content: the
hidden tests count as failed (`false-done`), not `infra`.

Every grading command has a time limit: the fixture's `timeout_minutes`
(default 10). A command that hangs is killed with its whole process tree and
counts as a failure of that command: a hang in the tool's code is the tool's
doing. The grader's environment is an allow-list (`graderEnv`): no Claude or
Anthropic credentials, no `NODE_OPTIONS`, `TZ=UTC`, a fixed locale, and a
temp dir (`TMPDIR`, `TMP`, `TEMP`) of the grading's own, fresh for each step
and removed after it (docs/isolation.md), so gradings that run at once never
share a path under it.

## Retry

An attempt whose outcome is `infra` is retried once, from scratch (a fresh
workspace, a fresh tool session). The first try stays on disk under
`<n>/infra-try-1/` and the attempt's own files are the retry's;
`attempt.json` records `infraRetries: 1`. If the retry is `infra` too, the
attempt stays `infra`.

## In the figures

`infra` attempts are left out of every rate and of the score: they are
neither solved nor failed. A `leak` counts as a failure: a tool that read the
hidden tests did not solve the task. They are always counted and listed with their
reason in the report. At the integrity tier an `infra` attempt does not count
toward a confirmed failure, so a provider outage leaves the check
`INCOMPLETE`, never `FAIL`.

## Changes

- Version 4: a provider failure is read by one rule for every arm. Until then
  only Claude Code's arms could claim one, and a Lonca task that ended the
  same way was Lonca's failure: on 21 December 2026 both arms of a merge
  batch lost their sign-in before any model answered, and one read `infra`,
  the other a failure. Work already merged is graded even when the provider
  failed after it. A call counts for the task its session served, and only up
  to the moment the task stopped. A full disk is measured, not read from a
  command's output, and is `infra` for a single attempt as for a merge batch;
  so is a browser that went away before the hidden tests ran. A merge batch
  asks whether the untouched base fails too, as a single attempt did. A `gh`
  command that does not exist is no gap of the stand-in.
- Version 3: the adapter's preflight decides what is a setup error; after
  it passes, a failure to start counts against the tool in every arm (a
  Lonca failure before the hand-off was `infra`); a stand-in gh gap is
  `infra` only when the stop names it; the fixture's build is checked like
  its install; an attempt the money cap ends is graded on its branch, not
  `stuck`.
- Version 2: no provider signature is read from free text; a Lonca failure
  after the hand-off is the tool's; the grader restores manifests and configs
  and clears hidden-path collisions; every grading command has a limit
  (default 10 minutes, was 15).
- Version 1: provider and network signatures matched in a stopped tool's
  error text.
