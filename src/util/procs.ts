import { spawnSync } from 'node:child_process';

/*
 * Process trees, for killing everything a command started. A process group
 * is not enough: a child that calls setsid (a daemonised dev server, `nohup
 * … &` under some shells) leaves the group, and once its parent dies it is
 * re-parented to launchd, so the tree cannot be walked from the dead parent
 * any more. Descendants are therefore collected from `ps` while the parent
 * is alive (and, for long commands, every few seconds while it runs), and
 * each is remembered by pid and start time so a reused pid is never hit.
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

/** A set of processes remembered by pid and start time. */
export class ProcSet {
  private readonly known = new Map<number, string>();

  add(entries: ProcEntry[]): void {
    for (const e of entries) if (e.pid !== process.pid) this.known.set(e.pid, e.started);
  }

  /** Walk the tree below `root` now and remember what is there. */
  snapshot(root: number): void {
    const table = processTable();
    this.add(descendantsOf([root, ...this.known.keys()], table).filter((e) => e.pid !== root));
  }

  /** The remembered processes that are still the same processes. */
  alive(table: ProcEntry[] = processTable()): number[] {
    const now = new Map(table.map((e) => [e.pid, e.started]));
    return [...this.known.entries()].filter(([pid, started]) => now.get(pid) === started).map(([pid]) => pid);
  }

  get size(): number {
    return this.known.size;
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

/**
 * Kill a process group started with `detached: true`, and every process that
 * descended from it, including those that left the group. SIGTERM first, a
 * re-check of the tree (a dying parent may have spawned), then SIGKILL after
 * `graceMs` for whatever is still the same process.
 */
export function killTree(pid: number, tracked: ProcSet = new ProcSet(), graceMs = 5_000): void {
  tracked.snapshot(pid);
  signal(-pid, 'SIGTERM');
  signal(pid, 'SIGTERM');
  for (const p of tracked.alive()) signal(p, 'SIGTERM');
  const hard = setTimeout(() => {
    tracked.snapshot(pid);
    signal(-pid, 'SIGKILL');
    signal(pid, 'SIGKILL');
    for (const p of tracked.alive()) signal(p, 'SIGKILL');
  }, graceMs);
  hard.unref();
}

/** Kill what a finished command left running: its group and the descendants seen while it ran. */
export function reapLeftovers(pgid: number, tracked: ProcSet): number[] {
  const table = processTable();
  const left = [...new Set([...tracked.alive(table), ...table.filter((e) => e.pgid === pgid).map((e) => e.pid)])].filter((p) => p !== process.pid);
  if (!left.length) return [];
  for (const p of left) signal(p, 'SIGTERM');
  const hard = setTimeout(() => {
    for (const p of tracked.alive()) signal(p, 'SIGKILL');
    signal(-pgid, 'SIGKILL');
  }, 3_000);
  hard.unref();
  return left;
}
