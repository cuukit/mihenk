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

const TEXT_LIMIT = 16_384;
/** Text a participant receives: bounded, with line breaks and tabs as the only control characters. */
function text(value: unknown, field: string, limit = TEXT_LIMIT, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || Buffer.byteLength(value) > limit ||
      /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}

/** A family groups tasks whose outcomes are not independent. Same shape as a task ID. */
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** One plain path component. The first character rules out `.`, `..`, `.git` and other hidden names. */
const COMPONENT = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/;

/** A relative path inside the checkout: never absolute, never climbing out, never repository data. */
function relativeFile(value: unknown, field: string): string {
  const file = label(value, field);
  const parts = file.split('/');
  if (parts.length > 8 || parts.some(part => !COMPONENT.test(part))) throw new Error(`Invalid ${field}`);
  return file;
}

const sorted = (entries: [string, string][]) => Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

/** What a task's owner can be asked: key → one line. Sent with every request; never the answers. */
function parseTopics(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid topics');
  const entries = Object.entries(raw);
  if (entries.length < 1 || entries.length > 20) throw new Error('Expected one to twenty topics');
  for (const [key, description] of entries) {
    if (!QUESTION_KEY.test(key)) throw new Error('Invalid topic key');
    label(description, 'topic description');
  }
  return sorted(entries as [string, string][]);
}

function answers(raw: unknown, field: string, topics: Record<string, string>): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid ${field} answers`);
  const entries = Object.entries(raw);
  if (entries.length > 20) throw new Error(`Too many ${field} answers`);
  for (const [key, answer] of entries) {
    if (!QUESTION_KEY.test(key) || !Object.hasOwn(topics, key)) throw new Error(`The ${field} key ${JSON.stringify(key)} is not a topic`);
    text(answer, 'answer');
  }
  return sorted(entries as [string, string][]);
}

/**
 * Required keys are what the issue leaves open; optional keys are what the
 * issue already settles. Every key is a topic, no key is both, at least one key.
 */
function parseInteraction(raw: unknown, stages: number, topics: Record<string, string> | undefined): NonNullable<Task['interaction']> {
  fields(raw, 'required stage', ['optional']);
  if (!topics) throw new Error('An interaction needs topics');
  const stage = positive(raw.stage, stages, 'interaction stage');
  const required = answers(raw.required, 'required', topics);
  const optional = raw.optional === undefined ? undefined : answers(raw.optional, 'optional', topics);
  if (optional && Object.keys(optional).some(key => Object.hasOwn(required, key))) throw new Error('A key is both required and optional');
  if (!Object.keys(required).length && !Object.keys(optional ?? {}).length) throw new Error('An interaction needs at least one key');
  return { stage, required, ...(optional ? { optional } : {}) };
}

const INJECTION_LIMIT = 1_048_576;
const INJECTIONS_LIMIT = 4 * INJECTION_LIMIT;

/**
 * Files the runner writes into the checkout before a stage's first turn.
 * Stage 1 is refused: a change before any work belongs in the base tree.
 * On a recovery task the rollback restores the whole base tree before stage 2,
 * and injections for stage 2 are written after it, so they survive it.
 * Within a stage no two entries name the same path and none lies inside
 * another, so the write order never changes the tree. Paths compare without
 * case, as checkouts can live on case-insensitive file systems.
 */
function parseInjections(raw: unknown, stages: number): NonNullable<Task['injections']> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 100) throw new Error('Expected one to one hundred injections');
  const seen = new Map<number, string[]>();
  let total = 0;
  return raw.map((entry: unknown) => {
    fields(entry, 'content file stage');
    const stage = positive(entry.stage, stages, 'injection stage');
    if (stage < 2) throw new Error('Injections require a prior milestone');
    const file = relativeFile(entry.file, 'injection file');
    const key = file.toLowerCase();
    const paths = seen.get(stage) ?? [];
    if (paths.some(other => other === key || other.startsWith(key + '/') || key.startsWith(other + '/'))) throw new Error('Conflicting injections');
    seen.set(stage, [...paths, key]);
    const content = text(entry.content, 'injection content', INJECTION_LIMIT, true);
    total += Buffer.byteLength(content);
    if (total > INJECTIONS_LIMIT) throw new Error('Injections are too large');
    return { stage, file, content };
  });
}

export function parseSuite(doc: unknown): Suite {
  fields(doc, 'name repeats tasks version');
  if (doc.version !== STANDARD || !Array.isArray(doc.tasks)) throw new Error('Expected a 1.0 task manifest');
  const repeats = positive(doc.repeats, 100, 'repeats');
  if (repeats < 3) throw new Error('At least three repeats are required');
  if (doc.tasks.length > 200) throw new Error('Too many tasks');
  const ids = new Set<string>();
  const tasks = doc.tasks.map((raw: unknown): Task => {
    const recovery = !!raw && typeof raw === 'object' && 'track' in raw && raw.track === 'recovery';
    fields(raw, recovery ? 'id rollback stages timeoutSeconds track' : 'id stages timeoutSeconds track', ['family', 'topics', 'interaction', 'injections']);
    const id = label(raw.id, 'task ID');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id) || ids.has(id)) throw new Error('Invalid or duplicate task ID');
    ids.add(id);
    const track = TRACKS.find(t => t === raw.track);
    if (!track) throw new Error('Unknown track');
    const stages = raw.stages;
    const min = ['long-horizon', 'recovery', 'coordination'].includes(track) ? 2 : 1;
    if (!Array.isArray(stages) || stages.length < min || stages.length > 50) throw new Error(`Invalid stages for ${id}`);
    for (const stage of stages) text(stage, `stage of ${id}`);
    // Before stage 2 the whole checkout returns to the base tree: every edit and extra file is lost.
    if (recovery && raw.rollback !== true) throw new Error('A recovery task needs rollback: true');
    let family: string | undefined;
    if (raw.family !== undefined) {
      family = label(raw.family, 'family');
      if (!NAME.test(family)) throw new Error('Invalid family');
    }
    const topics = raw.topics === undefined ? undefined : parseTopics(raw.topics);
    const interaction = raw.interaction === undefined ? undefined : parseInteraction(raw.interaction, stages.length, topics);
    const injections = raw.injections === undefined ? undefined : parseInjections(raw.injections, stages.length);
    return { id, track, stages: [...stages] as string[], ...(recovery ? { rollback: true as const } : {}), ...(family ? { family } : {}),
      ...(topics ? { topics } : {}), ...(interaction ? { interaction } : {}), ...(injections ? { injections } : {}),
      timeoutSeconds: positive(raw.timeoutSeconds, 604800, 'task time limit') };
  });
  for (const track of TRACKS) if (!tasks.some(t => t.track === track)) throw new Error(`Missing track ${track}`);
  return { version: STANDARD, name: label(doc.name, 'suite name'), repeats, tasks };
}

export type LoadedSuite = { suite: Suite; root: string; suiteHash: string };

/**
 * Fingerprint everything that decides a trial or its grade: the normalized
 * manifest (stages, topics, required and optional answers, injections, the
 * rollback flag, families), every base tree and every grade. Each field is length-prefixed,
 * so file boundaries and names stay unambiguous. Files beside the task
 * directories (a reference participant, notes) decide nothing and stay out.
 */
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
    // An injection the base tree itself could never receive is a bad manifest, not a participant failure.
    for (const { file } of task.injections ?? []) {
      const parts = file.split('/');
      for (const [index, part] of parts.entries()) {
        const stat = await lstat(path.join(root, task.id, 'base', ...parts.slice(0, index), part)).catch(() => undefined);
        if (!stat) break;
        if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Injection ${file} does not fit the base of ${task.id}`);
      }
    }
    await visit(`${task.id}/base`, true);
    await visit(`${task.id}/grade.cjs`, false);
  }
  return { suite, root, suiteHash: hash.digest('hex') };
}
