# Mihenk in the terminal

Mihenk is a terminal tool, and its output carries the Cuukit colours. The
palette is Lonca's own, so a run reads the same in both.

| Role | Colour | Used for |
| --- | --- | --- |
| Brand | `#9D82FA` | the header, the score, the running stage, progress |
| Solved | `#5CB87A` | a solved task, a gate that holds |
| Failed | `#F87171` | a false "done", a failed gate, broken tests |
| Warning | `#E0A33C` | stuck, asked, inconclusive, an infrastructure error |
| Quiet | `#8B9098` | queued tasks, timings, costs, hints |
| Text | terminal default | everything else |

Rules:

- Colour never carries a meaning alone: every state has its own sign and word
  (`✓ solved`, `✗ false done`, `! stuck`, `? asked`, `… implement`, `· queued`).
- 24-bit colour where the terminal has it, the nearest of the 256 otherwise,
  and none when `NO_COLOR` is set, with `--no-color`, or when the output is
  not a terminal. A piped run prints plain lines, one per event.
- The live view redraws in place: one line per task, the running ones with
  their stage and round. The score line and the gates stay at the bottom.
- The HTML report uses the same roles on the indigo and pearl of the logo, in
  light and dark.
