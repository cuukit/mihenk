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
   leads on, autonomy `autopilot`, load control off; `state/config-agent.json`
   says the profile is configured for the app's version, so the Configurator
   does not start.
2. **The story.** The issue becomes `issues/local/MH-1/MH-1.md`: the bullets
   under an "Acceptance criteria" heading become the author's criteria
   (`e2e: false`), the rest is the story's text.
3. **Launch.** `open -n -g -a <app> --env … --args --remote-debugging-port=<free port> --use-mock-keychain`,
   hidden (`LONCA_E2E_HIDDEN=1` with an absolute `LONCA_E2E_TMP`). Not the
   binary as a child of Mihenk: Lonca's seat check would then refuse the MCP
   client as started from the app itself. The app's environment is only what
   `--env` names: the profile, `SHELL` set to a wrapper that answers Lonca's
   `$SHELL -ilc` PATH probe with a PATH whose first entry is the stand-in
   `gh`, a git config of its own, `TMPDIR`, `ANTHROPIC_MODEL` (below) and
   `CLAUDE_CONFIG_DIR` for a dedicated profile.
4. **Client.** Over DevTools, in the renderer: `operator.setEnabled`,
   `operator.addClient {grant: steer}`, `operator.updateClient {actWithoutAsking: true}`.
   The client then runs Lonca's launcher (`state/operator/lonca-operator`)
   as a stdio MCP server.
5. **Hand-off and follow.** `hand_off {issueKey: MH-1, queryLabel: Open, source: local}`,
   then `wait_for_events` (long poll, 20 s) and `task_status` in a loop.
   Each stage or round change goes to `onProgress`. Nobody answers a card.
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
| `repos[0].gate.commands` | `fixture.gate` (after the install commands, see below), 15 min each |
| `repos[0].tests` | `match`: the leading words of `fixture.test` (`^node\s+--test(\s\|$)`); `forbidden`: none; `guide`: the test and gate commands |
| `repos[0].run`, `run_ports` | `fixture.run.command` as a shell line, `PORT` from a pool of one free port; only when the fixture has `run` |
| `agents` | `claude-stage` (terminal stage agents) and `claude-lead` (the leads) |
| `ai` | `claude -p {{model}} {{readDirs}} {{tools}} --output-format stream-json --verbose` |
| `orchestration.stage_agents.*` | model and effort from `models.roles.<role>`, else `models.default` |
| `orchestration.workspace_lead` | `claude-lead`, `models.roles.lead`, transport `cli`; the task leads take the same |
| `orchestration.concurrency` | 1 |

No `e2e` block: fixtures carry no E2E routine, so Lonca has no E2E stage.

**Dependencies.** Lonca works in git worktrees, where `node_modules` does not
exist. It has no configurable install command: its setup runs
`<manager> install` for the lockfile it finds (npm without one,
`setup/install.ts`), and `.worktreeinclude` never copies `node_modules`. So a
fixture whose install is a plain `npm|pnpm|yarn|bun install|i|ci` is served
by Lonca's own step. Any other install command is the least-bad supported
route: it runs first in the gate, and the tests guide tells the implementer
to run it. `details.config.install` says which route a fixture took.

## Outcome claims

| Lonca | Claim |
| --- | --- |
| stage `watch` (PR open in the stand-in gh) or `done` | `done` |
| question `needs-human`, `stage-agent-input` | `asked`, with the question's text (and the lead's summary) |
| paused for a variable (`pause.by: variables`) | `asked` |
| question `loop`, `retries`, `timeout`, `e2e-unverified` | `gave-up` |
| another pause, status `done` before a PR | `gave-up` |
| question `environment`, `base-sync`, `remote-branch`, `pr-closed` | `error` with the question's text and evidence: the infra rule decides by its text (a provider signature is `infra`, anything else `stuck`) |
| question `dependency-ended`, `dependency-cycle`, `bases-conflict` | `error` (an attempt has one task; these are the harness's) |
| a kind not in this table | `error` naming it, so a new kind is seen |
| the budget's minutes ran out (or `budget.usd`, by the transcripts at list price) | `timeout` |
| `signal` aborted | `error: aborted` |
| launch, DevTools, MCP or hand-off failed | the adapter throws: `infra` |

A stop counts only while the question waits for the person: `consulting`
(the leads hold it) is still running, and a stop must hold for 60 s with no
new event before it is final (5 s with the leads off), since the leads may
still take it up.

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
one-hour cache writes in `details.cacheCreate1h`. `turns` is the number of
assistant messages.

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
- Only one release (12.5.7) has been driven. The renderer's operator calls,
  `task_status`'s shape and the database columns read in `db.ts` are
  Lonca's internals and may change between releases; a change shows as an
  `infra` attempt, or as an empty `details.lonca`.
