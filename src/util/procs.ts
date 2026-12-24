import { spawnSync } from 'node:child_process';

/*
 * Process trees, for killing everything a command started. A process group
 * is not enough: a child that calls setsid (a daemonised dev server, `nohup
 * … &` under some shells) leaves the group, and once its parent dies it is
 * re-parented to launchd, so the tree cannot be walked from the dead parent
 * any more. Descendants are therefore collected from `ps` while the parent
 * is alive (and, for long commands, every few seconds while it runs), and
 * each is remembered by pid and start time so a reused pid is never hit.
 *
 * The tree is walked again from the remembered ones, so the same care holds
 * there: the system gives the number of an ended process to a new one (on a
 * busy machine within half a minute), and whatever that one starts is not
 * ours. Gradings run beside each other; without this one ended another's app
 * in the middle of its tests.
 */

export type ProcEntry = { pid: number; ppid: number; pgid: number; started: string };

/** Every process of this user, from one `ps` call; empty when ps is not available. */
export function processTable(): ProcEntry[] {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0 || typeof r.stdout !== 'string') return [];
  const out: ProcEntry[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[4]! });
  }
  return out;
}

/** The descendants of `roots` (not the roots themselves) and every member of the roots' process groups. */
export function descendantsOf(roots: number[], table: ProcEntry[] = processTable()): ProcEntry[] {
  const children = new Map<number, ProcEntry[]>();
  for (const p of table) {
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const seen = new Map<number, ProcEntry>();
  const queue = [...roots];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const c of children.get(pid) ?? []) {
      if (seen.has(c.pid) || roots.includes(c.pid)) continue;
      seen.set(c.pid, c);
      queue.push(c.pid);
    }
  }
  const groups = new Set(roots);
  for (const p of table) if (groups.has(p.pgid) && !roots.includes(p.pid) && !seen.has(p.pid)) seen.set(p.pid, p);
  return [...seen.values()];
}

/** A command's processes, remembered by pid and start time. */
export class ProcSet {
  private readonly known = new Map<number, string>();
  /** Remembered ones that have ended: their numbers may be somebody else's by now. */
  private readonly ended = new Set<number>();

  add(entries: ProcEntry[]): void {
    for (const e of entries) {
      if (e.pid === process.pid) continue;
      this.known.set(e.pid, e.started);
      this.ended.delete(e.pid);
    }
  }

  /** Walk the tree below `root` now and remember what is there, `root` included. */
  snapshot(root: number, table: ProcEntry[] = processTable()): void {
    // no ps, no news: it does not say that everything has ended
    if (!table.length) return;
    const now = new Map(table.map((e) => [e.pid, e.started]));
    if (!this.known.has(root)) this.known.set(root, now.get(root) ?? '');
    const from = [...this.known].filter(([pid, started]) => {
      if (this.ended.has(pid)) return false;
      if (now.get(pid) === started) return true;
      // Ended since the last look. What it left in its process group is found this once and remembered by itself;
      // the number is free as soon as that group is empty.
      this.ended.add(pid);
      return !now.has(pid);
    });
    this.add(descendantsOf(from.map(([pid]) => pid), table));
  }

  /** The remembered processes that are still the same processes. */
  alive(table: ProcEntry[] = processTable()): number[] {
    const now = new Map(table.map((e) => [e.pid, e.started]));
    return [...this.known.entries()].filter(([pid, started]) => now.get(pid) === started).map(([pid]) => pid);
  }
}

/** What a process that has ended left in its group; none when its number is another process's by now, and the group that one's. */
function groupLeft(pgid: number, table: ProcEntry[]): ProcEntry[] {
  return table.some((e) => e.pid === pgid) ? [] : table.filter((e) => e.pgid === pgid && e.pid !== process.pid);
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

/** Signal a process group started with `detached: true`, and every process that descended from it, those that left the group too. */
function signalTree(pid: number, tracked: ProcSet, sig: NodeJS.Signals, table: ProcEntry[] = processTable()): void {
  tracked.snapshot(pid, table);
  const left = tracked.alive(table);
  // The whole group at once, as long as the number is this command's: also what it starts at this very moment.
  // Without ps the number is all there is to go by.
  if (!table.length || left.includes(pid) || groupLeft(pid, table).length) signal(-pid, sig);
  if (!table.length) signal(pid, sig);
  for (const p of left) signal(p, sig);
}

/**
 * Kill a command's tree: SIGTERM first, a re-check of the tree (a dying
 * parent may have spawned), then SIGKILL after `graceMs` for whatever is
 * still the same process.
 */
export function killTree(pid: number, tracked: ProcSet = new ProcSet(), graceMs = 5_000): void {
  signalTree(pid, tracked, 'SIGTERM');
  const hard = setTimeout(() => signalTree(pid, tracked, 'SIGKILL'), graceMs);
  hard.unref();
}

/** The same for a process that is about to end itself, where no timer runs any more: it waits, briefly, and only for what is still there. */
export function killTreesNow(commands: Array<[pid: number, tracked: ProcSet]>, graceMs = 1_000): void {
  if (!commands.length) return;
  const first = processTable();
  for (const [pid, tracked] of commands) signalTree(pid, tracked, 'SIGTERM', first);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const until = Date.now() + graceMs; Date.now() < until; ) {
    Atomics.wait(pause, 0, 0, 100);
    const table = processTable();
    if (table.length && commands.every(([, tracked]) => !tracked.alive(table).length)) return;
  }
  const last = processTable();
  for (const [pid, tracked] of commands) signalTree(pid, tracked, 'SIGKILL', last);
}

/** Kill what a finished command left running: its group and the descendants seen while it ran. */
export function reapLeftovers(pgid: number, tracked: ProcSet): number[] {
  const table = processTable();
  tracked.add(groupLeft(pgid, table));
  const left = tracked.alive(table);
  if (!left.length) return [];
  for (const p of left) signal(p, 'SIGTERM');
  const hard = setTimeout(() => {
    const later = processTable();
    tracked.add(groupLeft(pgid, later));
    for (const p of tracked.alive(later)) signal(p, 'SIGKILL');
  }, 3_000);
  hard.unref();
  return left;
}
