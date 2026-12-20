import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { STANDARD, TRACKS, type Suite, type Task } from './types.js';

function fields(x: unknown, keys: string): asserts x is Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join(' ') !== keys) {
    throw new Error(`Expected exactly these fields: ${keys}`);
  }
}
export function label(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 180 || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}
function positive(x: unknown, max: number, field: string): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 1 || x > max) throw new Error(`Invalid ${field}`);
  return x;
}

export function parseSuite(doc: unknown): Suite {
  fields(doc, 'name repeats tasks version');
  if (doc.version !== STANDARD || !Array.isArray(doc.tasks)) throw new Error('Expected a 1.0 task manifest');
  const repeats = positive(doc.repeats, 100, 'repeats');
  if (repeats < 3) throw new Error('At least three repeats are required');
  const ids = new Set<string>();
  const tasks = doc.tasks.map((raw: unknown): Task => {
    const recovery = !!raw && typeof raw === 'object' && 'track' in raw && raw.track === 'recovery';
    fields(raw, recovery ? 'id rollbackFile stages timeoutSeconds track' : 'id stages timeoutSeconds track');
    const id = label(raw.id, 'task ID');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id) || ids.has(id)) throw new Error('Invalid or duplicate task ID');
    ids.add(id);
    const track = TRACKS.find(t => t === raw.track);
    if (!track) throw new Error('Unknown track');
    const stages = raw.stages;
    const min = ['long-horizon', 'recovery', 'coordination'].includes(track) ? 2 : 1;
    if (!Array.isArray(stages) || stages.length < min || stages.some(s => typeof s !== 'string' || !s.trim())) throw new Error(`Invalid stages for ${id}`);
    const rollbackFile = recovery ? label(raw.rollbackFile, 'rollbackFile') : undefined;
    if (rollbackFile && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(rollbackFile)) throw new Error('Invalid rollback file');
    return { id, track, stages, ...(rollbackFile ? { rollbackFile } : {}), timeoutSeconds: positive(raw.timeoutSeconds, 604800, 'task time limit') };
  });
  for (const track of TRACKS) if (!tasks.some(t => t.track === track)) throw new Error(`Missing track ${track}`);
  return { version: STANDARD, name: label(doc.name, 'suite name'), repeats, tasks };
}

export type LoadedSuite = { suite: Suite; root: string; suiteHash: string };

/** Fingerprint the normalized manifest plus the bytes and paths that actually run.
 * Delimit each field to keep file boundaries and names unambiguous. */
export async function loadSuite(dir: string): Promise<LoadedSuite> {
  const root = await realpath(dir);
  const hash = createHash('sha256');
  const add = (s: string | Buffer) => hash.update(String(Buffer.byteLength(s))).update(':').update(s);
  async function checked(relative: string, directory: boolean) {
    const file = path.join(root, relative);
    const stat = await lstat(file);
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new Error(`Unsupported suite entry ${relative}`);
    return file;
  }
  const suite = parseSuite(JSON.parse(await readFile(await checked('suite.json', false), 'utf8')));
  add(JSON.stringify(suite));
  async function visit(relative: string, directory: boolean) {
    const file = await checked(relative, directory);
    add(relative);
    if (!directory) {
      add((await lstat(file)).mode & 0o111 ? 'executable' : 'file');
      add(await readFile(file));
      return;
    }
    add('directory');
    for (const name of (await readdir(file)).sort()) {
      if (name.toLowerCase() === '.git') throw new Error('Base fixtures must omit .git');
      await visit(`${relative}/${name}`, (await lstat(path.join(file, name))).isDirectory());
    }
  }
  for (const task of suite.tasks) {
    const names = await readdir(await checked(task.id, true));
    if (names.sort().join('/') !== 'base/grade.cjs') throw new Error(`Expected base/ and grade.cjs in ${task.id}`);
    if (task.rollbackFile) await checked(`${task.id}/base/${task.rollbackFile}`, false);
    await visit(`${task.id}/base`, true);
    await visit(`${task.id}/grade.cjs`, false);
  }
  return { suite, root, suiteHash: hash.digest('hex') };
}
