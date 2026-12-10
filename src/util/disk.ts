import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cacheRoot } from '../workspace/cache.js';

/*
 * A grading on a large repository writes a clone and a dependency copy per
 * job; a disk that fills mid-way makes git and the package managers fail in
 * ways that look like a verdict. So `validate` measures the free space
 * before each task and refuses to start one below the floor.
 */

const GB = 1024 ** 3;
/** The floor each grading job needs free, by default: a clone of a large repository and its build outputs. */
export const DEFAULT_MIN_FREE_GB = 5;

/** Free bytes for this user on the volume holding `dir` (its nearest existing ancestor). */
export async function freeBytes(dir: string): Promise<number> {
  let d = path.resolve(dir);
  for (;;) {
    try {
      const s = await statfs(d);
      return Number(s.bavail) * Number(s.bsize);
    } catch (e) {
      const parent = path.dirname(d);
      if (parent === d) throw e;
      d = parent;
    }
  }
}

/** Where validate and grading write: the work root and Mihenk's cache. */
export function workVolumes(): string[] {
  return [process.env.MIHENK_WORK_ROOT ?? os.tmpdir(), cacheRoot()];
}

export type DiskPlan = { ok: true; jobs: number; freeGb: number; note: string | null } | { ok: false; freeGb: number; message: string };

/**
 * How many jobs the free space allows: each needs `minFreeGb`. Below one
 * job's floor nothing starts; below `jobs` floors the jobs are reduced and
 * the note says so.
 */
export function planJobs(free: number, jobs: number, minFreeGb: number): DiskPlan {
  const freeGb = Math.floor((free / GB) * 10) / 10;
  if (free < minFreeGb * GB) {
    return { ok: false, freeGb, message: `only ${freeGb} GB free where Mihenk works; validate needs at least ${minFreeGb} GB per job (--min-free). Free some space or point MIHENK_WORK_ROOT and MIHENK_CACHE at a larger volume` };
  }
  const fit = Math.max(1, Math.min(jobs, Math.floor(free / (minFreeGb * GB))));
  return { ok: true, jobs: fit, freeGb, note: fit < jobs ? `${freeGb} GB free: running ${fit} job(s) instead of ${jobs} (${minFreeGb} GB each)` : null };
}

/** The plan for the tightest of the volumes Mihenk writes to. */
export async function diskPlan(jobs: number, minFreeGb: number, dirs: string[] = workVolumes()): Promise<DiskPlan> {
  const frees = await Promise.all(dirs.map((d) => freeBytes(d)));
  return planJobs(Math.min(...frees), jobs, minFreeGb);
}

/** An error the machine caused, not the task: a full disk. */
export function isNoSpace(message: string): boolean {
  return /ENOSPC|No space left on device|disk quota exceeded/i.test(message);
}
