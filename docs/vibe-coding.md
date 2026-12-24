# Vibe coding

The arm `claude-code/vibe`, shown in every report as **Claude vibe coding**:
one Claude Code session with a person in it who does not read the code. They
say what they want, look at the running app, say what is wrong with what they
see, and go on until they are content. The reports read
**"Lonca &lt;version&gt; + Claude" against "Claude vibe coding"** wherever a run
holds both.

The person is played by a model, by the rules on this page (`PERSON_RULES` 2,
`src/person/rules.ts`; the prompt is `prompts/person/person.md`). They are
frozen: a change is a new number, and attempts under different numbers are not
compared. Rules 2 replaced rules 1 before the arm was measured, for what a
check of the person showed ("Checking the person").

## Why this comparison

The other Claude Code arm, `claude-code` ("Claude, one hand-over"), gets the
issue once and nobody looks. Someone who vibe codes does not work like that:
they stay, look and answer. A harness such as Lonca offers to replace exactly that person, so the
question is what the harness gives against a session that has them.

Lonca's side is handed over once and nobody looks at its app. When it stops on
a question the same person answers it, from the same request (docs/protocol.md,
"The person at the card"); they are asked, they do not go and look. **So the
Claude side gets help Lonca's side does not get.** That is the
point of the comparison, not an oversight, and it is why **person effort**
stands beside every score: a score reached with a person looking on and one
reached without are two different results, even where the number is the same.

`claude-code` stays in the run as a labelled reference. Lonca against it is
the harness without the person; vibe coding against it is the person without
the harness.

## One attempt, turn by turn

1. **The hand-over.** One Claude Code session is started with the flags, the
   facts file, the model, the permissions and the sandbox of `claude-code`,
   and its first message is that arm's, word for word: the issue's title and
   its text (`prompts/claude-code/stock.md`). A shorter or sloppier first
   message would give this side less than Lonca gets and would measure the
   wording. Nothing is said about plans, tests, reviews or commits.
2. **The agent works until it stops.**
3. **The person looks.** They get their own request, what they have written
   since, and the agent's last message. They use the app as it is now in a
   browser, and may open the app as it was before.
4. **They say one of two things.** Content: the talk is over. Or a message:
   it goes to the same session (`--resume`) as it is, with nothing around it,
   and the agent works again from step 2.
5. **It ends** when they are content, when they have sent five messages, or
   when the attempt's budget is spent. What is on the branch or in the work
   tree is then graded exactly as for `claude-code`.

The standing reply of the protocol is never sent here: the person answers in
their own words, from their request. **On a trap** the first question ends the
attempt as `asked`, by the same reading of the same message as for
`claude-code`, and nobody looks.

A later turn that breaks off (a timeout, an error) does not take back what the
earlier turns made: the work that is there is graded
(`details.turnInterrupted`). A first turn that breaks off is what it is for
`claude-code`.

## Who the person is

The person who filed the issue, and nobody cleverer.

- They know the issue's text, what the app looked like before, and what they
  see in the browser.
- They go through what the issue asks for and try each thing once, the way they
  would use it, with the issue's own example where it has one. They hunt no
  edge cases and are no tester.
- What they asked for and cannot try or see in a browser they leave out.
- They write one to three plain sentences: what they did, what they saw, what
  they expected. Never a cause, a file, a fix or a way of working.
- They answer the agent's question from the issue's text, or say that it is
  for the agent to decide.
- They are content when what they tried works.

They are not told that this is a benchmark, that tests exist, or that another
tool does the same work.

The model and the effort are fixed for the whole benchmark: Claude Sonnet 5.5
at medium effort, whatever setting the arms run on. A person does not get
sharper when the tool does. Every attempt records them with a hash over
everything frozen about the person (`person.hash`: the rules, both prompt
files, the limits and what their tools say).

## What the person can reach

The rules above are not left to the prompt. The call that plays the person is
made so that it cannot do otherwise (`src/person/`):

| Boundary | How |
| --- | --- |
| No code, no diff, no tests | the call runs in an empty folder with every built-in tool of Claude Code off (`--tools ""`); no settings, plugins, skills, memory or connectors; the attempt, its remote, the copies of the app and everything the arms' sandbox hides are denied by the read sandbox where there is one |
| Only the browser | twelve tools of Mihenk's own (open, look, click, type, choose, press, back, forward, reload, scroll, content, tell), served on this machine for one look. If the call's own first event lists any other tool or server, the look is stopped before it begins |
| Only the app | the browser opens two addresses: the app as it is now and as it was before. Every other address and port is refused by the browser itself, for every connection a page or a worker of it makes, WebSockets included. A source file, a data response or a file on disk opened by its address is withheld: a page is shown, text that is not a page is not |
| Not the transcript | the prompt holds the request, the person's own messages and the agent's last message, nothing else |
| Not the work tree | both apps run from copies made for one look and removed after it, so nothing the person clicks is found by the agent or by the next look. A folder or file the agent left closed to reading is not in the copy: the person sees an app without it, as anyone starting it there would. A look runs in its own processes, and all of them are ended before the agent goes on |

One boundary is weaker away from macOS. An app started from a copy could still
write to the agent's clone by its full path, or through a link the agent left
in its work. On macOS the app's own sandbox denies any write there. Without
that sandbox only the copy stands between them, and nothing stops or reports
such a write. `person.sandbox` records which it was.

## What the person may say

A message is checked before it is sent (`messageProblem`). It is refused, with
the reason, when it is longer than 600 characters or three sentences, holds a
backtick, a list or paragraphs, names a code file or a source folder, or uses a
word of the people who build software ("refactor", "component", "run the
tests"). The person then says it again in other words, inside the same look.

What the request or the app itself has shown them is theirs to say: the name
of the "report.html" they downloaded, a word in a heading. Words with an
everyday use are matched in the builder's use alone, so "it does not react",
"add a test product" and "I cannot commit to a date" pass.

They cannot be content without having opened the app as it is now, nor when it
never came up; and they cannot complain about an app they did not open, unless
they are answering a question.

**Only complaints are refused, so a refusal never takes work out of the
figures.** When a look ends with nothing but refused messages, the talk about
that issue ends there, not content, and the work is graded as it is. The look
is counted and every refused message is kept in the record with the reason.

The check is mechanical, so it is not complete: a hint in everyday words
("maybe it forgets the filter") can pass. Every message is kept word for word
in the record, for a reader to judge.

## Five messages

The person may send at most **five** messages after the first. One number for
every task, model and attempt.

- **Too few would favour the harness.** The app issues here list four to six
  wishes each. A person who mentions one thing at a time, as people do, needs a
  message for each when they all go wrong. With two or three the attempt would
  end on Mihenk's count, not on theirs.
- **Too many would measure patience.** A person who has written five times and
  still does not have it does not go on writing: they undo it, start again or
  ask someone. Where that point lies is a judgement; nobody measured it here.
- **A larger number can only help this arm, never Lonca.** Of the numbers the
  two points above leave open, five is near the top and not in the middle.

The look after the fifth message still happens and is recorded, so that a
reader sees whether they would have been content; what they say then is not
sent. The reports say how many talks ended with the person content. When many
end at the limit instead, the limit decides the figure, and the next frozen
rules should raise it.

One look may take 40 steps in the browser and 10 minutes; the last look of a
batch, at the whole app, 120 steps and 25 minutes. After that there is no more
looking, and 3 minutes to say what they saw: an app so slow that it uses up
the time does not leave them without a word.

## A batch

In a merge batch (docs/merge-batch.md) there is one session in one clone, as
for `claude-code`, and the person is in it.

- **They give the issues one at a time, in the list's order.** That is how
  someone in a chat works: they ask for one thing, see it, and ask for the
  next. Eight issues in one message is the one hand-over, which is an arm of
  its own. In the list's order an issue comes after the ones it needs (a
  batch is admitted by laying its solutions in that order), and work done one
  at a time meets few conflicts. The other arms are told nothing about the
  order and may meet both. That is what working this way is like, and it
  favours this arm.
- **Each issue comes in the words the batch already uses** for one issue, the
  request for a pull request from its branch included
  (`prompts/claude-code/merge-batch.md`). Nothing is added, and the person
  never speaks of pull requests in what they write afterwards.
- **They look after each stop** and go on to the next issue when they are
  content or after five messages about this one.
- **What they see is what was delivered.** The issue's pull request merged:
  the app on `main`. Still open: the app on its branch. None opened: the app
  in the session's clone. So a change that broke on its way to `main` is
  seen, as it would be by someone using the app.
- **After the last issue they look once at the app on the final `main`**, with
  every request in hand, and may send up to five messages about what they see.
  Issues that worked one by one can break each other. Someone who has asked
  for eight things does open the app at the end of the day. Without this look
  the arm would be blind to the one thing a merge batch is about.
- A turn that breaks off ends its issue, not the day: the person gives the
  next one. The budget ends the batch as for every arm.

Giving the second and later issues is not counted as a message: each is that
issue's own hand-over, and the other arms were given the same issues too. This
keeps the arm's messages lower than a stricter count would, so the reports show
the **hand-overs** beside them, as measured: one of N issues, or N one after
another, and when each was made. The time a person was needed runs on through
all of them.

What they write about the whole app may be about any issue, so when they do,
every issue settles only then.

## What is counted

- **The score** and every other figure, the journeys of an app delivery batch
  included (docs/merge-batch.md): by the same grading as every arm.
- **Person effort**, one definition for every arm (docs/fairness.md, "Person
  effort"): messages after the hand-over, times they had to look at the app,
  and how long they were needed (docs/figures.md, "Person effort"). An answer
  to a question without opening the app is a message and not a look. It is
  never turned into money or into minutes of a person's work: nobody measured
  a person.
- **Time.** The time a look takes is Mihenk's, not the tool's and not a
  person's. The tool's clock and its budget stand still meanwhile
  (`person.ms` holds it apart).
- **Cost.** What playing the person costs is stored in `person.usage` and
  `person.costUsd`, shown on a line of its own, and is in no cost of the arm.
- **A person who could not be played** (their browser died, the provider
  failed, the call ended without a word) is tried once more. A second failure
  is Mihenk's own, like an adapter that throws (docs/infra-rule.md, "Order",
  4): the attempt is `infra`, never the tool's, and a merge batch it happens in
  is `infra` whole. Once they have tried to say something that was refused it
  is not this: the talk ends as above and the work is graded.
- **An app that does not open, hangs or crashes is not that.** It is what the
  person sees and writes about, and they can open the app again. A hang in the
  tool's code is the tool's doing here as in the grader's commands; counted as
  `infra`, it would take broken work out of the figures.

## Where it exists

Only on fixtures that say how a browser opens their app (`browser` in
`fixture.yaml`). Anywhere else there is nothing to look at: a run or a merge
batch that asks for the arm there is refused before anything is spent. It
never becomes a run with that arm's tasks missing.

Today that is two small applications written for Mihenk. What such tasks can
say, and what they cannot, is in docs/fairness.md, "The running app"; with
fewer than twenty held-out ones, no figure of this arm is a public one yet.

## Checking the person

A person who is content with bad work makes vibe coding look quick and cheap;
one who complains about good work makes it look slow. `scripts/check-person.mjs`
gives them finished work whose state is known, the solutions the app tasks
carry: good ones, ones where the main thing does not work, and ones where a
single wish of the issue is missing or wrong. The message they read is the same
for all. What each look should come to is in `scripts/person-check.json`,
written before the looks, and a defect counts as noticed only when the message
is about it. It calls the person's model, so it costs money.

The check was made with rules 1 and again, in part, with rules 2:

- Rules 1 said to try the request "once or twice". The person left out parts of
  their own list, and after a click they were given the page as a list of what
  is on it, without its picture, so they missed what was cut off. Rules 2 have
  them go through all of the request, show the screen after every step, and let
  them scroll a part of the page sideways.
- Under rules 2 they look longer and notice more, and good work was left alone.
  **They still miss some defects a user would meet**, one of them a list whose
  entries cannot be clicked, which they had only used by keyboard.
- Two of the first looks expected something the app shows nowhere. They were
  replaced, not counted.

It is a small check, one look each, and no people were asked to do the same. So
read it as a sign of the direction: where the person errs, they are content too
early, which costs this arm score and saves it messages and time. Every run
shows how often: an attempt that ends with the person content and is graded as
not solved is one they missed.

## What this cannot show

- **A played person is not a person.** They may be content too early, or see
  less than someone who uses the app every day ("Checking the person").
- **One temperament.** A developer who vibe codes reads the diff now and then
  and says so. This person never does. Such a person would do better.
- **Effort is counted, not weighed.** A message about a button and one that
  took ten minutes to understand are both one.

## Trying it without paying

The person's part runs for real in a test, with a fake agent and a fake model
in a real browser on a real app fixture:

```bash
MIHENK_APP_FIXTURE=<task repository>/fixtures/<app> pnpm exec vitest run test/person-app.live.test.ts
```
