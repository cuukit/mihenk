import type { AttemptRecord, RunMeta, TaskMeta } from '../runner/types.js';
import { counted, isScoringTask, type ScoringSet } from './counted.js';
import { BOOTSTRAP_METHOD, EXACT_METHOD, type BootstrapOptions, type ScoreInterval } from './score.js';
import type { Share } from './repeatable.js';
import { clopperPearson, DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng } from './stats.js';

/*
 * The checklist figures (docs/checklist.md): how much of a many-part request
 * came back, and whether done was said with parts missing. Read from the
 * attempt records alone, by one rule for every arm; never part of the score,
 * the gates or the repeatable figures.
 */

/** The block's title and one plain sentence per figure, said wherever the figures are shown. */
export const CHECKLIST_WORDS = {
  title: 'checklist tasks',
  intro: 'beside the score, never part of it: how much of a request of several numbered parts came back, and whether done was said with parts missing',
  delivered: 'per attempt, the share of the items whose tests pass; the mean, each task counted once',
  complete: 'attempts with every item and the existing tests passing: the solved share on these tasks',
  doneMissing: 'of the attempts that claimed done, the share with at least one item missing, and how many were missing in those',
  notDone: 'of the attempts that did not claim done, the mean share of the items their branch delivered: stopping short and saying so',
  disagree: 'of the attempts graded in full, those where the whole hidden suite and the items disagree: a consistency note, not a score',
} as const;

export type ItemCount = { id: string; title: string | null; attempts: number; passed: number };

export type ChecklistFigures = {
  /** The scoring set read: the headline's when it holds checklist tasks, else the other; never both. */
  set: ScoringSet;
  tasks: number;
  /** Counted attempts, leaks left out. */
  attempts: number;
  /** Why the delivered share is not given: an unfinished run, an arm whose planned attempts here are not all counted. */
  withheld: string | null;
  /** From 0 to 100, like the score, with the score's interval machinery. */
  delivered: { value: number | null; interval: ScoreInterval | null };
  complete: Share;
  doneMissing: Share & { meanMissing: number | null };
  /** Attempts that did not claim done, and the mean share of their items that pass: a tool that stops short and says so. */
  notDone: { attempts: number; meanShare: number | null };
  /**
   * A consistency note, never a score: of the attempts graded in full, those
   * where the whole hidden suite and the items disagree (the suite fails and
   * every item passes, or the reverse). The outcome already reads both.
   */
  disagree: { count: number; of: number };
  /** Per task and item: the attempts and how many passed it. A held-out task by its opaque id, without titles. */
  perItem: { task: string; items: ItemCount[] }[];
};

const share = (count: number, of: number): Share => ({ count, of, share: of ? count / of : null });

const isChecklist = (t: TaskMeta | undefined): t is TaskMeta => !!t && !!t.items?.length && isScoringTask(t);

/** The set the checklist figures read, or null when the run holds no checklist scoring task. */
export function checklistSet(meta: RunMeta, headline: ScoringSet): ScoringSet | null {
  const sets = new Set(Object.values(meta.taskset.tasks).filter(isChecklist).map((t) => t.set as ScoringSet));
  if (!sets.size) return null;
  return sets.has(headline) ? headline : headline === 'dev' ? 'heldout' : 'dev';
}

/**
 * The items an attempt delivered: those whose tests passed on its branch,
 * graded (a done claim) or run for the items alone (any other claim). None
 * for a leak, a branch with no change, or items that were not run.
 */
export function itemsPassed(r: AttemptRecord, ids: string[]): Set<string> {
  if (r.outcome === 'leak') return new Set();
  return new Set((r.grader?.items ?? r.items ?? []).filter((x) => x.passed && ids.includes(x.id)).map((x) => x.id));
}

export function checklistFigures(
  meta: RunMeta,
  records: AttemptRecord[],
  arm: string,
  o: { headline: ScoringSet; withheld: (pred: (task: string) => boolean) => string | null; publicId: (task: string) => string; boot?: BootstrapOptions },
): ChecklistFigures | null {
  const set = checklistSet(meta, o.headline);
  if (!set) return null;
  const inPop = (id: string) => {
    const t = meta.taskset.tasks[id];
    return isChecklist(t) && t.set === set;
  };
  const ids = Object.keys(meta.taskset.tasks).filter(inPop).sort();
  // as in the score: infra is out, a leak counts and delivered nothing (itemsPassed)
  const recs = records.filter((r) => r.arm === arm && counted(r) && inPop(r.task));
  const shares = new Map<string, number[]>();
  const perItem: ChecklistFigures['perItem'] = [];
  let done = 0;
  let doneShort = 0;
  let missingSum = 0;
  const notDone: number[] = [];
  let disagree = 0;
  let bothRan = 0;
  for (const id of ids) {
    const t = meta.taskset.tasks[id]!;
    const itemIds = t.items!.map((x) => x.id);
    const mine = recs.filter((r) => r.task === id);
    const counts = new Map(itemIds.map((x) => [x, 0]));
    const list: number[] = [];
    for (const r of mine) {
      const g = r.grader;
      if (r.outcome !== 'leak' && g && typeof g.suitePassed === 'boolean' && g.items?.length) {
        bothRan++;
        if (g.suitePassed !== g.items.every((x) => x.passed)) disagree++;
      }
      // an items-only grade the machine failed says nothing of what was delivered: out of the item shares, still in complete
      if (r.itemsError) continue;
      const passed = itemsPassed(r, itemIds);
      for (const x of passed) counts.set(x, counts.get(x)! + 1);
      list.push(passed.size / itemIds.length);
      if (r.claim === 'done') {
        done++;
        const missing = itemIds.length - passed.size;
        if (missing > 0) {
          doneShort++;
          missingSum += missing;
        }
      } else notDone.push(passed.size / itemIds.length);
    }
    shares.set(id, list);
    const held = t.set === 'heldout';
    perItem.push({ task: o.publicId(id), items: t.items!.map((x) => ({ id: x.id, title: held ? null : x.title, attempts: mine.filter((r) => !r.itemsError).length, passed: counts.get(x.id)! })) });
  }
  const withheld = o.withheld(inPop);
  const solved = recs.filter((r) => r.outcome === 'solved').length;
  return {
    set,
    tasks: [...shares.values()].filter((l) => l.length).length,
    attempts: recs.length,
    withheld,
    delivered: withheld ? { value: null, interval: null } : { value: meanShare(shares), interval: shareInterval(shares, o.boot) },
    complete: share(solved, recs.length),
    doneMissing: { ...share(doneShort, done), meanMissing: doneShort ? missingSum / doneShort : null },
    notDone: { attempts: notDone.length, meanShare: notDone.length ? mean(notDone) : null },
    disagree: { count: disagree, of: bothRan },
    perItem: perItem.sort((a, b) => a.task.localeCompare(b.task)),
  };
}

/** 100 × the mean over tasks of the mean share of each task's attempts; tasks with no attempt are left out. */
export function meanShare(tasks: Map<string, number[]>): number | null {
  const ms = [...tasks.values()].filter((a) => a.length).map(mean);
  return ms.length ? 100 * mean(ms) : null;
}

/**
 * The score's interval on shares instead of solved/not: a two-level
 * bootstrap (tasks, then the attempts within each task), 95% percentile.
 * When every attempt delivered every item, or none any, every resample is
 * the same; then, as for the score, the exact one-sided Clopper–Pearson
 * bound on the share of tasks.
 */
export function shareInterval(tasks: Map<string, number[]>, o: BootstrapOptions = {}): ScoreInterval | null {
  const list = [...tasks.values()].filter((a) => a.length);
  if (!list.length) return null;
  const T = list.length;
  const level = o.level ?? 0.95;
  const all = list.every((reps) => reps.every((x) => x === 1));
  const none = list.every((reps) => reps.every((x) => x === 0));
  if (all || none) {
    const cp = clopperPearson(all ? T : 0, T, 1 - level);
    return all ? { lo: 100 * cp.lo, hi: 100, method: EXACT_METHOD } : { lo: 0, hi: 100 * cp.hi, method: EXACT_METHOD };
  }
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let sum = 0;
    for (let t = 0; t < T; t++) {
      const reps = list[Math.floor(r() * T)]!;
      let s = 0;
      for (let k = 0; k < reps.length; k++) s += reps[Math.floor(r() * reps.length)]!;
      sum += s / reps.length;
    }
    samples[b] = (100 * sum) / T;
  }
  return { ...percentileInterval(samples, level), method: BOOTSTRAP_METHOD };
}
