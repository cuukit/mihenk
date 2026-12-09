import { readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { exists, isDir, readJson, writeJsonAtomic } from '../util/fs.js';
import type { AttemptRecord, PlannedAttempt, RunMeta } from './types.js';

export function runDir(runsDir: string, id: string): string {
  return path.join(runsDir, id);
}

/** runs/<id>/attempts/<task>/<arm>/<n>; an arm such as claude-code/naive nests. */
export function attemptDir(dir: string, a: PlannedAttempt): string {
  return path.join(dir, 'attempts', a.task, ...a.arm.split('/'), String(a.n));
}

export async function writeRunMeta(dir: string, meta: RunMeta): Promise<void> {
  await writeJsonAtomic(path.join(dir, 'run.json'), meta);
}

/** Load a run by id (under runsDir) or by path. */
export async function loadRun(runsDir: string, idOrPath: string): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[] }> {
  const dir = exists(path.join(idOrPath, 'run.json')) ? path.resolve(idOrPath) : runDir(runsDir, idOrPath);
  if (!exists(path.join(dir, 'run.json'))) throw new Error(`No run "${idOrPath}" (looked for ${path.join(dir, 'run.json')})`);
  const meta = await readJson<RunMeta>(path.join(dir, 'run.json'));
  return { dir, meta, records: await loadRecords(dir) };
}

/** Every attempt.json under the run, kept tries and aborted ones included. */
export async function loadRecords(dir: string): Promise<AttemptRecord[]> {
  const out: AttemptRecord[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      // earlier infra tries and aborted copies are evidence, not attempts
      if (e.name.startsWith('infra-try-') || e.name.includes('.aborted-') || e.name === 'transcripts') continue;
      const p = path.join(d, e.name);
      if (exists(path.join(p, 'attempt.json'))) out.push(await readJson<AttemptRecord>(path.join(p, 'attempt.json')));
      else await walk(p);
    }
  }
  const root = path.join(dir, 'attempts');
  if (await isDir(root)) await walk(root);
  return out.sort((a, b) => a.task.localeCompare(b.task) || a.arm.localeCompare(b.arm) || a.n - b.n);
}

/** Move a half-written attempt aside so it is kept and the slot is free. */
export async function setAside(dir: string): Promise<void> {
  if (!exists(dir)) return;
  let k = 1;
  while (exists(`${dir}.aborted-${k}`)) k++;
  await rename(dir, `${dir}.aborted-${k}`);
}
