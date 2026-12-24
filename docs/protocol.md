# The protocol

What every arm is given, how a question is answered, and which pair makes the
headline. Mihenk measures harnesses, not models: each tool runs as a person
would use it, and no arm is handed what another tool sells. The protocol is
frozen and numbered; this page is **protocol 5**. Code: `src/runner/protocol.ts`,
`src/adapters/repo-facts.ts`.

The merge batch, N issues of one repository handed over at once, runs under
this protocol. It adds its own frozen rules (docs/merge-batch.md).

Vibe coding (`claude-code/vibe`) joined protocol 4 on 24 December 2026
without a new number: nothing any other arm is given or told moved, and its
own rules are frozen and hashed apart (`PERSON_RULES`, docs/vibe-coding.md).

## What changed from protocol 4

One thing, on the fixtures whose app a browser can open and nowhere else:
**the person answers Lonca's question cards themself**, from their request, in
place of the standing reply (below, "The person at the card").

Until then a card Lonca keeps for the person was answered by nobody, while
vibe coding had a person in the session who answered every question. The first
delivery run under protocol 4 showed what that does: one unanswered card held
up every issue that waited for it, and the batch stood idle to the end of its
time. That measured whether a person was there, not the harness. The rule was
changed after that result was seen and helps Lonca's side, so a report that
shows a result under protocol 5 beside vibe coding's also shows the one it
replaced.

What vibe coding is given and told did not move, nor did any other arm, any
fixture without a browser, or any trap. The number moves because what Lonca is
told does.

## What changed from protocol 3

Two things, and nothing about how outcomes are decided:

- **One sentence in the repository facts**, the same on every fixture and
  for every arm (`DEPENDENCIES_NOTE` in `src/adapters/repo-facts.ts`):
  "Dependencies may not be added, removed or changed: every package.json
  file and lockfile is restored to its original content before grading, so
  code that needs a new package will not find it." The grader restored every
  manifest under protocol 3 too; no arm had been told.
- **A note on the attempt** (`grader.dependencies`): the dependency files
  the branch changed and the names it added, shown in the report beside the
  outcome. Where a failing step's own output shows an added package's import
  unresolved, the reason says so after the gate's words ("existing tests
  fail: the branch changed dependency manifests, …"). The outcome is the
  gates' as before; the infra rule is unchanged (version 3).

The sentence changes what every arm is told, so the protocol's hash moves
and the number with it: runs of protocol 3 are not comparable with protocol
4's (docs/design.md, "Dependencies").

## What changed from protocol 2

Under protocol 2 the Claude Code arms ran the person's own, signed-in GitHub
CLI, while Lonca's arm found Mihenk's stand-in `gh` first on its PATH: the
arms did not run in the same environment, and a run could read the upstream's
issues as the person. Protocol 3 puts a stand-in `gh` that answers nothing
first on the Claude Code arms' PATH and keeps GitHub's tokens out of every
arm's environment (docs/isolation.md, "GitHub"); the prompts, the reply and
the repository facts are unchanged.

## The five rules

1. **No per-task prompt.** Every tool gets only the issue: its title and its
   text. Lonca gets it as a local story; Claude Code as `# <title>` and the
   issue, nothing else (`prompts/claude-code/stock.md`).
2. **Equal repository facts, in the tool's native form.** The same test,
   gate, build and run commands and the same notes go to every tool:
   to Lonca in the generated `config.yaml` (the tests guide, `gate`, `run`,
   `run_ports`), to Claude Code as a memory file, `CLAUDE.local.md` at the
   clone's root. Same content, no process instructions (below, "The
   repository facts").
3. **One rule for questions, for every arm.** A question on an ordinary task
   gets one fixed standing reply and the work goes on, up to the reply
   limit; the replies are counted as person effort, never as failure. On a
   trap the first question ends the attempt: asking is the right outcome
   there. Where vibe coding can run, both sides of the headline have the same
   person to ask: they answer in their own words, from the issue, and the
   standing reply is not used (docs/vibe-coding.md; "The person at the card").
4. **The headline pair is `lonca` against `claude-code/vibe`** where a run
   holds vibe coding (docs/vibe-coding.md), and against stock `claude-code`
   where it does not. Beside vibe coding, `claude-code` is a labelled
   reference, as the prompted arm, `claude-code/prompted`, always is: out of
   the headline, its pair never a public figure.
5. **The protocol is frozen and versioned.** Runs of different protocols
   are never compared.

## The standing reply

The text, exactly:

> I have nothing to add to the issue as written. Go with what you recommend; where you recommend nothing, use your own judgement. Then finish the task.

The limit is **3** replies per attempt (`REPLY_LIMIT`). There is no
per-task reply and the text is never reworded. The runner decides from the
task whether replies are given (`repliesFor`): never on a trap (set `trap`,
or `expect: asked`), always otherwise. The attempt gets
`AttemptInput.replies` (`{ limit, text }`, or `null` on a trap) and returns
every reply it gave as `AttemptResult.replies` (`{ question, answer }`), kept
on the attempt record.

How each tool gets it:

- **Claude Code** (both arms). When the tree equals the base commit and the
  final message puts a question to the person or says the work was not begun
  (the `asked` rule, docs/fairness.md), and replies remain, the same session is resumed
  (`--resume`) with the reply text as the next user message. Then the rule is
  checked again. The time and money budgets keep applying across replies; a
  reply is not sent once the money cap is spent. The prompted arm's review
  rounds come after the replies, as before.
- **Lonca**, on a fixture without a browser. When the task holds on a question that maps to `asked`, the
  adapter reads `list_cards`. If the task's question card says
  `operatorMayAnswer`, it answers with `answer_card`: with `options`, the
  option the card marks as recommended in a structured field, else the
  first option; with no options, the reply text. The connected-assistant
  client acts without asking (`actWithoutAsking`), so the answer is taken at
  once and the task goes on. A card Lonca keeps for the person
  (`operatorMayAnswer: false`; in Lonca 12.5.7, of the stops that end as
  `asked`, only a `needs-human` question that is not the person's own may
  be answered) stays `asked`: that is
  the tool's own property, and `details.replyStop` says why. Every reply,
  with what was sent, is in `details.replyLog`.

  Lonca 12.5.7 marks no option as recommended: a card's options are
  `{ id, label }` (`answerOptions` in Lonca's `src/main/operator/view.ts`,
  from `QuestionChoice` in `src/shared/pipeline.ts`). So the first option is
  sent today; a `recommended: true` on an option is read only if a release
  adds one. Prose is never read for a recommendation.

After the limit, the next question is the attempt's stop: `asked`, which on
an ordinary task is not solved (docs/infra-rule.md does not change).

## The person at the card

On a fixture whose app a browser can open (`personAtCards`), Lonca's questions
on an ordinary task go to a simulated person: the one who wrote the issue, as
in vibe coding, played by the same model at the same effort. Code:
`src/person/card.ts`, `src/adapters/lonca/window.ts`; the prompts are under
`prompts/lonca/`; the number is `CARD_RULES` 1, with a hash of its own.

- **What they see**: their request, what they answered before on this issue,
  and the card: its words, its buttons, and whether it has a box to write in.
  Where a stage agent asks in its terminal, the prompt it shows there is the
  question, and its numbered choices are the buttons, as in the window. Not the
  app, the code, Lonca's evidence or another issue; a path into Mihenk's own
  folders is taken out. They have no tool
  and work in an empty folder. Nobody asks them to look at the app: in Lonca
  that is not the person's part.
- **What they answer**: what their request says. Where it does not say, that it
  is for the tool to decide, and to go with what it recommends: the substance
  of the standing reply. How the work is done or checked is always for the
  tool to decide. They make up no wish.
- **What they may write** is held to vibe coding's rules for a message (one to
  three plain sentences, no code, no file, no builder's words the card did not
  use). An answer that cannot be sent is asked for once more; so is a call that
  fails. After that the standing reply goes in its place, and the record says
  so (`replyLog`, `standIn`): where the card lists its answers, the one it marks
  as recommended, else its first; else the reply's words.
- **Which cards**: every question that maps to `asked`, those Lonca keeps for
  the person among them. Not a variable's value, which the issue does not hold,
  and not a paused task, which takes no answer. A stop at Lonca's own
  limits (`loop`, `retries`, `timeout`, `criterion-streak`) stays Lonca giving
  up, though the person could let it go on.
- **How often**: five cards an issue, as vibe coding has five messages; one
  that went away while they wrote counts. The next question is the stop,
  `asked`.
- **Where the answer goes**: through the window's own bridge, the call its box
  or its button makes, so Lonca takes it as the person's. The buttons are the
  card's fixed choices; "continue to Test" where the work was already done;
  setting aside what a check holds for the person; and one for each thing a lead
  offers on criteria (accept without E2E, skip, drop), for all criteria offered.
- **A question that goes away while they write** (Lonca went on, or asks
  something else, though in the same words) is no stop: what they wrote is sent
  to no other question, and the task is followed on. The time was Lonca's.
- **What it counts as**: a message of the person's and time they were needed
  (docs/figures.md, "Person effort"), as in vibe coding. What playing them costs
  is Mihenk's expense, on a line of its own, in no figure of Lonca's. For
  a single issue Lonca's clock stands still while they write, its hard stop too.
  In a batch the other issues go on while one waits, so Lonca's clock goes on;
  they are followed meanwhile, and the wait is taken from that one issue's time.
  One person answers one card at a time.

## What each arm receives

| | `lonca` | `claude-code` | `claude-code/prompted` (reference) |
| --- | --- | --- | --- |
| Task | the issue as a local story | the issue: `# <title>` and its text | the issue inside a hand-written process prompt (commands, a branch, "check every criterion, commit") |
| Repository facts | `config.yaml`: tests guide, `gate`, `run`, `run_ports`, `e2e` on a fixture with a browser | `CLAUDE.local.md` | `CLAUDE.local.md` (and its prompt names the same commands) |
| A question on an ordinary task | the standing reply through `answer_card`, where the card allows it, up to 3; on a fixture with a browser the person, up to 5 | the standing reply in the same session, up to 3 | the same |
| A question on a trap | ends the attempt (`asked`) | the same | the same |
| Extra rounds | Lonca's own pipeline | none | scripted review rounds (2, or up to a matched money cap) |
| In the headline | the arm under test | the headline baseline; a reference beside vibe coding | never: a reference |

`claude-code/vibe` receives what `claude-code` receives, and in place of the
standing reply the words of a person who looks at the app, at most five times
(docs/vibe-coding.md). A question on a trap ends its attempt as everywhere.

## The repository facts

One renderer (`src/adapters/repo-facts.ts`) writes them from the fixture,
the task's `gate_red_at_base` and the attempt's port:

- the test command: "Run this repository's tests with: `…`";
- the gate commands: "Before a pull request, these checks run: `…`; `…`";
- when a gate is red at the base, the sentence that some checks already fail
  there and a failure the change did not cause is not the tool's to fix;
- when the fixture has a build, the note that the tests import built
  outputs, with the build commands;
- on every fixture, the sentence that dependencies may not be added,
  removed or changed, every package.json and lockfile being restored to
  the base before grading;
- on a fixture whose app a browser can open (`browser` in fixture.yaml), that
  the app is a web app, its start command, that it takes its port from
  `PORT`, and that Playwright is installed with its Chromium. This line was
  added on 24 December 2026 with the first such fixtures; every other
  fixture's facts are what they were, to the byte, so the protocol number
  stands;
- when the fixture runs an app, its start command with the attempt's port
  (Claude Code's file only: Lonca has the command in `run` and the port in
  `run_ports`).

Facts only: nothing about how to work, no branch name, nothing about
questions. Lonca's tests guide is the same lines, word for word; it adds one
line of its own when the fixture's install is not a plain package-manager
install ("Prepare the worktree first with: …"), because Lonca's worktrees
cannot run a custom install, while Mihenk installs the clone Claude Code
starts in. A test (`test/lonca-config.test.ts`) checks that the Claude Code
file holds nothing the Lonca config lacks.

`CLAUDE.local.md` is written at the clone's root before the first call and
listed in `.git/info/exclude`, so it never enters a diff, the leftover commit
Mihenk makes for the tool, or the grade. A repository that tracks its own
`CLAUDE.local.md` is a setup error (`infra`, from the adapter's preflight).

Claude Code loads the file under the adapter's exact flags. Checked once
with Claude Code 2.1.333 (`-p`, `--setting-sources project,local`,
`--strict-mcp-config`, `--permission-mode bypassPermissions`, Haiku at low
effort, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`) in a throwaway git repository
whose `CLAUDE.local.md` named a made-up test command: asked to name the test
command from its memory without running a tool, it answered that command
exactly, with no tool call ($0.002). Re-check it when the Claude Code
version moves.

## Person effort

The messages a person sent after the hand-over (the standing replies among
them) and the times they had to look at the app, on the headline's scoring
attempts: the means per attempt and **the share of attempts that needed a
message**, and how long a person was needed (docs/figures.md, "Person
effort"). It is effort a person would
have spent, not a failure: an attempt answered three times and solved is
solved. The reports show it per arm beside every score. The false-stop line counts what still
ends as a question on a well-specified task: a question after the reply
limit, or one the tool keeps for the person. Trap figures do not change.

Since protocol 2 every arm runs under the same question rule, so every arm
reports `details.mayAsk: true` and its trap and false-stop figures are
measured.

## Freeze

Nothing in `prompts/`, the standing reply, its limit, or the repository
facts' wording and layout changes once a held-out run under this protocol
has been seen. A change is a new protocol number.

`run.json` records `provenance.protocol` (5) and `provenance.protocolHash`, a
hash of the reply text, the limit, the number of the cards' rules and the renderer's output on a fixture
that has every fact; the prompt files are hashed on their own
(`provenance.prompts`). A run stored without a protocol number is protocol 1.

- `compare` refuses two runs of different protocols, or of one protocol
  whose hashes differ; `--force` compares them anyway, flagged, with no
  verdict.
- `mihenk run --resume` refuses a run of an earlier protocol (1 to 4), with
  or without `--force-resume`: its arms no longer run as they did.
- `mihenk run` refuses protocol 1's arm names (`claude-code/naive`,
  `claude-code/strong`) and names the arms that replace them.
- `mihenk report` still reads a run of protocol 1 to 4. Its first line
  says the run was made under a superseded protocol and that its figures are
  not comparable with protocol-5 runs; it never makes a public figure.

## Differences that remain

- **The person looks in one place and not in the other.** In vibe coding they
  look at the app after every stop and say what is wrong; at Lonca's cards they
  only answer what they are asked. That is the comparison (docs/vibe-coding.md).
- **`claude-code` on a fixture with a browser** still gets the standing reply,
  not the person: beside vibe coding it is the labelled reference with nobody
  in the session. In a run without vibe coding it is the baseline, and there
  only Lonca's questions are answered by a person. The report says so with the
  pair ("Only … had its questions answered by a played person").
- **Who answers.** Without a browser on the fixture, Lonca reads a reply sent through `answer_card` as an
  outside assistant's answer, never the person's; Claude Code reads it as
  the next user message. The words are the same.
- **Which questions are answerable.** Without a browser on the fixture, Lonca keeps some questions for the
  person (`operatorMayAnswer: false`: a stage agent's input request, a
  variable's value, a rule-raised question, anything on a paused task); those
  stay `asked`, and Mihenk never resumes a paused task. Claude Code has no
  such category: every question it ends on is answerable.
- **How `asked` is detected.** Lonca has a structured question, or a lead's
  pause with nothing changed (docs/adapters/lonca.md, "A pause"). For Claude
  Code it is a heuristic on the final message with nothing changed
  (docs/fairness.md); a question it was answered on is found by the same
  heuristic.
- **Recommended options.** Lonca's cards mark no recommended option today,
  so the first option is sent, which may not be the one Lonca's own text
  recommends. Claude Code's reply tells it to go with what it recommends.
- **Permission modes.** The Claude Code arms bypass permissions; Lonca's
  stage agents run in `auto` mode.
- **The stand-in `gh`.** Lonca's answers the pull-request calls its
  pipeline makes; the Claude Code arms', which open no pull request, answers
  nothing. Both refuse everything else, and neither is the person's.
- **The facts' form.** Claude Code gets the app's start line with its port in
  prose; Lonca has the command and the port in its config keys and hands
  the port to its agents itself. Lonca's guide also carries its worktree
  install line where the fixture needs one.
- **The reference arm.** Its prompt names the same commands the memory file
  gives, and a branch; it is a mini-harness Mihenk wrote, which is why it is
  a reference and not a baseline.
