# The summary report

`templates/summary-report.html` is the page a comparison across tools, versions and
tiers is written in: one file with no network and no library, light and dark (the
viewer's system by default, with a switch), the scores on a stone at the top, and under
it a table per measurement with a chart only where one earns its place.

It is not the report `mihenk report` writes for one run; that one comes from the
run's own records. This one is filled from a data file a person or an agent writes
after reading several runs.

```bash
node scripts/render-summary.mjs examples/summary-report.sample.json out.html
```

`examples/summary-report.sample.json` holds made-up numbers and says so on the page.
A report with real figures is not committed unless the figures are public ones
(see *Public figures* in the README); `runs/` is ignored by git and is where they go.

## The standing report

One tool beside vibe coding, with the same sections and the same rows every time. Its
figures are read from the runs' own records; only the names, the verdict and the notes
are written by hand.

```bash
node scripts/standing-report.mjs runs/reports/tool-1.0.report.json out.html
```

```json
{
  "date": "2026-01-03",
  "tool": { "arm": "lonca", "name": "Lonca 1.0 + Claude", "short": "Lonca 1.0" },
  "taskset": "../../mihenk-tasks-open",
  "delivery": { "tool": ["<run id>", "<run id>"], "vibe": ["<run id>"] },
  "app": ["<run id>"],
  "gaps": ["<run id>"],
  "gapNames": { "<task id>": { "en": "What counts as a sale", "tr": "…" } },
  "verdict": { "en": "One or two sentences, written after reading the figures.", "tr": "…" },
  "notes": [{ "en": "What a reader needs to know about these runs.", "tr": "…" }]
}
```

`runs` names the folder of the runs, from the file's own place; without it, the folder
above (`runs/reports/` lies in `runs/`). `app` and `gaps` list runs that hold both sides;
`{ "tool": [...], "vibe": [...] }` names each side's own runs instead, and is refused when a
task differed between them. `taskset`
is the task set the runs used, from the folder of the runs: the length of its issues is read there. `subtitle`, `tool.sub` and `footer` are optional.

| Section | Rows |
|---|---|
| The scores | the connected tasks of the app delivery, separate tasks in an app that already works, asking when a task is unclear |
| Checks on the finished app | user journeys that work from start to finish, the connected tasks right over all runs, the tests the project already had |
| What the same attention gets done | a line per side: minutes of the person's attention against tasks done right, through the delivery, with the tool's results unchecked and checked |
| What it asks of the person | how often they step in, and their attention for the connected tasks at average human speed (below, "The person's attention"); waiting is not counted |
| Time and cost | from giving the work to the finished result, what the model's use cost |
| The unclear tasks, one by one | how many times the tool asked before writing code |

What it holds to:

- **A score needs a reference of its own.** Hidden tests and a fact known to be missing
  are such references, so those three rows are percentages. Time, cost and the person's
  part have none that does not depend on the other side: they stand in minutes, dollars
  and counts, with how many times apart the two sides are, and no score is made of them.
- **The person's attention is worked out, not measured, and says so.** A report file cannot
  change what a person is taken to give, and the figure carries every weakness of the
  deliveries it is worked out from.
- **Time, cost and attention are averages, not the newest run's.** How often a tool asks
  swings from run to run: one delivery that happened to ask nothing would make the person's
  part look many times smaller than it is. So these figures average every named delivery
  under the rule *and* the setting of the newest, and the page says how many runs that is.
  Another setting is another thing to measure and is not averaged in.
- **Right, not merged.** Every "right" is the hidden tests' word, never the tool's.
- **The score is the newest delivery's, not the best one's.** Name the earlier ones in the file as
  well: they have no row of their own, but they count in the row of all runs together, and the
  command names every finished delivery of the same batch that the file leaves out.
- **A corrected check counts for both sides.** A result graded again (`mihenk regrade`,
  docs/authoring-tasks.md, "When a check turns out wrong") counts as graded the second
  time. For a delivery that is what was solved, the journeys, the project's own tests and
  its part in the row of all runs together. The command names every result that changed, a
  delivery's tasks and journeys one by one; the record beside the attempt or the delivery
  and the task set's history keep why.
- **A note explains a figure on the page.** Its reader wants to know what the figures mean,
  not how the benchmark was made: task ids, corrected checks, versions of a command line
  and differences between runs stay out of it. A difference that would change how a figure
  is read is not a note's job: measure again, so that there is none.
- **Written for someone who knows neither tool.** The page calls a thing by one name
  throughout: a *task*, never also an issue or a job; *attention* for the person's part (in
  Turkish the person's time, "süre"); *check* for trying a result. That a model played the
  person, and who makes the benchmark, stand at the top and not in a footnote. Each side says in one line what its person does. A whole
  share has no decimals and stands beside its count (8 of 8). A figure worked out rather
  than measured is rounded, with "~" before how many times apart the sides are. Before a new
  wording is published, give the page to a reader who has seen neither it nor this file, ask
  what each line says, and change the lines they misread.
- **Vibe coding only.** A run whose other side is one hand-over is refused, as are a
  stopped run and vibe coding played under two versions of the person's rules.
- **Only tasks both sides finished are compared.** While a run is going the report can be
  made from what is there, and it says how many tasks are still to run.

### The person's attention

A person's attention is what runs out first, and the two sides spend very different amounts
of it on the same work: minutes for the connected tasks, side by side.

The `reach` chart sets the two sides beside each other over the same minutes, which end
where the slower side's own delivery ends. It says it is the person's time and not the
clock, and how long the tool itself would need on one computer.

**It is not made into tasks a day or an hour.** Independent checks of an earlier version
that did so found that no record here carries such a figure. It rests on the hours a person
gives and on a queue of ready tasks that never empties, both assumed; the tool's side rests
on how quick the few deliveries on record were; and the person a model plays tries each result briefly,
where someone who tries everything the task asks needs several times as long. A figure for a
day needs people, timed.

**Counted from the record of every averaged delivery:** the issues handed over, the steps of
every look at the app, the words of the agent's last message before each look, the words
of the cards and of the person's answers, and the length of the issues.

**What a person can give:**

| Taken as | From |
|---|---|
| reading at 238 words a minute | [Brysbaert 2019](https://www.gwern.net/doc/psychology/linguistics/2019-brysbaert.pdf), 190 studies |
| writing one's own text at 19 words a minute | Karat et al. 1999, as cited in [Words per minute](https://en.wikipedia.org/wiki/Words_per_minute) |
| 12 seconds a step on the screen, tried from 5 to 25 | assumed; the bare hand and eye movements alone are about 3 |
| half of the issue read again at each look | assumed |
| 250 words a card, where the record does not hold its length | assumed |

**The figure is given twice.** As it was delivered, the tool's person hands the work over,
answers its questions and tries nothing, which leaves the wrong results unseen: the row of all runs
together says how often there are any. When the person tries every result, each costs what a look cost in the
vibe coding delivery. Writing the issue's text by hand takes the same on both sides, and
far more than the rest; a row says what it does to one issue.

**Left out:** working memory holds [three to five
things](https://pmc.ncbi.nlm.nih.gov/articles/PMC2864034), attention sags after [20 to 30
minutes](https://par.nsf.gov/servlets/purl/10577735) of the same watching, and work that is
broken up costs [stress and effort](https://www.interruptions.net/literature/Mark-CHI08.pdf).
Leave, illness, meetings and the difference between people are not in it either.

The note with a quick and a slow person says how far the assumptions carry the figure.
Where the two sides do not differ the same way round with each of them, the page writes
"no clear difference" in place of a number.

## The data

| Key | What it is |
|---|---|
| `langs` | The languages the report carries, the default first: `["en", "tr"]`. With more than one the header shows a switch, and the reader's choice is kept. Any text in the data, a cell's value included, may then be written per language, `{ "en": "2.1 min", "tr": "2,1 dk" }`; a plain string is the same in every language. The default language must be there in each; a missing other one falls back to it. A series id may not be a language tag. |
| `lang` | For a report in one language: its tag (`en`, `tr`). |
| `title`, `subtitle` | The header. |
| `labels` | Only to replace the page's own fixed words, which it has in English and Turkish: `theme`, `language`, `system`, `light`, `dark`, `repeats`, `interval`, `none`. |
| `verdict` | One sentence under the header: what the figures do and do not allow. State it when they are not public figures. |
| `series` | The columns, at most four: `id`, `name`, `sub`, `short` (the row label in charts). Their order fixes their colours; keep an entity at the same place across reports. `paint` names the colour instead: `claude` is Claude's orange, `lonca` Lonca's violet. |
| `stone` | The scores, drawn on the stone: `series` (which ids, in order; two read best) and `rows`, each `name`, `what` (one plain sentence: what is handed over and what is asked of the tool) and `values` per series id: `v` from 0 to 100, `lo` and `hi` when a range was measured, `range` (what the range is, when it is not a 95% interval), `count` (shown under the share: "8 of 8"), `note` (in the tooltip). `v: null` is drawn as not measured. |
| `sections` | Each has `title`, `note`, and any of `measures`, `charts` and `rows`. |
| `notes`, `footer` | What a reader needs to read the figures. |

A measure is a figure with no reference of its own (time, cost, how often a person steps
in). `better` may hold `{name}` where the side's name belongs in it. `rough: true` marks an
estimate: its gap is a whole number with "~", and none below one and a half times. Less is better unless it has `more: true`; the measures of one section all go the
same way. It has `name`, `what`, `better` (what the better side is: "is faster"), `zero` (the word where the better side needed none) and `rows`, each `label`
and `values` for exactly two series, `v` (a number from zero up) and `text` (how it reads).
The page draws the two sides from one zero and writes how many times apart they are in
large type. The script works that out from `v`; a file cannot state it. A row marked
`open: true` gets "no clear difference" instead.

A row is `label`, `sub`, `values` (text per series id) and `best` (the ids to mark).
A value left out reads "—".

## The design

A touchstone is a dark stone a goldsmith rubs metal on and reads the streak. The page
has one loud thing, and it is that: a slab near the top where every score is a
streak of its length out of 100, with the thin line over it showing the range.
The slab follows the theme: white in light, dark in dark. Each row carries the measurement's name and one
sentence saying what it measures, so nobody has to know the vocabulary first.

Everything else is type on paper: no cards, no tiles, hairlines under table rows, the
better value of a row in darker, heavier type and nothing else. The typeface is Avenir
Next, the face of the Mihenk and Cuukit marks; it ships with Apple systems, and since
the file loads nothing, other systems fall back to their own humanist sans.

## Charts

Every chart has `type`, `title`, `subtitle` and `data`; `max` fixes the scale and
`unit` goes on the axis and in the tooltip.

| Type | Data | Use it for |
|---|---|---|
| `bars` | per series `v`: a number, or the repeats as a list (the bar is their mean, the dots the repeats); `label` replaces the number at the tip | counts, costs, durations |
| `interval` | per series `v`, and `lo` and `hi` when an interval was measured | a task score with its interval |
| `segments` | `kinds` (`id`, `name`, `tone`: `good`, `critical`, `warning`, `neutral`) and per series `parts` (`kind`, `v`) | how attempts ended |
| `trend` | `series` (whose colour), and points `name`, `v`, `label` in order | one tool over its versions |
| `reach` | `x` (the name of the horizontal axis), `unit`, and lines, each a series `id`, a `label` and `at`: the one point that was delivered, `[minutes, tasks]` | how much the same attention gets done |

A `reach` line starts at nothing and goes through its point: solid up to it, dashed where the
rate is carried on, to the point of the side that needed the most. A file gives the point
only, so it cannot draw a line nobody delivered. One series may have several lines.

A series with `v: null` is drawn as "—": it was not measured. Say in the subtitle
which direction is better when it is the lower one.

## Scores

Name each score by its measurement, as the run reports do (docs/design.md,
"Scores"): **task score** and **trap score** with their 95% intervals, **merge
score** with the range over repeats, said to be a range and not an interval. Put
them side by side; never add them into one number, and never label a number
"Mihenk score" alone. They are the rows of `stone`, in that order, leaving out
what was not run. A trap score is a development figure (no rule for publishing
one exists); one on dev traps is never a public figure, and the trap row says
whether it read held-out or dev traps. The false stops go right beside it.

The sections follow the five questions of docs/design.md, "What is measured,
and why", with the measurements listed there and no others. A merge score is never a public figure; the
`verdict` line says so when one is shown.

## Percentages

Every score is a share out of 100, and the page shows it as a percentage: the stone
writes `70.0%` (`%70,0` in Turkish), and a segment of an outcome bar shows its share of
the row, with the count in the tooltip. Write the other shares the same way in the
tables (`75% · 75%`, not `9 · 9`) and give the counts in the row's `sub`. Durations and
costs stay in their own units.

## Keep it plain

A chart goes only where its shape says something the table cannot: an interval that
overlaps another, how attempts split, a tool over its versions. Three numbers side by
side are a table row, not a chart. A section with no such figure has no chart.

## Rules the template keeps

- One scale per chart, starting at zero.
- Text is never in a series colour; a mark beside it carries the identity.
- Outcome colours (`tone`) are not series colours and always come with their name.
- The data cannot run script: it is written into the page as JSON that cannot close
  its `<script>`, and every string is escaped where it is shown.
