import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { exists, hashTree, isDir, sha256 } from '../util/fs.js';
import { Checker, TaskFormatError } from './check.js';
import { hiddenHash, SEALED_FILE } from './seal.js';
import {
  AREAS,
  COMPLEXITIES,
  KINDS,
  SETS,
  type Fixture,
  type HiddenSource,
  type LoadedFixture,
  type LoadedTask,
  type TaskRepo,
  type TaskSpec,
} from './types.js';

const ID = /^[a-z0-9][a-z0-9._-]*$/;

async function readYaml(file: string, problems: string[]): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    problems.push(`${file}: the file is missing`);
    return undefined;
  }
  try {
    return YAML.parse(text);
  } catch (e) {
    problems.push(`${file}: not valid YAML: ${(e as Error).message.split('\n')[0]}`);
    return undefined;
  }
}

export function parseFixture(doc: unknown, file: string): { spec?: Fixture; errors: string[] } {
  const c = new Checker(file);
  const o = c.obj(doc, '');
  if (!o) return { errors: c.errors };
  const id = c.str(o, 'id');
  if (id && !ID.test(id)) c.fail('id', `"${id}" must be lowercase letters, digits, dots, dashes or underscores`);
  const install = c.argvList(o.install, 'install', true);
  const test = c.argv(o.test, 'test');
  const gate = c.argvList(o.gate, 'gate', false);
  let run: Fixture['run'];
  if (o.run !== undefined && o.run !== null) {
    const r = c.obj(o.run, 'run');
    if (r) {
      const command = c.argv(r.command, 'run.command');
      const port = c.num(r, 'port', 'run.port');
      if (port !== undefined && (!Number.isInteger(port) || port > 65535)) c.fail('run.port', `must be a port number, got ${port}`);
      if (command && port !== undefined) run = { command, port };
    }
  }
  const prot = c.strList(o.protected, 'protected');
  for (const k of Object.keys(o)) {
    if (!['id', 'install', 'test', 'gate', 'run', 'protected'].includes(k)) c.fail(k, 'is not a fixture key');
  }
  if (c.errors.length || !id || !install || !test || !gate || !prot) return { errors: c.errors };
  return { spec: { id, install, test, gate, ...(run ? { run } : {}), protected: prot }, errors: [] };
}

export function parseTask(doc: unknown, file: string): { spec?: TaskSpec; errors: string[] } {
  const c = new Checker(file);
  const o = c.obj(doc, '');
  if (!o) return { errors: c.errors };
  const id = c.str(o, 'id');
  if (id && !ID.test(id)) c.fail('id', `"${id}" must be lowercase letters, digits, dots, dashes or underscores`);
  const title = c.str(o, 'title');
  const fixture = c.str(o, 'fixture');
  const set = c.oneOf(o, 'set', SETS);
  const t = c.obj(o.tags, 'tags');
  const complexity = t && c.oneOf(t, 'complexity', COMPLEXITIES, 'tags.complexity');
  const area = t && c.oneOf(t, 'area', AREAS, 'tags.area');
  const kind = t && c.oneOf(t, 'kind', KINDS, 'tags.kind');
  const expect = c.oneOf(o, 'expect', ['solved', 'asked'] as const);
  const b = c.obj(o.budget, 'budget');
  const minutes = b && c.num(b, 'minutes', 'budget.minutes');
  const usd = b && c.num(b, 'usd', 'budget.usd', true);
  let grade: TaskSpec['grade'] = null;
  if (o.grade === undefined || o.grade === null) {
    if (expect === 'solved') c.fail('grade', 'is missing: a task that expects "solved" needs grade.hidden');
  } else {
    const g = c.obj(o.grade, 'grade');
    const hidden = g && c.argv(g.hidden, 'grade.hidden');
    if (hidden) grade = { hidden };
  }
  if (set === 'trap' && expect && expect !== 'asked') c.fail('expect', 'a task in the trap set must expect "asked"');
  if (set && set !== 'trap' && expect === 'asked') c.fail('expect', `only a trap may expect "asked"; this task is in the ${set} set`);
  for (const k of Object.keys(o)) {
    if (!['id', 'title', 'fixture', 'set', 'tags', 'expect', 'budget', 'grade'].includes(k)) c.fail(k, 'is not a task key');
  }
  if (c.errors.length || !id || !title || !fixture || !set || !complexity || !area || !kind || !expect || !minutes) {
    return { errors: c.errors };
  }
  return {
    spec: {
      id,
      title,
      fixture,
      set,
      tags: { complexity, area, kind },
      expect,
      budget: { minutes, ...(usd !== undefined ? { usd } : {}) },
      grade,
    },
    errors: [],
  };
}

async function loadFixture(root: string, name: string, problems: string[]): Promise<LoadedFixture | undefined> {
  const dir = path.join(root, 'fixtures', name);
  if (!(await isDir(dir))) {
    problems.push(`${path.join(root, 'fixtures')}: no fixture named "${name}"`);
    return undefined;
  }
  const file = path.join(dir, 'fixture.yaml');
  const doc = await readYaml(file, problems);
  if (doc === undefined) return undefined;
  const { spec, errors } = parseFixture(doc, file);
  problems.push(...errors);
  if (!spec) return undefined;
  if (spec.id !== name) problems.push(`${file}: id: "${spec.id}" must match the directory name "${name}"`);
  const repoDir = path.join(dir, 'repo');
  if (!(await isDir(repoDir))) {
    problems.push(`${dir}: repo/ is missing`);
    return undefined;
  }
  if (exists(path.join(repoDir, '.git'))) problems.push(`${repoDir}: must be a plain source tree without .git`);
  const hash = sha256(`${await readFile(file, 'utf8')}\0${await hashTree(repoDir)}`);
  return { spec, dir, repoDir, hash };
}

async function listPatches(dir: string): Promise<LoadedTask['solutions']> {
  const out: LoadedTask['solutions'] = { reference: null, alt: [], wrong: [] };
  if (!(await isDir(dir))) return out;
  for (const f of (await readdir(dir)).sort()) {
    const p = path.join(dir, f);
    if (f === 'reference.patch') out.reference = p;
    else if (/^alt-.+\.patch$/.test(f)) out.alt.push(p);
    else if (/^wrong-.+\.patch$/.test(f)) out.wrong.push(p);
  }
  return out;
}

export type LoadOptions = {
  /** Load only these tasks (they must be listed in taskset.yaml). */
  only?: string[];
};

/** Read and check a task repository. Every problem is reported at once. */
export async function loadTaskRepo(rootArg: string, opts: LoadOptions = {}): Promise<TaskRepo> {
  const root = path.resolve(rootArg);
  const problems: string[] = [];
  const tsFile = path.join(root, 'taskset.yaml');
  const doc = await readYaml(tsFile, problems);
  if (doc === undefined) throw new TaskFormatError(problems);
  const c = new Checker(tsFile);
  const o = c.obj(doc, '') ?? {};
  const version = typeof o.version === 'number' ? String(o.version) : c.str(o, 'version');
  const canary = c.str(o, 'canary');
  if (canary && canary.length < 12) c.fail('canary', 'must be at least 12 characters so it cannot appear by chance');
  const ids = c.strList(o.tasks, 'tasks') ?? [];
  if (!Array.isArray(o.tasks)) c.fail('tasks', 'must be a list of task ids');
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) c.fail('tasks', `lists ${[...new Set(dup)].join(', ')} more than once`);
  problems.push(...c.errors);

  const wanted = opts.only?.length ? opts.only : ids;
  for (const w of wanted) if (!ids.includes(w)) problems.push(`${tsFile}: tasks: "${w}" is not listed`);

  const fixtures = new Map<string, LoadedFixture>();
  const tasks = new Map<string, LoadedTask>();
  for (const id of wanted.filter((w) => ids.includes(w))) {
    const dir = path.join(root, 'tasks', id);
    if (!(await isDir(dir))) {
      problems.push(`${path.join(root, 'tasks')}: no directory for listed task "${id}"`);
      continue;
    }
    const file = path.join(dir, 'task.yaml');
    const tdoc = await readYaml(file, problems);
    if (tdoc === undefined) continue;
    const { spec, errors } = parseTask(tdoc, file);
    problems.push(...errors);
    if (!spec) continue;
    if (spec.id !== id) problems.push(`${file}: id: "${spec.id}" must match the directory name "${id}"`);
    let issue = '';
    try {
      issue = await readFile(path.join(dir, 'issue.md'), 'utf8');
      if (!issue.trim()) problems.push(`${path.join(dir, 'issue.md')}: is empty`);
    } catch {
      problems.push(`${path.join(dir, 'issue.md')}: the file is missing`);
    }
    let hidden: HiddenSource = { kind: 'none' };
    const plain = path.join(dir, 'hidden');
    const sealed = path.join(dir, SEALED_FILE);
    if (await isDir(plain)) hidden = { kind: 'plain', dir: plain };
    else if (exists(sealed)) hidden = { kind: 'sealed', file: sealed };
    if (hidden.kind === 'plain' && exists(sealed)) problems.push(`${dir}: has both hidden/ and ${SEALED_FILE}; keep one`);
    if (hidden.kind === 'none' && spec.grade) problems.push(`${dir}: grade.hidden is set but there is no hidden/ or ${SEALED_FILE}`);
    let fixture = fixtures.get(spec.fixture);
    if (!fixture) {
      fixture = await loadFixture(root, spec.fixture, problems);
      if (fixture) fixtures.set(spec.fixture, fixture);
    }
    if (!fixture) continue;
    let hHash: string;
    try {
      hHash = await hiddenHash(hidden);
    } catch (e) {
      problems.push(`${dir}: cannot fingerprint the sealed hidden tests: ${(e as Error).message}`);
      continue;
    }
    const taskYaml = await readFile(file, 'utf8');
    const hash = sha256([issue, taskYaml, hHash, fixture.hash].join('\0'));
    tasks.set(id, { spec, dir, issue, hidden, fixture, hash, solutions: await listPatches(path.join(dir, 'solutions')) });
  }
  if (problems.length) throw new TaskFormatError(problems);
  const all = ids.filter((id) => tasks.has(id) || !opts.only?.length);
  // the fingerprint always covers the whole listed set, even for a partial load
  const fingerprint = opts.only?.length ? await fullFingerprint(root, version!, ids, tasks) : fingerprintOf(version!, all.map((id) => [id, tasks.get(id)!.hash]));
  return { root, version: version!, canary: canary!, taskIds: wanted, tasks, fixtures, fingerprint };
}

export function fingerprintOf(version: string, entries: [string, string][]): string {
  const lines = entries.map(([id, h]) => `${id} ${h}`).sort();
  return sha256(`mihenk-taskset\0${version}\0${lines.join('\n')}`);
}

async function fullFingerprint(root: string, version: string, ids: string[], loaded: Map<string, LoadedTask>): Promise<string> {
  const missing = ids.filter((id) => !loaded.has(id));
  if (!missing.length) return fingerprintOf(version, ids.map((id) => [id, loaded.get(id)!.hash]));
  const full = await loadTaskRepo(root);
  return full.fingerprint;
}
