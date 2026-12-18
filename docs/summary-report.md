# The summary report

`templates/summary-report.html` is the page a comparison across tools, versions and
tiers is written in: one file with no network and no library, light and dark (the
viewer's system by default, with a switch), charts that redraw at any width, and a
table under each group of charts that carries every number the charts show.

It is not the report `mihenk report` writes for one run; that one comes from the
run's own records. This one is filled from a data file a person or an agent writes
after reading several runs.

```bash
node scripts/render-summary.mjs examples/summary-report.sample.json out.html
```

`examples/summary-report.sample.json` holds made-up numbers and says so on the page.
A report with real figures is not committed unless the figures are public ones
(see *Public figures* in the README); `runs/` is ignored by git and is where they go.

## The data

| Key | What it is |
|---|---|
| `lang` | Language tag for number formats and the page (`en`, `tr`). |
| `title`, `subtitle` | The header. |
| `labels` | The few fixed words of the page, when not English: `theme`, `system`, `light`, `dark`, `repeats`, `interval`, `none`. |
| `verdict` | One sentence under the header: what the figures do and do not allow. State it when they are not public figures. |
| `series` | The columns, at most four: `id`, `name`, `sub`, `short` (the row label in charts). Their order fixes their colours; keep an entity at the same place across reports. |
| `tiles` | Headline numbers, three at most: `label`, `value`, `sub`. A score tile names its measurement: task, trap, delivery, batch or merge score. |
| `sections` | Each has `title`, `note`, `charts` and `rows`. |
| `notes`, `footer` | What a reader needs to read the figures. |

A row is `label`, `sub`, `values` (text per series id) and `best` (the ids to mark).
A value left out reads "—".

## Charts

Every chart has `type`, `title`, `subtitle` and `data`; `max` fixes the scale and
`unit` goes on the axis and in the tooltip.

| Type | Data | Use it for |
|---|---|---|
| `bars` | per series `v`: a number, or the repeats as a list (the bar is their mean, the dots the repeats); `label` replaces the number at the tip | counts, costs, durations |
| `interval` | per series `v`, and `lo` and `hi` when an interval was measured | a task score with its interval |
| `segments` | `kinds` (`id`, `name`, `tone`: `good`, `critical`, `warning`, `neutral`) and per series `parts` (`kind`, `v`) | how attempts ended |
| `trend` | `series` (whose colour), and points `name`, `v`, `label` in order | one tool over its versions |

A series with `v: null` is drawn as "—": it was not measured. Say in the subtitle
which direction is better when it is the lower one.

## Scores

Name each score by its measurement, as the run reports do (docs/design.md,
"Scores"): **task score**, **trap score** and **delivery score** with their 95%
intervals, **batch score** and **merge score** with the range over repeats, said
to be a range and not an interval. Put them side by side; never add them into one
number, and never label a number "Mihenk score" alone. Trap and delivery scores
are development figures (no rule for publishing them exists) and batch and merge
scores are never public figures; the `verdict` line says so when one is shown.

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
