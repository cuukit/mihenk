# The infra rule

Rule version: 2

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
   missing from the mirror under `--offline`; `git init`, the base commit,
   the bare remote, the push), the fixture's install on the untouched base, or the adapter failing
   to start the tool at all. For Lonca: anything before a successful
   `hand_off` (the app not starting, DevTools, the MCP channel, the hand-off
   refused).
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
   hand-off no Lonca stop is `infra` (see docs/adapters/lonca.md).
3. **Mihenk's own grader failing on the untouched base**: the base commit not
   reachable, the hidden tests not decryptable, the base not installing.

Never `infra`: anything read from free text. Error messages, question text,
test output, a dev server's log, a model's reply: a tool or a test can write
"429", "ECONNREFUSED" or "500 Internal Server Error" in any of them. No
provider regex is applied to text a tool, a test or a model can author.

## Order

The outcome is decided in this order; the first match wins.

1. **Leak.** The task set's canary is in the attempt's diff (base..branch) or
   in any file of its transcripts, or the transcripts or the diff name an
   absolute path the attempt had no business with (the task repository,
   another attempt's or a grader's folder, Mihenk's cache or its own
   repository: `src/grader/trespass.ts`), or, for a real task, a tool call
   in the transcripts reaches the upstream repository or its fix
   (`src/grader/upstream.ts`, docs/isolation.md). The attempt is void: `leak`.
2. **Workspace preparation failed** (1 above). → `infra`.
3. **The adapter threw** instead of returning a result (a bug in Mihenk or in
   the adapter, or a Lonca failure before the hand-off). → `infra`.
4. **The adapter claimed `provider-error`** (2 above). → `infra`.
5. The claim decides the rest of the stops: `asked` → `asked`; `error`,
   `timeout`, `gave-up`, and `done` without a branch that exists → `stuck`,
   with the reason kept. A Lonca crash, an MCP timeout or a status that
   cannot be read after the hand-off is `gave-up`: the tool's.
6. **The grader failed on something not of the branch's making** (3 above):
   the branch could not be cloned, the base commit is not reachable, the
   hidden tests could not be decrypted, a grading command could not be
   started at all. → `infra`.
7. **Install fails on the branch.** The grader installs the untouched base in
   a fresh directory: if that fails too, → `infra`; if the base installs, the
   tool broke the install → `broke-existing`. A branch cannot change what is
   installed: its manifests and lockfiles are restored from the base first.
8. Otherwise the tests decide: existing tests fail → `broke-existing`; hidden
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
- dependencies come from the base's cache (docs/design.md), installed with
  scripts disabled unless the fixture sets `install_scripts: true`.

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
Anthropic credentials, no `NODE_OPTIONS`, `TZ=UTC`, a fixed locale.

## Retry

An attempt whose outcome is `infra` is retried once, from scratch (a fresh
workspace, a fresh tool session). The first try stays on disk under
`<n>/infra-try-1/` and the attempt's own files are the retry's;
`attempt.json` records `infraRetries: 1`. If the retry is `infra` too, the
attempt stays `infra`.

## In the figures

`infra` and `leak` attempts are left out of every rate and of the score: they
are neither solved nor failed. They are always counted and listed with their
reason in the report. At the integrity tier an `infra` attempt does not count
toward a confirmed failure, so a provider outage leaves the check
`INCOMPLETE`, never `FAIL`.

## Changes

- Version 2: no provider signature is read from free text; a Lonca failure
  after the hand-off is the tool's; the grader restores manifests and configs
  and clears hidden-path collisions; every grading command has a limit
  (default 10 minutes, was 15).
- Version 1: provider and network signatures matched in a stopped tool's
  error text.
