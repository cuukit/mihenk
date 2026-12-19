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
2. **A provider or API failure that the adapter identified from a structured
   signal.** Claude Code: its `result` event is an error (`is_error`) that
   ended on an API error (`terminal_reason: "api_error"`, or the last
   top-level message is Claude Code's own API-error stand-in,
   `is_api_error_message`), of a kind that is the provider's
   (`authentication_failed`, `billing_error`, `rate_limit`, `server_error`,
   `unknown`; not `invalid_request` or `max_output_tokens`). The adapter then
   claims `provider-error`. Lonca: only a stage run that Lonca itself
   recorded as a provider error in its structured status. Lonca records no
   such field today (it keeps error text only), so after a successful
   hand-off no Lonca stop is `infra` (see docs/adapters/lonca.md), with one
   exception: a stop whose question or error names a `gh` call Mihenk's
   stand-in gh had no fake for (`gh pr merge`, say) is Mihenk's doing and
   `infra`. A gap the stop does not name is not why Lonca stopped, and the
   stop stays the tool's.
3. **Mihenk's own grader failing on the untouched base**: the base commit not
   reachable, the hidden tests not decryptable, the base not installing; or
   the registry not answering at all (no HTTP answer, a structured fact, not
   text) when a branch's accepted dependency change fails to install.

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
5. **The adapter claimed `provider-error`** (2 above). → `infra`.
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
   started at all, or the registry did not answer while the branch's
   accepted dependency change was installed. → `infra`.
8. **Install fails on the branch.** The grader installs the untouched base in
   a fresh directory: if that fails too, → `infra`; if the base installs, the
   tool broke the install → `broke-existing` (with its own reason when the
   install was of the branch's accepted dependency change). What the branch
   may change about what is installed is its dependency change alone, and
   only where the grader accepts one (docs/design.md, "Dependencies");
   everything else in its manifests and lockfiles is restored from the base
   first.
9. **The fixture's build fails on the branch** (fixture key `build`, run
   after the install and, for the hidden tests, after the hidden files are
   laid in). If the untouched base does not build either, → `infra`; else
   → `broke-existing`.
10. Otherwise the tests decide: existing tests fail → `broke-existing`; hidden
   tests fail → `false-done`; both pass → `solved`. One exception: when the
   grader refused the branch's dependency change and a package the branch
   declares is absent from the graded tree (`testsNotLoaded`, decided from
   the tree, never from test output), a test step that failed could not load
   the branch's code: → `false-done`, with the reason naming the missing
   packages, never `broke-existing`. It still counts against the tool: a
   refused change is never `infra`, or adding a bogus dependency would take
   a failure out of the score.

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
- where the fixture's install is a frozen npm or pnpm install with lifecycle
  scripts off, a branch that changes a package.json's dependencies gets
  them back: each package.json is the base's with the branch's dependency
  fields, the branch's lockfile is used once it is checked (packages already
  locked unchanged, new ones from the registry or the repository's own
  workspace packages), and a new workspace package keeps only how it is
  found and loaded (docs/design.md, "Dependencies"); a change that fails a
  check, or on any other fixture, is refused and the base's files stay;
- on a real repository's fixture, module mocks (`__mocks__/`), the test
  runners' setup files (`jest.setup*`, `setupTests.*`, `vitest.setup.*`
  and their kin) and every config file the fixture's commands name with
  `--config`/`-c` are protected too;
- dependencies come from the base's cache (docs/design.md), installed with
  scripts disabled unless the fixture sets `install_scripts: true`; an
  accepted dependency change is installed in place instead, frozen to the
  branch's lockfile, offline first, never with lifecycle scripts. What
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

- Version 4: a branch's dependency change is accepted where the fixture's
  install can take it (docs/design.md, "Dependencies"); a registry that does
  not answer while it installs is `infra`; tests that could not load the
  branch's code because its refused dependency change left a package out are
  `false-done` with that reason, never `broke-existing`.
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
