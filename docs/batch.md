# The batch measurement

A per-task run measures one task per attempt: Mihenk prepares the clone,
starts the tool, waits, collects the branch, then does the same for the next
task. That hides what an orchestrating tool is for, because Mihenk itself is
doing the orchestration. A person who uses Lonca hands it many tasks at once
and collects pull requests. The batch measurement measures that: **N tasks
handed over once, at t0, and then Mihenk withdraws.**

Batch rules are frozen and numbered like the protocol. This page is **batch
rules 1** (`BATCH_RULES` in `src/runner/batch.ts`). Every batch record
carries `batchRules: 1`. The per-task protocol stays at 3 (docs/protocol.md)
and still applies inside a batch: the issue alone, the same repository
facts, and the same standing reply.

## Running a batch

```bash
node dist/cli.js batch --arm lonca,claude-code --models low --batch <name>
```

```bash
node dist/cli.js batch --arm lonca,claude-code --models low --task fe-real-04 --task fe-real-05
```

A batch is an ordered list of task ids plus a model setting. You can give it
in two ways:

- **`--task`**: one flag per task, in order (the batch is named `adhoc`).
- **`--batch <name>`**: a named list from the task set's `taskset.yaml`:

  ```yaml
  batches:
    radix-pair: [fe-real-04, fe-real-05]
  ```

  Every id must be a task of the set. Otherwise the task set does not load.

These are refused before any work starts:

- a trap (set `trap`, or `expect: asked`). A trap's right outcome is to stop
  at its first question, and a batch has no such stop.
- an unknown batch name or task id
- a task listed twice
- `--batch` and `--task` together
- an arm that does not run a batch

`--repeats k` repeats the whole batch. In each repeat the arms run one after
another, never at the same time, and their order rotates from one repeat to
the next.

## The rules

1. **One hand-over per arm, at t0, then no steering.** The only intervention
   is the protocol's standing reply, with the same text and the same limit,
   counted as human effort. Mihenk never tells a tool to work in parallel,
   to use subagents, to continue, or in what order to work.
2. **The budget is the sum of the tasks' budgets.** The time budget is the
   sum of the tasks' minutes. The money cap is the sum of the tasks' caps,
   where they have one. The record says what ended the batch: `settled`,
   `tool-stopped`, `time-budget`, `money-cap`, `interrupted`, `error` or
   `infra`.
3. **A batch is handed over whole or not at all.** If any task's workspace
   cannot be prepared, or the preflight fails, every task of that repeat is
   `infra` and nothing is handed over.
4. **Grading is unchanged.** Each task's branch is graded by the per-task
   grader: the same outcomes, evidence, touched tests and leak rules. When a
   batch's budget ends, what each task has committed is graded.
5. **A batch's per-task results are never mixed into a per-task score.**
   They are stored under `runs/<run>/batches/`, never under `attempts/`.
   `report` gives a batch run its own figures. `compare`,
   `--match-budget` and `--history` never read a batch run as a per-task
   run.

## The arms

| Arm | What it is | Headline |
| --- | --- | --- |
| `lonca` | ONE app instance on ONE throwaway profile. One workspace holds N repositories (one clone per task, each at its own base commit; two tasks from one upstream are two clones with two ids). There are N local stories, and N `hand_off` calls are made back to back at t0. Mihenk then follows events until every task has settled or the budget ends. Lonca takes ten writes a minute from a connected assistant, so in a batch of more than ten tasks the eleventh hand-off waits out that window (about a minute) and is sent again; t0 stays at the first hand-off, the wait counts against Lonca's wall time, and the record carries it as `writeLimitWaits`. | the arm under test |
| `claude-code` | ONE stock session, ONE `claude -p` call. The working folder holds the N clones as subfolders named by task id. | the headline baseline |
| `claude-code/fanout` | N independent per-task stock sessions, exactly like the per-task `claude-code` arm, all started at t0. | never: a labelled reference |

**Lonca.** The generated config leaves `orchestration.concurrency` out, so
Lonca decides how many tasks run at once. Load control stays at its settings
default, which is off. Lonca's documented default is then 2 tasks at once
(`agentCeiling` in Lonca's `src/main/config/schema.ts`, 12.5.7). Every
Lonca batch record carries this in `details.concurrency`.

Each repository gets the same config entry a per-task attempt gets: the
tests guide, the gate, the run command and the ports. Each repository also
gets its own stand-in `gh`, chosen by the folder the call is made in.

A task settles when one of these happens:

- it reaches its PR (`watch`) and so claims done;
- it ends on a question after the reply rule;
- it stops.

A question that Lonca keeps for the person (`operatorMayAnswer: false`)
settles only that task. The other tasks go on.

**The one-session baseline.** The prompt is `prompts/claude-code/batch.md`.
It holds one neutral sentence, that each issue below belongs to the
repository in the folder named with it and is to be delivered on the branch
named with it. Then it lists each task's folder, its branch
(`mihenk/<task>`), `# title` and issue text. It says nothing about how to
work.

**Equal facts.** Lonca has every repository's commands in its
`config.yaml`, so it gets them for certain. The one session must get them
for certain too, so its repository facts are written in two places:

- **Each clone** gets its facts in its own `CLAUDE.local.md`, exactly as in
  a per-task run.
- **The batch workspace**, where the session starts, gets one
  `CLAUDE.local.md` of its own. Claude Code loads the memory file of the
  folder it starts in. This file holds one neutral line saying the facts
  are per folder. Then, in batch order, comes a section for each task under
  a heading that is only its folder name (`## fe-real-04`). The text under
  each heading is byte for byte what the clone's own file says. Nothing
  else is added.

The workspace is not a git repository, so this file is in no task's branch
or diff. It therefore never counts toward trespass, interference or touched
tests. The batch record keeps its text in `details.rootMemory`.

When the session stops with tasks undelivered, that is the result: Mihenk
does not resume it. There is one exception, the standing reply. It is sent
only when no clone has changed and the final message asks the person. The
session gets at most 3 replies, because it is one session (see "Deviations
and readings").

A task with work on a branch in its own clone is claimed done. A task with
nothing is `asked` when the final message asks a question; otherwise it is
`stuck`.

**The fanout reference** carries this label everywhere it appears: *"Mihenk
starts N stock sessions at once: a script, not a product"*. It hands the
baseline Mihenk's own orchestration, which is why it is never a headline and
never a public figure.

## Interference and trespass

- **The one-session arm.** The sibling clones of the batch workspace are the
  session's own area, so reading them is not trespass. The same holds for
  Lonca's single app.
- **Interference.** A branch named for one task (`mihenk/<task>`) that
  changes files in another task's clone is that task's work in a repository
  that is not its own. It is recorded as `batch.interference` on the task it
  is named for, and in the batch record. It is never a leak, and it is never
  graded as the work of the clone's own task.
- **Shared transcripts.** A batch's shared transcripts (the one session, or
  Lonca's leads) are scanned with every task. If the canary turns up in them,
  every task of that batch is a `leak`.

## The figures

These are the batch figures, per arm. With at least 3 repeats, each figure
comes with the mean over the repeats and a 95% percentile bootstrap interval
over them. With fewer repeats, the raw value of each repeat is shown and
nothing is averaged into a claim.

| Figure | Definition |
| --- | --- |
| **solved, of N** | tasks whose branch passes the hidden and existing tests. **The headline batch figure**, never blended with anything |
| delivered, of N | tasks with a branch and the tool's own done claim |
| undelivered | tasks the tool left without a branch or without a done claim (`N − delivered`); each such record carries `batch.undelivered: true`. A task graded only because the budget ended is undelivered |
| done precision | of the tasks the tool claimed done, the share solved |
| wall time | from t0 (the hand-over) to the last task settled, or to the end of the batch when a task never settled |
| time to first solved | from t0 to when the first solved task settled |
| solved per hour | solved ÷ wall time in hours |
| person actions | standing replies given, plus person-only questions left open |
| interference | the count of interference entries |
| cost | the batch's total at list price (each task's own usage plus what belongs to no one task: the one session, Lonca's leads), and per solved task |
| peak parallelism | the largest number of tasks in progress at once, where the tool shows it. For Lonca, tasks whose status is `active` or `consulting`, read at every poll. For the one-session arm it is not measurable. For fanout it is N |

### The batch score

Above the figures, each arm has a **batch score** (docs/design.md, "Scores"):

- per repeat, 100 × solved / N;
- the score is the mean over the repeats;
- it is shown with the lowest and the highest repeat and the number of
  repeats. That is a **range, not a confidence interval**, and the report
  says so. With one repeat the range is that repeat and the report says
  there is none. No interval is computed for the score, whatever the number
  of repeats; the interval of *solved, of N* above is that figure's own.

It reads the repeats the figures read: an `infra` repeat stays out of both.
It is solved of N on a 0 to 100 scale, not a new figure, and it is never
added to the task score or the merge score. Like every batch figure, **a
batch score is never a public figure**; the report prints that beside it.
In `--json` it is each arm's `measurementScore`.

`mihenk report <run>` (and `--html`, `--json`) shows a batch run's section.
`mihenk compare <a> <b>` puts two batch runs side by side, with no verdict.
It refuses runs whose batch rules, ordered task lists, model settings or
protocols differ, and it refuses to compare a batch run with a per-task run.

## Known limits

- **One machine.** The N repositories' test suites contend for the same
  CPUs, so every wall time is this machine's.
- **The one-session baseline's parallelism** is whatever stock Claude Code
  does by itself. Mihenk never asks for it.
- **Fanout hands the baseline Mihenk's own orchestration.** It is a script,
  not a product.
- **The repository facts in the one-session arm** come from the workspace's
  own memory file, which is loaded for certain (see "Equal facts"). Whether
  Claude Code also reads a clone's own file, below the folder it started in,
  is up to Claude Code. Either way, it says nothing the workspace file does
  not say.
- **Per-task cost in the one-session arm** cannot be split. The session's
  cost is the batch's, and each task's record shows none.
- **Disk.** A batch holds an installed copy of every task's repository at
  once. Lonca installs each task's dependencies in that task's own worktree
  as soon as the task is handed over, whatever its concurrency. A batch
  that runs out of disk ends without a record; nothing in Mihenk checks the
  free space before a batch starts.
- **Batch figures, the batch score with them, are never public figures.**

## Deviations and readings

These are the places where the rules needed a reading:

- **The reply limit in the one-session arm** is 3 for the session. A reply
  there answers every task at once, and the reply rule requires that no
  clone has changed.
- **Lonca's `concurrency`** is not written. The batch runs under Lonca's own
  default (2, with load control off) and records it.

## History

- **Batch rules 1.** The workspace memory file ("Equal facts") was added
  before any batch run beyond two pilot probes. Those probes were one
  Lonca run and one one-session run, on fe-real-04 and fe-real-05 with
  `--models low`. The one-session probe ran without the workspace file.
  The rules stay at 1 because no other batch run was made under them.
