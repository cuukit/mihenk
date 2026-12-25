# The Lonca adapter (arm `lonca`)

The released Lonca app, on a throwaway profile, driven the way a connected
assistant drives it: over its MCP channel. One issue is handed off as a Lonca
local story and followed until the task reaches `watch` (its PR open) or
stops. Code: `src/adapters/lonca/`.

## What it needs

- macOS (the app is started through LaunchServices with `open`).
- The installed app: `MIHENK_LONCA_APP`, default `/Applications/Cuukit Lonca.app`.
  Point two runs at two bundles to compare two releases.
- `tmux`, `git`, `sqlite3` and `lsof` on the PATH (all stock on macOS except
  tmux).
- A logged-in Claude Code (`claude` on the PATH). Lonca's agents run on the
  person's own Claude profile, or on a dedicated one named by
  `MIHENK_CLAUDE_CONFIG_DIR` (logged in there; see "Outside the attempt folder").

## One attempt

Everything is fresh under the attempt folder (`<attemptDir>/lonca/`): Lonca's
config folder (`LONCA_CONFIG_DIR`: config, database, state, logs), the issues
folder with the story, the stand-in `gh` and its state, a git config, the
login-shell wrapper.

1. **Config.** `config.ts` writes `config.yaml` from the fixture and the model
   setting alone (see "The config"). The frozen template (paths and port as
   placeholders) is kept as `transcripts/lonca/config.frozen.yaml`; its sha256
   is `details.config.hash`. Lonca's `state.json` turns orchestration on, the
   leads on, autonomy `autopilot`, load control off for an attempt's single
   task and on in a merge batch; `state/config-agent.json`
   says the profile is configured for the app's version, so the Configurator
   does not start.
2. **The story.** The issue becomes `issues/local/MH-1/MH-1.md`: the bullets
   under an "Acceptance criteria" heading become the author's criteria
   (`e2e: false`, or `true` on a fixture with a browser, see "The E2E
   stage"), the rest is the story's text.
3. **Launch.** `open -n -g -a <app> --env … --args --remote-debugging-port=<free port> --use-mock-keychain`,
   hidden (`LONCA_E2E_HIDDEN=1` with an absolute `LONCA_E2E_TMP`). Not the
   binary as a child of Mihenk: Lonca's seat check would then refuse the MCP
   client as started from the app itself. The app's environment is only what
   `--env` names: the profile, `SHELL` set to a wrapper that answers Lonca's
   `$SHELL -ilc` PATH probe with a PATH whose first entry is the stand-in
   `gh` (copied into the attempt folder, so no path names Mihenk's
   repository), a git config of its own, `TMPDIR`, `TZ=UTC`,
   `LANG`/`LC_ALL=en_US.UTF-8`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
   `ANTHROPIC_MODEL` (below) and `CLAUDE_CONFIG_DIR` for a dedicated profile.
4. **Client.** Over DevTools, in the renderer: `operator.setEnabled`,
   `operator.addClient {grant: steer}`, `operator.updateClient {actWithoutAsking: true}`.
   The client then runs Lonca's launcher (`state/operator/lonca-operator`)
   as a stdio MCP server.
5. **Hand-off and follow.** `hand_off {issueKey: MH-1, queryLabel: Open, source: local}`,
   then `wait_for_events` (long poll, 20 s) and `task_status` in a loop.
   A status that cannot be read is read again after a wait that doubles
   from 1 s to 8 s, so the fifteen reads that end the attempt span about
   95 s (in the pilot, fifteen failed reads with no wait came within 12 ms
   and nothing told whether the app had gone). When the fifteenth fails,
   `details.unreadableStatus` records the reads, their span, the last
   answer and the app's process: its pid (found after the launch by its
   DevTools port and binary, `details.appPid`), whether it was still that
   app, and, once it had exited, its exit code and signal when Mihenk
   started it as its own child (`MIHENK_LONCA_SANDBOX=1`); through
   LaunchServices it is not Mihenk's child and the exit is recorded as
   unknown (`app.err` may say more). A good read in between starts the
   count again. Each stage or round change goes to `onProgress`. A question on an
   ordinary task gets the protocol's standing reply where the card allows
   it (below, "The standing reply"); nothing else is answered.
6. **Cleanup, always** (done, stopped, timeout, abort, a harness failure):
   the app is stopped (below), its tmux server killed, every process below
   either waited for (up to 20 s: a Claude Code session writes its profile
   as it exits, so forgetting earlier left an entry behind), the orchestrator
   folder removed after the leads' turns are copied out of it, the Claude
   entries forgotten. Kept under `transcripts/lonca/` (the runner keeps only
   `transcripts/`): the config and its frozen template, `state.json`, Lonca's
   logs, a copy of `lonca.db`, `gh.json` and `gh-calls.jsonl`, the story
   folder with Lonca's pipeline artifacts, the leads' turns, `follow.jsonl`
   (every event and status read), `app.out`/`app.err`.

## The config

| Key | From |
| --- | --- |
| `workspaces[0]` | id `mihenk`, local prefix `MH` |
| `repos[0].path`, `base`, `branch_pattern` | the clone, `origin/main`, `feature/{{issueKey}}-{{slug}}` |
| `repos[0].gate.commands` | `fixture.gate` (after the install commands, see below); each may take the fixture's `timeout_minutes`, at least 15 |
| `repos[0].gate.rerun_spec` | `fixture.test_file`, unchanged; only when the fixture has one (below) |
| `repos[0].gate.rerun_prepare` | `fixture.test_prepare`, unchanged; only when the fixture has one, which it may only beside `test_file` (below) |
| `repos[0].tests` | `match`: the leading words of `fixture.test` (`^node\s+--test(\s\|$)`); `forbidden`: none; `guide`: the test and gate commands, and, when the task says `gate_red_at_base`, the same sentence the Claude Code arms get in `CLAUDE.local.md` (the shared renderer, `src/adapters/repo-facts.ts`): some checks already fail on the base and a failure the change did not cause is not the tool's to fix |
| `repos[0].run`, `run_ports` | `fixture.run.command` as a shell line, `PORT` from a pool of one port: `AttemptInput.port` when the runner gives one (each concurrent attempt its own), else a free one; only when the fixture has `run`. In a merge batch on a fixture with a browser the pool is 5 free ports, since Lonca works on several issues at once and each task's app needs its own |
| `repos[0].e2e` | `{}`: every setting at Lonca's default; only when the fixture has `browser` |
| `agents` | `claude-stage` (terminal stage agents: `claude --permission-mode auto --setting-sources project,local --strict-mcp-config {{model}} {{hooks}} {{systemPrompt}} {{readDirs}}`) and `claude-lead` (the leads: `claude` and placeholders only, as Lonca requires) |
| `ai` | `claude -p --setting-sources project,local --strict-mcp-config {{model}} {{readDirs}} {{tools}} --output-format stream-json --verbose` |
| `orchestration.stage_agents.*` | model and effort from `models.roles.<role>`, else `models.default` |
| `orchestration.workspace_lead` | `claude-lead`, `models.roles.lead`, transport `cli`; the task leads take the same |
| `orchestration.concurrency` | 1; left out in a merge batch ("Load control" below) |

**The E2E stage.** On a fixture that says `browser: playwright` the config
has an empty `e2e` block, which with `run` and `run_ports` turns Lonca's E2E
stage on: Lonca starts the app on a port of the pool, and its own runner
opens scenarios its `test_scenario` role writes in the Chromium of
Playwright's cache. No routine, no scenario and no sign-in is written for
it. A criterion's E2E switch is what a person gets who leaves the story form
as it opens: on where the repository has an `e2e` block, off elsewhere. The
criteria Lonca infers itself are its own to mark. A fixture without
`browser` has no `e2e` block, so no E2E stage.

**`rerun_spec`.** The frozen config carries the fixture's `test_file`, the
repository's own command for one test file (`{{file}}`: its path from the
root), as `gate.rerun_spec`, which in real use Lonca's configuration agent
writes from the repository. Here it enables one check: after an
implementer's pass, Lonca runs the base's versions of the tests a branch
changed against the branch, one file at a time, in a fresh scratch checkout
with only the worktree's installed folders (`node_modules` and the like)
linked in, nothing built and no shell. Without it Lonca records that check
as not done. Lonca's other use of the key, running a failing spec alone to
tell a flake from a break, reads the gate's JUnit reports; Mihenk's gate
commands write none, so that sorting stays off. A fixture whose tests need
a build that cannot be made in such a checkout has no `test_file`, and the
key is left out. It reaches no other arm: the Claude Code arms' memory file
and Lonca's tests guide are unchanged by it. It is in the fixture's hash,
so a run before it and a run after it are different task revisions.

**`rerun_prepare`.** A fixture whose tests need a build first (workspace
packages compiled, code generated) carries `test_prepare`, an argv with no
placeholder, written unchanged as `gate.rerun_prepare`. Lonca runs it once
in each scratch checkout, after the installed folders are linked and
before the first test file, for at most 10 minutes (or the gate's timeout,
if less); one that fails makes the check unchecked, never a finding. The
checkout's `node_modules` is a real folder whose entries are linked one by
one, and an entry that is a workspace package leads into the checkout's own
copy, so what the prepare builds there is what the tests import. Like
`test_file` it reaches no other arm and is in the fixture's hash: adding
it changes the fixture's task hashes and the task set's fingerprint, so
runs from before and after neither resume nor compare.

**Real tasks.** A task on a git-sourced fixture runs on the fixture as that
task overrides it: its `install`, `test`, `gate`, `protected` and
`timeout_minutes` replace the fixture's, so the config, its frozen
template and `details.config.hash` are per task. The repository Lonca is
given is the same history-free export of the base commit every arm gets
(one commit, `origin` the attempt's bare remote, nothing that points
upstream). Lonca's own install is `<manager> install` with `CI=1`
(`setup/install.ts`), lifecycle scripts on; the config cannot name another
command. The adapter answers that call with the fixture's install as
Mihenk runs it for every arm (below, "Dependencies"). The leak scan reads the tool calls
of every agent's transcript for upstream access (docs/isolation.md).

**Dependencies.** Lonca works in git worktrees, where `node_modules` does not
exist. It has no configurable install command: its setup runs
`<manager> install` for the lockfile it finds (npm without one, adding
`--no-package-lock`; `setup/install.ts`) with `CI=1` and scripts on, and
`.worktreeinclude` never copies `node_modules`. The adapter puts a shim
named after that manager first on the app's PATH (`lonca/bin/<manager>`,
`src/adapters/lonca/install.ts`). When it is called exactly as Lonca's setup
calls it (`install`, or `install --no-package-lock`, with `CI=1`) in a folder
below the attempt's worktrees folder, it runs the fixture's install commands
as Mihenk runs them (`installCommands`: `--ignore-scripts` on a package
manager's install unless `install_scripts`) under `env -i` with Mihenk's
install environment (`installEnv`: the grader's allow-list and `HUSKY=0`),
in order, stopping at the first failure with its exit code. Any other call
(an agent's `npm test` or `npm install left-pad`, a call without `CI=1` or
outside the worktrees) goes to the real manager unchanged.
`details.install` records the manager, the commands and the environment's
keys. A fixture with no install commands therefore installs nothing in
Lonca's worktrees either, as in the other arms.

So a fixture whose install is a plain `npm|pnpm|yarn|bun install|i|ci`
(flags such as `--frozen-lockfile` or `--immutable` aside, a bare `yarn`,
the same behind `corepack`) is served by Lonca's own step. Any other install
command is also run by that step through the shim, and, as before, runs
first in the gate and is named in the tests guide.
`details.config.install` says which route a fixture took.

## Outcome claims

| Lonca | Claim |
| --- | --- |
| stage `watch` (PR open in the stand-in gh) or `done` | `done` |
| in a merge batch, stage `watch` | read by its status like any other stage: an open PR is not delivery, the world's merge is (docs/merge-batch.md) |
| question `needs-human`, `stage-agent-input` | `asked`, with the question's text (and the lead's summary); on a trap, with work already on the task's branch or in its worktree, `gave-up` (`details.askedLate`, docs/fairness.md, "Asking late") |
| question `loop`, `retries`, `timeout`, `e2e-unverified`, `criterion-streak` (one criterion left open by three final checks running) | `gave-up` |
| paused by Lonca itself (`paused` by `core`: load control), with nothing open for the person | still running |
| paused, with a question open (`pendingCards` has `question`) | what that question's kind says in this table, whoever paused the task |
| paused, held for a variable (`pendingCards` has `variableAsks`) | `asked` |
| paused by one of Lonca's leads, no question open, with nothing changed in the task's branch or worktree | `asked`, with the reason the lead wrote for the person (below) |
| any other pause, status `done` before a PR | `gave-up` |
| question `environment`, `base-sync`, `remote-branch`, `pr-closed`, `dependency-ended`, `dependency-cycle`, `bases-conflict`, `analysis` | `gave-up` with the question's text and evidence (table below); `infra` only through a gap in the stand-in gh |
| a kind not in this table | `error` naming it (`stuck`), so a new kind is seen |
| the budget's minutes ran out (or `budget.usd`, by the transcripts at list price) | `timeout` |
| `signal` aborted | `error: aborted` |
| the package manager Lonca's setup will pick (by lock file) does not start in the clone with Lonca's PATH (`<manager> --version`), checked before the launch | the adapter throws: `infra`, `details.installerProblem` |
| launch, DevTools, MCP, the client or a hand-off failed **before** every task was handed off (the preflight had passed) | `error` with the reason (`stuck`), in a merge batch `gave-up` for every task; `details.failureBeforeHandOff` keeps the stack |
| after the hand-off: the app crashed, an MCP call timed out | `gave-up` with the reason; `details.failureAfterHandOff` keeps the stack |
| `task_status` unreadable 15 times in a row (spaced reads, below), and the app's process had exited | `gave-up`, the error says the app had exited; `details.unreadableStatus` |
| `task_status` unreadable 15 times in a row, and the app's process still running | the adapter throws: `infra` (Mihenk could not reach an app that had not stopped); `details.unreadableStatus` is kept in the record |

**Outside stops, by kind**. Lonca's questions carry
free text and an optional place, never a structured cause, and the text can
hold what a test, a dev server or a model wrote, so it is never read for a
provider signature. Each kind was checked in Lonca's source against what
Mihenk's setup (a fresh clone with one commit, a fresh bare remote, the
stand-in gh, one task) can produce:

| Kind | What raises it in Lonca | Can Mihenk's setup cause it? | Claim |
| --- | --- | --- | --- |
| `environment` | an `environment-failed` event (setup, install, a dev server or a check that cannot run), a base rebase that failed or stuck, a stack conflict | Only through the stand-in gh having no fake for a call Lonca makes: `gh-calls.jsonl` then has an `unknown` entry, and a stop that names the call is the harness's (the adapter throws: `infra`, `details.ghGaps`). A command gh itself does not have is no gap: the stand-in refuses it as gh does. A missing tool, a failing install or a port in use on the fixture is the fixture's and was checked by `validate` | `gave-up` |
| `pr-closed` | the PR was closed without merging | Only the stand-in gh can close one; the same gh-gap rule applies | `gave-up` |
| `base-sync` | retired kind (kept for old records) | No | `gave-up` |
| `analysis` | a lead waits for Analysis's ruling on the story; it asks the person nothing | No: Mihenk's setup runs no Analysis | `gave-up` |
| `remote-branch` | setup found a branch of the task's name already on the remote | No: the bare remote is fresh and holds only `main` | `gave-up` |
| `dependency-ended`, `dependency-cycle`, `bases-conflict` | dependencies between tasks | No: an attempt hands off one task with no dependencies | `gave-up` |

**A pause.** `task_status` says that a task is paused, not by whom or why. Its
`decisions`, the newest twenty entries of Lonca's decision log, do: a lead's
own pause is `leads-pause`, with the lead as `actor` and the reason that the
paused card shows the person. A lead that pauses a task before any work and
says why has done what a Claude Code session does when it changes nothing and
says that it did not begin, so it is `asked` by the same test
(docs/fairness.md, "The `asked` heuristic"). "Nothing changed" is read with git
(`src/adapters/lonca/work.ts`): no branch of the task differs from the main it
was cut from, and `git status` in its worktree is empty. It stays `gave-up`
over any change; where git cannot say; where the branch was cut from another
task's unmerged work; where the log names no lead or no reason (a pause older
than twenty entries is not in the list).

**Load control.** In a merge batch Lonca's load control is on, and the config
writes no `concurrency`: Lonca decides from the machine's load how many tasks
run at once, up to its own default of five. It is an app setting, the same
switch a person has in Settings, and the record names it
(`details.concurrency`). What else the machine does while a batch runs is
therefore part of its times: run nothing heavy beside it. When memory runs
short Lonca pauses a task and takes it up again by itself, within its own
limit of 20 minutes. Its log says so with the actor `core`, and such a task is
still running: only the batch's budget ends it.
Transcripts are never read for it, so such a stop counts against Lonca. A
proposal the task does not wait for (`proposedDecision`, `proposedVariables` and
their kin) is no question.

**Provider errors.** Lonca keeps a stage run's error as text only
(`ai/streamJson.ts`), and no field in `task_status` or `pipeline_run` says a
run failed on the provider. The adapter therefore reads it where it reads it
for Claude Code, in the transcripts Claude Code writes for each of Lonca's
sessions, by the one rule for every arm (docs/infra-rule.md): a task that
opened no pull request and whose last model call failed at the provider is
claimed `provider-error`, and Lonca's own words for the stop are kept in
`details.stoppedAs`. In a merge batch a task's sessions are those that ran in a
folder named after its story (its worktree, its story folder) and its task
lead's, in `leads/lead-<task id>` (`targetKey` in Lonca's
`orchestrator/lead/machine/rules.ts`; `lonca.db` says which story the id is).
The workspace lead's, in `leads/ws-<workspace id>`, count for every task. Only
calls up to the moment the stop was first seen can be why it stopped.
`details.apiErrors` counts the API-error messages by kind, as evidence.

A stop counts only while the question waits for the person: `consulting`
(the leads hold it) is still running, and a stop must hold for 60 s with no
new event of its own task before it is final (5 s with the leads off), since
the leads may still take it up. Another task's events do not start the wait
again. That wait is Mihenk's: where the stop was a card, answered or left
open, or a lead's pause for the person, it is not in Lonca's time (docs/figures.md, "Time"). A card dates from
when it was first seen, which is before the wait (docs/figures.md, "Person
effort").

**The person at the card** (docs/protocol.md). On a fixture with a browser, a
stop that holds, maps to `asked` and is not a trap's is answered in Lonca's
window (`window.ts`): `task.list` gives Lonca's id of the story, `pipeline.status`
its open question, and the answer goes out as `pipeline.answer` with the
question that was read, so an answer to one since replaced is refused. A fixed
choice is sent by its id, a terminal prompt's by its number. Work that was
already done goes on by `pipeline.acceptImplementation` (while
`acceptsDoneWork`), what a check holds for the person by
`pipeline.setAsideAtGate` or `pipeline.setAsideAtReview`. An offer on criteria
is its own call:
`pipeline.setAsideOfferedE2e` (shown while `setsAsideE2e`), `pipeline.skipCriteria`
(while `skipsCriteria`), `pipeline.dropCriteria`, each with the question's id.
Other extras of a card (a restack, objections to keep or drop) are not drawn as
buttons: the box takes an answer about them. Before the answer is sent, and
after a refusal, the task is read again: where the question is no longer the one
they read (`questionId`; two terminal prompts have the same words), or the
window does not answer, the stop is forgotten and the task followed on
(`moved`); else, after a refusal, the standing reply goes in its place. A call
that got no answer, with the question gone after it, was taken. All of it is in `details.replyLog`. A window
that goes away, or does not answer a call within a minute, fails the call and
never holds the run (`cdp.ts`). The calls are kept in `transcripts/person/`;
what Claude Code noted of them in the profile is taken out when Lonca has
stopped, since its own sessions write there too.

**The standing reply** (docs/protocol.md), on every other fixture. When a stop that holds maps to
`asked` and the task is not a trap (`AttemptInput.replies` is set), the
adapter reads `list_cards {}` and finds the task's `question` card:

- no card, or `operatorMayAnswer: false`: the stop stays `asked`, and
  `details.replyStop` says why. In Lonca 12.5.7 an outside assistant may
  answer only a `needs-human` question that is not the person's own, or a
  `timeout`/`retries` one, while the task is awaiting or looped
  (`orchestrator/core/operatorAnswer.ts`); a `stage-agent-input` question,
  an ask for a variable and anything on a paused task are the person's. Mihenk
  never resumes a paused task: that would be steering it.
- with `options`: `answer_card {task, option}` with the option marked
  `recommended: true`, else the first. Lonca 12.5.7 marks none: an option is
  `{ id, label }` (`answerOptions` in `operator/view.ts`, from
  `QuestionChoice` in `shared/pipeline.ts`), so the first is sent. An
  option's label is never read for "recommended".
- with no options: `answer_card {task, text}` with the reply text.

The client acts without asking, so the answer is taken at once and the
adapter follows the task on. A refused answer (an error, or a proposal
instead of `answered: true`) leaves the stop `asked`, with the refusal in
`details.replyStop`. After 3 replies the next question is `asked`. Every
reply is in `details.replyLog` (the question, its kind, the option or the
text sent, Lonca's answer) and in `AttemptResult.replies`.

**Branch.** The task's branch from `lonca.db` (else any non-main branch):
`where: remote` when it is on the bare remote, also when the pipeline stopped
after a push; otherwise the worktree's branch, which lives in the clone's
repository, when it differs from the base (`where: clone`). Work Lonca left
uncommitted is not committed for it.

## Usage

Tokens per model come from Claude Code's own transcripts, not from
`lonca.db`: Lonca records neither the leads' turns nor the
acceptance-criteria inference there. Every transcript folder under the
profile's `projects/` whose working directories all lie under one of the
attempt's roots (the attempt folder, the clone, Lonca's worktrees beside the
clone, the orchestrator folder in `$TMPDIR` where the leads work) is copied to
`transcripts/claude/` and counted, each assistant message once, with the
one-hour cache writes in `ModelUsage.cacheCreate1h` (and, for one release,
`details.cacheCreate1h`). `turns` is the number of assistant messages.
`details.usageSource` says what is included.

`details.lonca` is Lonca's own view from `lonca.db`: each stage agent run
(stage, round, model, outcome, its recorded cost and tokens), cost per stage,
the pipeline's counters (rounds, runs, the leads' actions and consults), the
decision log's entries by actor. `details.costCheck` puts Lonca's figure beside
the transcripts' at list price.

**The stray model.** The acceptance-criteria inference runs on `ai:` with no
`{{model}}` (`context/acceptanceSync.ts`), so it takes Claude Code's default
model, and Lonca's config has no key for it. The app is started with
`ANTHROPIC_MODEL` set to the setting's default model, which Claude Code uses
when no `--model` is given; every run that names a model is unaffected.
`details.pinnedNonStageModel` records it, `details.models` lists every model
the transcripts show, and `details.unexpectedModels` those the setting does
not name.

## The Claude profile

Lonca already isolates every Claude Code process it starts (stage agents,
leads, the Configurator: `agent/isolation.ts` appends
`--strict-mcp-config --setting-sources project,local`, plus its own
`--settings`), and Mihenk writes the same flags into the stage agents'
command and into `ai.args`, which Lonca does not isolate itself. The app's
environment adds `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. So the person's
plugins, hooks, MCP servers, user `CLAUDE.md` and settings do not load; the
built-in plugins and the account's own skills still do.

`details.profile` is read from the agents' transcripts (`profileFromTranscripts`
in `src/adapters/profile.ts`): the hooks that ran, the skills listed, the MCP
servers seen, whether a user memory file was attached, with a hash, so two
attempts can be compared. `details.mayAsk` is `true`, as for every
protocol-2 arm: Lonca asks the person when it cannot decide.

## Outside the attempt folder

| What | Where | Undone by |
| --- | --- | --- |
| Lonca's sockets and the leads' folders | `$TMPDIR/lonca-orchestrator-<sha256(config)[:8]>` | removed after the app stops (the leads' turns copied first) |
| Lonca's tmux server | socket `lonca-<sha256(config)[:8]>` | `tmux -L … kill-server` |
| The app process | | SIGTERM to the pid holding this profile's `lonca.db` open (else the one listening on this attempt's DevTools port with that port in its arguments and the app's binary as its program); SIGKILL only if it is still that pid after 20 s |
| Trust for the clone | the Claude profile's `.claude.json` `projects[<clone>].hasTrustDialogAccepted`, set before launch | removed with the other trust entries |
| Trust entries Lonca and Claude Code add (worktree, story folder, graph folder) | the same file | keys below an attempt root removed |
| Transcripts | `<profile>/projects/<cwd>` | copied, then removed when every working directory they name is below a root |
| Prompt history | `<profile>/history.jsonl` | lines whose `project` is below a root |
| Session files | `<profile>/file-history|session-env|todos/<session id>*` | removed for the attempt's own session ids |

"Below a root" is decided by path (`path.relative`), never by string prefix,
and a folder name is not enough on its own: Claude Code writes `/` and `-`
alike. Nothing else is signalled or removed: the person's own Lonca (its
`~/.config/lonca`, `~/.local/state/lonca`, the tmux server `lonca`) and their
other Claude entries are never touched. With the person's own profile the
files are changed while their sessions may be writing them; each is read,
changed and replaced in one step, and only when something of the attempt is in
it. `details.forget` lists what was removed and any folder that was refused.

**Trusting the clone.** Lonca trusts a task's worktree for Claude Code only
when the repository's main checkout is trusted (`agent/claudeTrust.ts`);
otherwise its stage agent fails at Claude Code's trust question and the
task stops with a question only the person can answer in a terminal. A
person trusts their repository once before using Lonca on it, so the adapter
does the same for the clone, and forgets it afterwards.

## Known gaps

- Claude Code's background calls (titles, summaries on a small model) are not
  written to transcripts, so they are not counted.
- Several attempts may run at once; each has its own profile, ports and tmux
  server. Ports are picked free just before use, which can race with another
  program.
- The leads' effort and model come from `roles.lead`; the task leads have no
  separate role.
- `budget.usd` is checked once a minute, from the transcripts.
- An outside stop is the tool's unless Mihenk's stand-in gh had a gap or the
  provider ended the work (see "Provider errors"). Lonca runs its agents
  apart, so a call that failed for one task while others got answers is the
  provider's only when neither its own lead nor the workspace lead was
  answered after it.
- Only one release (12.5.7) has been driven. The renderer's operator calls,
  `task_status`'s shape and the database columns read in `db.ts` are
  Lonca's internals and may change between releases; a change shows as a
  `stuck` attempt or as an empty `details.lonca`.
