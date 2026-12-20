import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { STANDARD, TRACKS, type Suite, type Task } from './types.js';
import { QUESTION_KEY } from './scenarios.js';

function fields(x: unknown, keys: string, optional: string[] = []): asserts x is Record<string, unknown> {
  const required = keys.split(' ');
  if (!x || typeof x !== 'object' || Array.isArray(x) || required.some(key => !Object.hasOwn(x, key)) ||
      Object.keys(x).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error(`Expected fields: ${keys}${optional.length ? '; optional: ' + optional.join(' ') : ''}`);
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

function parseInteraction(raw: unknown, stages: number): NonNullable<Task['interaction']> {
  fields(raw, 'questions stage');
  const stage = positive(raw.stage, stages, 'interaction stage');
  const questions = raw.questions;
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) throw new Error('Invalid questions');
  const entries = Object.entries(questions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (entries.length < 1 || entries.length > 20) throw new Error('Expected one to twenty accepted question keys');
  for (const [key, answer] of entries) {
    if (!QUESTION_KEY.test(key) || typeof answer !== 'string' || !answer.trim() || Buffer.byteLength(answer) > 16_384 || answer.includes('\0')) {
      throw new Error('Invalid scripted question or answer');
    }
  }
  return { stage, questions: Object.fromEntries(entries) };
}

function parseInjections(raw: unknown, stages: number, rollbackFile?: string): NonNullable<Task['injections']> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 100) throw new Error('Expected one to one hundred injections');
  const seen = new Set<string>();
  return raw.map((entry: unknown) => {
    fields(entry, 'content file stage');
    const stage = positive(entry.stage, stages, 'injection stage');
    if (stage < 2) throw new Error('Injections require a prior milestone');
    const file = label(entry.file, 'injection file');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file)) throw new Error('Invalid injection file');
    const key = `${stage}/${file.toLowerCase()}`;
    if (seen.has(key) || (stage === 2 && file.toLowerCase() === rollbackFile?.toLowerCase())) throw new Error('Conflicting injections');
    seen.add(key);
    if (typeof entry.content !== 'string' || Buffer.byteLength(entry.content) > 1_048_576) throw new Error('Invalid injection content');
    return { stage, file, content: entry.content };
  });
}

export function parseSuite(doc: unknown): Suite {
  fields(doc, 'name repeats tasks version');
  if (doc.version !== STANDARD || !Array.isArray(doc.tasks)) throw new Error('Expected a 1.0 task manifest');
  const repeats = positive(doc.repeats, 100, 'repeats');
  if (repeats < 3) throw new Error('At least three repeats are required');
  const ids = new Set<string>();
  const tasks = doc.tasks.map((raw: unknown): Task => {
    const recovery = !!raw && typeof raw === 'object' && 'track' in raw && raw.track === 'recovery';
    fields(raw, recovery ? 'id rollbackFile stages timeoutSeconds track' : 'id stages timeoutSeconds track', ['family', 'interaction', 'injections']);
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
    const family = raw.family === undefined ? undefined : label(raw.family, 'family');
    const interaction = raw.interaction === undefined ? undefined : parseInteraction(raw.interaction, stages.length);
    const injections = raw.injections === undefined ? undefined : parseInjections(raw.injections, stages.length, rollbackFile);
    return { id, track, stages, ...(rollbackFile ? { rollbackFile } : {}), ...(family ? { family } : {}),
      ...(interaction ? { interaction } : {}), ...(injections ? { injections } : {}), timeoutSeconds: positive(raw.timeoutSeconds, 604800, 'task time limit') };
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
