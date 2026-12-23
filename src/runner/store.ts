import { readdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { exists, isDir, readJson, writeJsonAtomic } from '../util/fs.js';
import { isHeldOut } from '../tasks/types.js';
import type { AttemptRecord, PlannedAttempt, RunMeta } from './types.js';

export function runDir(runsDir: string, id: string): string {
  return path.join(runsDir, id);
}

/** runs/<id>/attempts/<task>/<arm>/<n>; an arm such as claude-code/prompted nests. */
export function attemptDir(dir: string, a: PlannedAttempt): string {
  return path.join(dir, 'attempts', a.task, ...a.arm.split('/'), String(a.n));
}

export async function writeRunMeta(dir: string, meta: RunMeta): Promise<void> {
  await writeJsonAtomic(path.join(dir, 'run.json'), meta);
}

/** Load a run by id (under runsDir) or by path. `torn` names attempt files that could not be read. */
export async function loadRun(runsDir: string, idOrPath: string): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[]; torn: string[] }> {
  const dir = exists(path.join(idOrPath, 'run.json')) ? path.resolve(idOrPath) : runDir(runsDir, idOrPath);
  const file = path.join(dir, 'run.json');
  if (!exists(file)) throw new Error(`No run "${idOrPath}" (looked for ${file})`);
  const run = await readRun(dir);
  if (run.meta.batch) throw new Error(retiredBatch(run.meta));
  return run;
}

/** Why a run of the independent batch is not read: its figures left Mihenk with the measurement (docs/design.md, "Retired measurements"). */
export const retiredBatch = (meta: Pick<RunMeta, 'id'>): string => `run ${meta.id} is an independent batch run: that measurement was retired, and Mihenk at commit 8376f55 still reads it`;

async function readRun(dir: string): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[]; torn: string[] }> {
  const file = path.join(dir, 'run.json');
  let meta: RunMeta;
  try {
    meta = await readJson<RunMeta>(file);
  } catch (e) {
    throw new Error(`The run file ${file} cannot be read: ${(e as Error).message}`);
  }
  return { dir, meta, ...(await loadRecordsChecked(dir)) };
}

/** Every attempt.json under the run, kept tries and aborted ones included; a torn one is skipped. */
export async function loadRecords(dir: string): Promise<AttemptRecord[]> {
  return (await loadRecordsChecked(dir)).records;
}

/**
 * Every attempt.json under the run, and the paths of those that cannot be
 * parsed (a write cut short by a crash). A torn file is named, never read as
 * an attempt: resume sets it aside and redoes the attempt.
 */
export async function loadRecordsChecked(dir: string): Promise<{ records: AttemptRecord[]; torn: string[] }> {
  const out: AttemptRecord[] = [];
  const torn: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      // earlier infra tries and aborted copies are evidence, not attempts
      if (e.name.startsWith('infra-try-') || e.name.includes('.aborted-') || e.name === 'transcripts') continue;
      const p = path.join(d, e.name);
      const file = path.join(p, 'attempt.json');
      if (exists(file)) {
        try {
          out.push(await readJson<AttemptRecord>(file));
        } catch {
          torn.push(file);
        }
      } else await walk(p);
    }
  }
  const root = path.join(dir, 'attempts');
  if (await isDir(root)) await walk(root);
  return { records: out.sort((a, b) => a.task.localeCompare(b.task) || a.arm.localeCompare(b.arm) || a.n - b.n), torn: torn.sort() };
}

/**
 * The last lines of each attempt's grader log, keyed by task, arm and n.
 * Held-out attempts are skipped: their logs are not read.
 */
export async function loadGraderTails(dir: string, meta: RunMeta, records: AttemptRecord[], lines = 40): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of records) {
    if (isHeldOut(meta.taskset.tasks[r.task])) continue;
    const file = path.join(attemptDir(dir, r), 'grader.log');
    if (!exists(file)) continue;
    const text = (await readFile(file, 'utf8')).replace(/\s+$/, '');
    out.set(`${r.task}\0${r.arm}\0${r.n}`, text.split('\n').slice(-lines).join('\n'));
  }
  return out;
}

/** Every run under a directory, a retired batch's included (history names it with the reason it is left off); one whose run.json cannot be read is skipped. */
export async function loadRuns(runsDir: string): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[]; torn: string[] }[]> {
  if (!(await isDir(runsDir))) throw new Error(`No runs directory ${runsDir}`);
  const out = [];
  for (const e of await readdir(runsDir, { withFileTypes: true })) {
    if (!e.isDirectory() || !exists(path.join(runsDir, e.name, 'run.json'))) continue;
    try {
      out.push(await readRun(path.join(runsDir, e.name)));
    } catch {
      // a half-written or foreign directory is not a run
    }
  }
  return out;
}

/** Move a half-written attempt aside so it is kept and the slot is free. */
export async function setAside(dir: string): Promise<void> {
  if (!exists(dir)) return;
  let k = 1;
  while (exists(`${dir}.aborted-${k}`)) k++;
  await rename(dir, `${dir}.aborted-${k}`);
}
