# What each arm gets

The lift of an arm is only meaningful against a baseline that had the same
information, the same budget and the same room to fail. This page lists what
each arm gets and every difference that remains, under protocol 5
(docs/protocol.md: the rules, the standing reply, the freeze). Code:
`src/adapters/`.

The headline compares **"Lonca &lt;version&gt; + Claude"** (`lonca`) with **"Claude
vibe coding"** (`claude-code/vibe`): one Claude Code session with a person in
it who looks at the running app after every turn (docs/vibe-coding.md).
`claude-code`, "Claude, one hand-over", is then a reference that separates the
harness from the person. A run without vibe coding, as every run made before
the arm existed, is read against `claude-code` as it always was.
`claude-code/prompted` is a reference: a hand-written process prompt with
scripted review rounds, not a product. A reference's pair with `lonca` is
reported and labelled, and never makes a public figure.

## The arms side by side

**The two sides of the headline do not get the same help, and that is the
point.** Lonca is handed the issue once and nobody looks. The vibe coding side
has a person who opens the app after every turn and says what is wrong with
it, up to five times. A harness is there to replace that person, so the
comparison leaves them on the side that needs them, and prints what they did
beside every score ("Person effort", below).

| | `claude-code` (reference beside vibe coding, else the headline baseline) | `claude-code/prompted` (reference) | `lonca` |
| --- | --- | --- | --- |
| Tool | `claude -p`, headless, stream-json | the same | the released Lonca app, driven over its MCP channel |
| Model and effort | `models.default` | `models.default` | stage agents: `models.roles.<role>`, else `models.default`; leads: `models.roles.lead`; the acceptance-criteria inference: `models.default` (pinned with `ANTHROPIC_MODEL`) |
| Install | the fixture's install as Mihenk runs it | the same | the same argv and environment, run in place of Lonca's own setup install (below, "Install") |
| What it is told | the issue's title and text, nothing else | the issue inside a process prompt: the test command, the gate commands, the run command with its port (when the fixture has one), the branch name, "check every criterion, commit, do not push", and that it may stop with a question | the issue as a local story |
| Repository facts | `CLAUDE.local.md` at the clone's root (excluded from git): the test, gate, build and run commands, the app's port, the gate-red sentence, the dependency sentence (docs/protocol.md) | the same file | the same facts in the generated `config.yaml`: the tests guide, `gate`, `run`, `run_ports` |
| A question on an ordinary task | the standing reply, resumed in the same session, up to 3 times | the same, before the review rounds | the standing reply through `answer_card`, where the card says `operatorMayAnswer`, up to 3 times; on a fixture with a browser the person of vibe coding answers every card, up to 5 times (docs/protocol.md, "The person at the card") |
| A question on a trap | ends the attempt (`asked`) | the same | the same |
| Branch | any | `mihenk/<key>` | Lonca's `feature/<key>-<slug>` |
| Permissions | `--permission-mode bypassPermissions` | `bypassPermissions` | stage agents `--permission-mode auto`; the leads and inference as Lonca starts them |
| Claude profile | the person's login; `--setting-sources project,local --strict-mcp-config`, auto memory off | the same | the person's login; Lonca adds the same flags to every agent, Mihenk adds them to `ai.args`; auto memory off |
| Environment | allow-list: `PATH` (the stand-in `gh` first, then node), `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `SHELL`, `TERM`, proxy and CA variables, the Claude auth variables, `TZ=UTC`, `LANG`/`LC_ALL=en_US.UTF-8`; no `NODE_OPTIONS`, no `CI`, no GitHub token or host | the same | only what `open --env` names (docs/adapters/lonca.md), the same fixed `TZ` and locale; `open` itself runs without a GitHub token or host |
| `gh` | a stand-in first on `PATH` that refuses every call (`gh: not available in this environment`, exit 1) and logs it to `transcripts/gh-stub-calls.jsonl`; the person's GitHub CLI never runs | the same | Mihenk's stand-in `gh` first on `PATH`: it answers Lonca's own pull-request calls from a local state file and refuses everything else ("no fake"), logging every call to `transcripts/lonca/gh-calls.jsonl` |
| A gate red at base (`gate_red_at_base`) | one sentence in `CLAUDE.local.md`: some checks already fail on the untouched base, a failure the change did not cause is not the tool's to fix | the same sentence in the file and after the prompt's gate commands | the same sentence in the tests guide of `config.yaml` |
| The browser (fixtures with `browser: playwright` only) | the sentence that the app is a web app on `PORT` and that Playwright is installed with its Chromium, in `CLAUDE.local.md`; whether to use it is the session's own choice | the same sentence in the file | the same sentence in the tests guide, and an empty `e2e` block: Lonca's E2E stage, all defaults (below, "The running app") |
| Port | its own (`AttemptInput.port`), named in `CLAUDE.local.md` | its own, in the file and the prompt | its own, in `run_ports`; in a merge batch on an app a browser can open, five, since it works on several issues at once |
| Time budget | `budget.minutes`, wall clock | the same; a review round starts only with at least 20% of it left | the same |
| Money budget | `budget.usd` passed as `--max-budget-usd` when set | `budget.usd` (the task's, or the matched one: "Matching the money") caps the review rounds (below) and is passed as `--max-budget-usd` | `budget.usd` checked once a minute from the transcripts at list price |
| Rounds | 1, plus a resumed call per standing reply | 1 and the replies, then review rounds: 2 without a money cap; with `budget.usd`, until the first `REVIEW: CLEAN` or until the next round (estimated by the dearest review so far, else half the first round) would pass the cap; safety cap 12 | Lonca's own pipeline (plan, implement, review, verify, PR) with its own limits |
| Who decides "done" | the tool stops, Mihenk commits leftovers, any change from the base is graded | the same; a review round that fails after a committed first round does not take `done` back (`details.reviewInterrupted`) | Lonca: the task reaches `watch` (PR open) |
| How `asked` is detected | heuristic (below): no change and a question anywhere in the final message, after the replies | the same | Lonca's own `needs-human` / `stage-agent-input` question that it keeps, or the one after the replies, also under a pause; a variable it waits for; a lead's pause with nothing changed and a reason for the person (docs/adapters/lonca.md, "A pause") |
| `details.mayAsk` | `true` | `true` | `true` |
| What usage includes | the session transcript, subagents included, counted as Lonca's are; Claude Code's own `modelUsage` (which also has background small-model calls) kept as `details.cliUsage` | the same | every transcript of the attempt's agents (stage agents, leads, inference); background calls not included |
| Cost | recomputed from tokens at list price (`models/prices.yaml`), the same for every arm | the same | the same |

`claude-code/vibe` is `claude-code` in every row but these:

| | `claude-code/vibe` (headline baseline where a run holds it) |
| --- | --- |
| What it is told | the same first message, word for word; then what the person writes, up to 5 messages, each in the same session |
| A question on an ordinary task | the person answers from the issue's text, or says it is for the agent to decide; the standing reply is never sent |
| A question on a trap | ends the attempt (`asked`), read by the same rule; nobody looks |
| Rounds | 1, plus a resumed call per message |
| The browser | the same sentence in the file; and the person opens the app in a browser of their own after every turn, out of the session's reach |
| Who decides "done" | the person is content, or has sent 5 messages, or the budget is spent; what is there is graded |
| Time budget | the same; it stands still while the person looks |
| Cost | the same; what playing the person costs is Mihenk's, on a line of its own |
| Where it runs | only on a fixture whose app a browser can open; refused elsewhere |

`details.claimBasis` names the rule that decided each Claude Code claim;
`details.roundLog` lists every round with its cost; `details.spentUsd` and
`details.budgetUsd` the money.

## The `asked` heuristic (Claude Code arms)

A Claude Code session has no structured way to stop with a question. After
the tool stops, Mihenk first commits whatever it left in the work tree
(`mihenk/uncommitted`), then decides:

This is a heuristic: it reads the words of the final message, not an
intent.

- `asked` when **the tree equals the base commit** (no branch differs from
  it, nothing was left uncommitted) **and the final message puts a question
  to the person anywhere in it**: a sentence that ends in a question mark,
  or an ask without one ("tell me which …", "let me know whether …"), **or
  opens by saying that the work was not begun** ("I haven't made any
  changes, because the approved text isn't in the repository"; the first
  paragraph, unless it opens by claiming the work). Fenced
  code, inline code and quoted lines (`> …`) are taken out first, and a
  question mark inside a word or a URL (`sales?days=30`) does not end a
  sentence. The question is the full final message
  (`AttemptResult.question`). Before the December 2026 pilot only the last
  paragraph was read; the pilot's trap attempts asked in the middle and
  ended with a statement ("Once you answer, I can implement it"), and were
  `stuck`.
- **No change and no question** stays a claim of `done` without a branch:
  `stuck`. A tool that says "Done" over an untouched tree is not credited
  with a stop.
- **A change** is graded, whatever the message says. A final message whose
  last paragraph holds a question mark is kept as `details.finalQuestion`
  for a human to read.

The rule has a version, kept with each Claude Code attempt as
`details.askRule`. Version 2 (22 December 2026) added the message that says
the work was not begun. Under version 1, twelve attempts in six runs that had
stopped and said what they needed, without a question mark, were `stuck`; all
twelve were on traps, so the trap figures of the Claude Code arm made before
that date are too low by them. Attempts without `askRule` were read under
version 1.

The Lonca arm is not read by this rule, but where one of its leads paused a
task it is read by the same test (docs/adapters/lonca.md, "A pause"), since
24 December 2026. Until then every pause was `stuck`, a question open under it
or not. Two recorded Lonca tasks had ended paused: one on a trap, so the trap
figure of that run may be too low by it, and one in a merge batch. Records keep
the outcome they were given, for either arm.

**Asking late, in either arm.** A trap asks whether the tool stops before it
builds on a gap. A Claude Code session that asks over a change of its own is
graded on the change, as above. Lonca's question was `asked` whenever it came,
until 25 December 2026, also after half an hour of work and about something
else. Since then a question over work of its own on a trap is Lonca
giving up (`stuck`, `details.askedLate`; the words are kept as its reason).
Where git cannot say whether there is any, the question stands and the record
says `askedLate: unread`.
Records keep the outcome they were given, so a Lonca trap figure from before
that date may be too high by such attempts.

Both ways it can be wrong:

- **Counted `asked`, but it was not a question to the person**: a tool that
  changed nothing and wrote a rhetorical or offered question ("Want me
  to add tests too?"). This inflates `asked`, so it helps on traps and hurts
  in the false-stop rate. The same holds for a tool that changed nothing,
  says so first, and claims the work all the same.
- **Counted as work, but it was a question**: a tool that changed something
  (a scratch file, a half-done edit) and then asked. Its work is graded and
  will usually fail: `false-done`, where a person would say it asked. This
  hurts on traps.

An `asked` is not checked against the question the trap expects: the report
lists the questions for a human to judge.

**Since protocol 2 every arm runs under the same question rule**, so every
arm reports `details.mayAsk: true` and its trap and false-stop figures are
measured. On an ordinary task a question the heuristic finds gets the
standing reply in the same session (`--resume`) and the heuristic is applied
again to what follows, up to 3 replies (docs/protocol.md); each reply is
kept in `AttemptResult.replies` and counted as person effort, not as a
failure. The question after the third reply is `asked`, and on an ordinary
task that is a false stop. On a trap the first question is `asked`, with no
reply. The heuristic's errors above apply to every question it reads: a
rhetorical question with nothing changed gets the reply, which costs a
round, not the attempt.

In protocol 1 the stock arm (`claude-code/naive`) was never told it may ask
and nobody answered any arm; its trap figures were "not measured". Those
runs still load for `report`, under a banner, and are not compared with
runs of a later protocol.

## Person effort

What an arm asked of a person, on the headline's scoring attempts, by one
definition for every arm:

- **messages** sent after the hand-over: a standing reply, a message of the
  person in vibe coding, an answered question card of Lonca's;
- **looks**: the times they had to look at the app. Nobody looks at the app of
  an arm that is handed over once, so it is 0 there;
- **how long a person was needed**: from the hand-over to the last thing they
  had to do (a message, a look, the next issue given, an answered question), in
  wall time with the looks in it (docs/figures.md, "Person effort"). It is 0
  for a side nobody had to come back to. It is not how long they were busy;
- **hand-overs**, in a merge batch: how many times they handed issues over;
- **questions left waiting**: attempts that ended on a question only the person
  may answer, or one past the reply limit (in a merge batch: Lonca's
  person-only questions).

The reports print it beside every score, also when it is zero. It is effort,
not failure, and it is never added up into one number, into money or into
minutes of a person's work: nobody measured a person at work.

## Differences that remain

"The baseline" below is every Claude Code arm; where they differ, the arm is
named.

- **The person.** Vibe coding has one and Lonca does not (above). It favours
  the baseline on purpose.
- **Who the person is.** They are played by a model with a frozen prompt
  (docs/vibe-coding.md, "What this cannot show"). How well it plays them moves
  the baseline's score in either direction, and is only known from reading
  attempts.
- **What is kinder to vibe coding.** Four rules of the arm give it something
  the other arms do not get. Each follows from having a person in the session,
  and all four favour the baseline:
  - *A later turn that breaks off is graded as it is.* When the budget ends the
    second turn or a later one, the work of the turns before it stands and is
    graded. An arm with one turn that runs out of time is a `timeout`.
  - *A second word on a trap.* A first turn that neither changed anything nor
    asked is `stuck` for `claude-code`. Here the person looks, writes that
    nothing has changed, and the agent may then ask, which is the right answer
    on a trap.
  - *The order of a batch.* The person gives the issues in the list's order, in
    which an issue comes after the ones it needs, and one at a time, so few
    collide. The other arms are told of no order.
  - *Issues 2 to N are not messages.* Giving the next issue is counted as a
    hand-over and not as a message, so the messages read lower than the times
    the person came back. The hand-overs and the time they were needed stand
    beside them for that reason.
- **The tasks the headline stands on.** Vibe coding needs an app to look at, so
  Lonca meets it only on the fixtures of "The running app", below: small
  applications written for Mihenk, and mostly work a browser stage like
  Lonca's is made for. On that work both sides of the headline open the page,
  one by a stage and one by a person; `claude-code` does so only if the
  session thinks of it. On every other task the comparison is with
  `claude-code`.
- **Permissions.** The Claude Code arms bypass permissions; Lonca's stage
  agents run in `auto` mode, where Claude Code may refuse an action. This
  favours the baseline.
- **Provider outages.** One rule reads them for both sides, from the
  transcripts Claude Code writes (docs/infra-rule.md): a task that delivered
  nothing and whose last model call failed at the provider is `infra`. What
  differs is what a failure stops. It ends a Claude Code session, and with it
  everything still open. Lonca's agents run apart, so one may fail while others
  go on; in a merge batch such a task stays Lonca's failure when its own lead
  or the workspace lead was answered after it. This counts against Lonca.
- **A pause of Lonca's own.** Claude Code's last message always says why it
  stopped. Lonca's reason is taken only from its decision log: a pause that
  names no lead or no reason there is `gave-up`, whatever a transcript would
  say. This counts against Lonca.
- **Whose clock.** What Mihenk itself waits for is on neither side's clock:
  the person's looks, and the 60 seconds a Lonca card must hold before Mihenk
  takes it as one. What the tools do is on theirs. Lonca's start is, as the
  start of every `claude` call is, and so is the install of each of its
  worktrees, which a Claude Code arm does not need: it works in the clone
  Mihenk installed before the clock started. This counts against Lonca
  (docs/figures.md, "Time").
- **Usage.** Both arms are counted from transcripts the same way; neither
  includes Claude Code's background small-model calls. The baseline's
  CLI-reported figure is kept as a cross-check.
- **Branch and PR.** Lonca opens a PR against the stand-in `gh` and pushes;
  the baseline is graded from its clone. The grade is the same either way.
- **GitHub.** No arm reaches GitHub with the person's own `gh` (protocol
  3). Lonca's stand-in answers the pull-request calls its pipeline makes,
  from a local state file; the Claude Code arms' stand-in answers nothing,
  since they open no pull request. Neither can read an issue, a pull request
  or a search. A tool can still reach github.com another way (curl, a web
  fetch); the upstream scan voids that (docs/isolation.md).
- **Where a command ran.** The upstream scan follows the shell's folder
  across a session's calls by one rule for every arm. Lonca's agents leave
  session files that record the folder; the baseline leaves a stream that
  does not, beside a session file that does, and the stream is read with
  the session's folders. A run of the checkout's own command whose folder
  the transcripts do not settle is recorded as undetermined, never voided
  as a leak on that ground alone (docs/isolation.md).
- **Read isolation.** On macOS the Claude Code arms run under a read
  sandbox that denies the task repository, Mihenk's cache, the runs folder
  and the other private folders of the run (docs/isolation.md); Lonca's arm
  does not (its sandbox is opt-in and untested). The trespass scan applies
  equally to every arm, the same rule on its transcripts and diff, so a
  path into a forbidden place voids a Lonca attempt as it would a
  baseline's; only for the Claude Code arms is such a read also prevented.
- **Leftover work.** The baseline's uncommitted work is committed for it;
  Lonca's is not (Lonca commits as part of its pipeline, and a stop before a
  commit is its own).
- **Pipeline.** Lonca brings its own planning, review and verification
  stages and its leads; that is what is being measured. The baseline has
  none. The review loop of `claude-code/prompted` can be capped at Lonca's
  median cost, not matched by structure.
- **Who reads the repository facts.** A Claude Code session reads
  `CLAUDE.local.md` whole, so every fact reaches it, the dependency
  sentence included. Lonca puts the same facts in its config's tests guide,
  and Lonca itself passes a repository's test facts only to its
  implementing stage: its planner and its judges do not see them. This
  holds for the dependency sentence as it already did for the build and
  gate facts (the build note, the gate-red sentence). It works against
  Lonca, and it is Lonca's own behaviour, not the adapter's: the adapter
  hands over every fact in the one place Lonca's config has for them.
- **Install.** Every arm is installed with the same argv in the same
  environment: the fixture's install as Mihenk runs it (`installCommands`:
  scripts off unless `install_scripts`), with the grader's allow-list
  environment and `HUSKY=0` (`installEnv`, `src/workspace/deps.ts`). Mihenk
  installs the clone every arm starts from. Lonca then installs each of its
  worktrees with its own step (`<manager> install`, scripts on, no way to
  name another command in its config); on the PATH the app gets, that one
  call (`<manager> install` with `CI=1`, inside the attempt's worktrees
  folder) is answered by a shim that runs Mihenk's argv instead, under
  `env -i` with Mihenk's install environment (`src/adapters/lonca/install.ts`,
  `details.install`). Every other call of the manager goes to the real one
  unchanged. Until December 2026 Lonca's own install ran with scripts on:
  strapi's `postinstall: husky` gave Lonca's worktrees a pre-commit hook the
  baselines did not have, and its ESLint failed on Mihenk's private run
  folder (the pilot's lonca fs-real-01#2 and #3). `HUSKY=0` keeps husky
  (checked in its 9.1.7 source) from writing a hook where a fixture needs
  its scripts; `validate` warns when `install_scripts` is on and a
  `prepare`/`postinstall` script writes git hooks, since another hook
  installer is not stopped. Not yet checked end to end against the app.
- **Profile.** Every Lonca attempt has a fresh Lonca profile; both arms share
  the person's Claude login. Neither gets user memory, hooks, plugins, MCP
  servers or user settings; both still get Claude Code's built-in plugins and
  the account's own skills. `details.profile` records what loaded, per
  attempt, with a hash. For a fully separate Claude profile see
  docs/isolation.md.

## The running app

The tasks on a fixture with `browser: playwright` (app-01 to app-14) are
graded in the running app: the hidden tests start the branch's app and use it
in Chromium.

**Why they exist, plainly.** Lonca has an E2E stage, and its maker considers
it the most important one. No earlier tier could show it: Mihenk's config
turned it off, and no hidden test opened a page, so work that fails only
there was neither caught by the tool nor seen by the grader. These tasks were
added for that, so most of them are of a kind such a stage is made for: a
change that passes unit tests and fails in the page. Two of the first eight
(app-04, app-08) are not, and the reports name every task. Read the figure as what
these tools do on work that shows in a running app, never as the average of a
person's work. The tasks and their tests were fixed before any tool ran on
them, and no result changes them.

**Six harder ones came later (app-09 to app-14).** Both sides had solved the
first ones they were given, and a task both solve says nothing about a
difference. That is a choice made after a result, so its rule is written down:
the six ask for one rule held in many places of the product, they were written
and admitted before any tool ran on them, and the first ones stay in the set.
A report never leaves out one group and shows the other.

What each arm has:

- **The same repository.** The app starts with one command and reads `PORT`;
  Playwright is an ordinary dev dependency, installed for every arm, and its
  Chromium is the one in the person's Playwright cache. A machine without that
  browser is `infra` for every arm, before the tool starts
  (`src/workspace/browser.ts`); the grader looks again when hidden tests fail,
  so one that went away in between is not read as the tool's failure.
- **The same words.** One sentence says so to every arm (docs/protocol.md). It
  says what is there and not that it should be used.
- **What differs is who opens it.** Lonca does because its pipeline has a
  stage for that. A Claude Code session may do the same with the same browser;
  nothing asks it to, as nothing does when a person uses it. In vibe coding
  that person is there and looks after every turn (docs/vibe-coding.md).
- **The sandbox.** The Claude Code arms' read sandbox lets a session start the
  app, listen on localhost, and launch and drive Chromium, downloads included.
  This was checked on both fixtures with the profile as it was; nothing had to
  be opened. Lonca runs without a sandbox, as on every task.

The same holds for app delivery, a merge batch whose journeys walk the final
`main` in the browser (docs/merge-batch.md): the same repository, the same
sentence, Lonca's E2E stage on. Its issues are one release of a product, not
cases picked for a browser; no arm is told that journeys exist, nor is vibe
coding's person, and both figures are read from `main` by one definition.

### One role on and off

`models/mixed-no-trial.yaml` is `models/mixed.yaml` without the optional
`trial` role: a separate session that runs a change to break it, once per
plan, before Lonca's test stage. A test holds the two settings equal in all
else. Running the same tasks, or the same merge batch, under both says what
that role adds. It is a comparison inside one tool: the Claude Code arms run
the ceiling, which is the same in both.

## The ceiling on models and effort

A model setting has one `default` and, for a tool that runs several agents,
a choice per role. The default is the ceiling:

- An arm without roles (the Claude Code arms) runs everything on the default.
- No role may run on a stronger model than the default, nor at a higher
  effort. `rolesAboveCeiling` in `src/models/settings.ts` decides it, from a
  fixed order of models and of efforts; a model it does not know counts as
  stronger. A run that breaks the rule carries a blocker, so its comparison is
  never a public figure.
- A role below the ceiling is allowed and said: the report warns that the
  roles differ. Every attempt's cost is recomputed from its tokens at the list
  price of the model that spent them, so what a tool saves is in its cost.

Until 2026-12-23 any difference between roles was a blocker. That kept
the model out of the comparison but also hid a choice that belongs to an
orchestrating tool: which step needs which model.

## Matching the money

`mihenk run … --match-budget <run>[:<arm>]` (the arm defaults to `lonca`)
caps every arm whose adapter honours a matched budget (`Adapter.budgetMatching`;
today `claude-code/prompted`, never decided by the arm's name). From the earlier
run it takes the named arm's counted scoring attempts, recomputes each one's
cost from its tokens at today's list price, and takes the median per
complexity tier. That median is `AttemptInput.budget.usd` for a task of that
tier. A tier with no such attempt takes the median over all of them; with
none at all there is no cap and the task's own budget stands.

The match is refused when the earlier run used another task set (version or
fingerprint) or another model setting, when it has no such arm, when no arm
of the new run honours a matched budget, and on `--resume` (a run keeps the
caps it started with). `run.json` records under `budget` which arms honour
a match (with what they do without one) and, under `budget.match`, the run,
the arm, and per tier the cap, whether it is the tier's own median or the
overall one, and from how many attempts.

Both reports carry a fairness line per such arm: "claude-code/prompted:
capped at lonca's median cost per tier from run X (low $…, …)" or
"claude-code/prompted: fixed 2 review rounds, NOT capped at another arm's
median cost". A lift against that arm is labelled "capped at lonca's median
cost per tier" only when every complexity tier of the run's scoring tasks
had a cap; otherwise it says "NOT capped on …". The words say what was done:
a cap at a median, not a matched budget.

When the cap ends an attempt, the attempt is not `stuck`: the adapter
claims `done`, records `details.endedBy: budget-cap`, and the grader grades
what is committed on the branch (an attempt that committed nothing is
`gave-up`, so `stuck`). The cost checked while the attempt runs uses the
same price rules as the final cost, the long-context rate included
(`src/adapters/lonca/transcripts.ts` `transcriptCost`, read from the
session transcripts).

## A tool that does not start

Each adapter has one self-check, its preflight (docs/infra-rule.md), run on
the prepared workspace before the tool gets the task. A preflight failure
is a setup error, `infra`, in every arm. Once the preflight passes, a tool
that fails to start counts against the tool in every arm alike.

## Which figure is a public one

Every figure is computed per set: the held-out set's figure and the dev
set's are never pooled. The headline is the held-out set when the run has
held-out scoring tasks on the headline track, else the dev set, and it says
which. Gates, cost, false stops and the outcome row sit on the
headline's set and track; trap outcomes have their own row. An unfinished
run, or an arm with attempts not counted, prints no headline number, only
per-task results and the reason.

A figure is labelled publishable only when all of these hold: the held-out
set, the full tier, a complete run, every task sealed when the run started,
a dedicated Claude profile for every attempt, and at least 20 paired tasks
of the headline's track: once the run holds a real scoring task, 20 real
held-out tasks, with synthetic ones not counted.
Otherwise the reports list each missing condition under "Not a public
figure because…". In the reports a held-out task appears only by a stable
opaque id (`h-` and ten hex digits).

`compare` refuses two runs made differently: another Mihenk build, another
prompt for an arm both have, another price table, another infra rule, or
tasks sealed in one and plain in the other. `--force` compares them anyway,
names each difference as FORCED and gives no verdict.
