import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { exists, hashTree, isDir, listFiles, sha256 } from '../util/fs.js';
import { Checker, TaskFormatError } from './check.js';
import { needsOf } from '../merge/needs.js';
import { hiddenHash, listSolutions, SEALED_FILE, SEALED_SOLUTIONS_FILE } from './seal.js';
import {
  AREAS,
  BROWSER_TOOLS,
  COMPLEXITIES,
  FILE_PLACEHOLDER,
  FILES_PLACEHOLDER,
  KINDS,
  SETS,
  SOURCE_KEYS,
  type BrowserTool,
  type Fixture,
  type FixtureSource,
  type SourceInfo,
  type HiddenSource,
  type Journey,
  type LoadedFixture,
  type LoadedTask,
  type MergeBatch,
  type MergeJourneys,
  type TaskRepo,
  type TaskSpec,
  type TestFilesCommand,
} from './types.js';

const ID = /^[a-z0-9][a-z0-9._-]*$/;
/** A full commit sha, as git prints it: an abbreviation could name another commit tomorrow. */
export const SHA40 = /^[0-9a-f]{40}$/;
/** An SPDX licence expression: ids joined by AND, OR, WITH, maybe in parentheses. */
const SPDX = /^\(?[A-Za-z0-9][A-Za-z0-9.+-]*\)?(\s+(AND|OR|WITH)\s+\(?[A-Za-z0-9][A-Za-z0-9.+-]*\)?)*$/;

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

/** Lonca's limits on an argv (`argvSchema` in its config schema): each argument 1 to 1,000 characters, at most 100. */
const TEST_FILE_ARG_MAX = 1000;
const TEST_FILE_ARGS_MAX = 100;
/** Any `{{…}}` placeholder: Lonca refuses each of its own in `gate.rerun_prepare`, and an unknown one could only be a mistake. */
const PLACEHOLDER = /\{\{[^{}]*\}\}/;

export function parseFixture(doc: unknown, file: string): { spec?: Fixture; errors: string[] } {
  const c = new Checker(file);
  const o = c.obj(doc, '');
  if (!o) return { errors: c.errors };
  const id = c.str(o, 'id');
  if (id && !ID.test(id)) c.fail('id', `"${id}" must be lowercase letters, digits, dots, dashes or underscores`);
  const install = c.argvList(o.install, 'install', true);
  const build = o.build !== undefined && o.build !== null ? c.argvList(o.build, 'build', false) : undefined;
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
  let browser: BrowserTool | undefined;
  if (o.browser !== undefined && o.browser !== null) {
    if (!(BROWSER_TOOLS as readonly unknown[]).includes(o.browser)) c.fail('browser', `must be ${BROWSER_TOOLS.join(' or ')}, got ${JSON.stringify(o.browser)}`);
    // without an app there is no page to open, and Lonca refuses an e2e block with no run
    else if (o.run === undefined || o.run === null) c.fail('browser', 'goes with run (the app the browser opens); this fixture has none');
    else browser = o.browser as BrowserTool;
  }
  const prot = c.strList(o.protected, 'protected');
  const unprot = c.strList(o.unprotected, 'unprotected');
  const licenseExcludes = c.strList(o.license_excludes, 'license_excludes') ?? [];
  const timeoutMinutes = c.num(o, 'timeout_minutes', 'timeout_minutes', true);
  let installScripts: boolean | undefined;
  if (o.install_scripts !== undefined && o.install_scripts !== null) {
    if (typeof o.install_scripts !== 'boolean') c.fail('install_scripts', 'must be true or false');
    else installScripts = o.install_scripts;
  }
  let testFiles: TestFilesCommand | undefined;
  if (o.test_files !== undefined && o.test_files !== null) {
    const tf = c.obj(o.test_files, 'test_files');
    if (tf) {
      const command = c.argv(tf.command, 'test_files.command');
      const match = c.strList(tf.match, 'test_files.match');
      for (const k of Object.keys(tf)) if (!['command', 'match'].includes(k)) c.fail(`test_files.${k}`, 'is not a test_files key (command, match)');
      const holes = command?.filter((a) => a === FILES_PLACEHOLDER).length ?? 0;
      if (command && holes !== 1) c.fail('test_files.command', `must hold exactly one element "${FILES_PLACEHOLDER}", where the test files go; it holds ${holes}`);
      if (command && holes === 1 && match) testFiles = { command, ...(match.length ? { match } : {}) };
    }
  }
  let testFile: string[] | undefined;
  if (o.test_file !== undefined && o.test_file !== null) {
    const command = c.argv(o.test_file, 'test_file');
    // what Lonca's argv schema refuses, refused here, so a fixture never yields a config Lonca will not load
    const bad = command?.findIndex((a) => a.length === 0 || a.length > TEST_FILE_ARG_MAX) ?? -1;
    if (command && command.length > TEST_FILE_ARGS_MAX) c.fail('test_file', `must hold at most ${TEST_FILE_ARGS_MAX} arguments, got ${command.length}`);
    else if (bad >= 0) c.fail(`test_file[${bad}]`, `must be 1 to ${TEST_FILE_ARG_MAX} characters, got ${command![bad]!.length}`);
    else if (command && !command.some((a) => a.includes(FILE_PLACEHOLDER))) c.fail('test_file', `must hold "${FILE_PLACEHOLDER}" in an element, where the test file's path goes`);
    else if (command) testFile = command;
    // Lonca reads it as part of the gate: without gate commands it would be dropped without a word
    if (!gate?.length) c.fail('test_file', 'goes with gate commands (it is written as the gate\'s rerun_spec); this fixture has none');
  }
  let testPrepare: string[] | undefined;
  if (o.test_prepare !== undefined && o.test_prepare !== null) {
    const command = c.argv(o.test_prepare, 'test_prepare');
    const bad = command?.findIndex((a) => a.length === 0 || a.length > TEST_FILE_ARG_MAX) ?? -1;
    const hole = command?.findIndex((a) => PLACEHOLDER.test(a)) ?? -1;
    if (command && command.length > TEST_FILE_ARGS_MAX) c.fail('test_prepare', `must hold at most ${TEST_FILE_ARGS_MAX} arguments, got ${command.length}`);
    else if (bad >= 0) c.fail(`test_prepare[${bad}]`, `must be 1 to ${TEST_FILE_ARG_MAX} characters, got ${command![bad]!.length}`);
    // Lonca refuses every placeholder in gate.rerun_prepare: it runs once per checkout, for no file in particular
    else if (hole >= 0) c.fail(`test_prepare[${hole}]`, `must hold no placeholder ({{…}}): it runs once per checkout, before any test file; got "${command![hole]}"`);
    else if (command) testPrepare = command;
    // a prepare with nothing to run after it is a mistake, and Lonca would read it for no command
    if (o.test_file === undefined || o.test_file === null) c.fail('test_prepare', 'goes with test_file (it readies the checkout that command runs in); this fixture has none');
  }
  let source: FixtureSource | undefined;
  if (o.source !== undefined && o.source !== null) {
    const so = c.obj(o.source, 'source');
    if (so) {
      const url = c.str(so, 'git', 'source.git');
      const license = c.str(so, 'license', 'source.license');
      if (license && !SPDX.test(license.trim())) c.fail('source.license', `must be an SPDX licence id or expression such as MIT or Apache-2.0, got "${license}"`);
      if (url && /\s/.test(url.trim())) c.fail('source.git', `must be one git URL, got "${url}"`);
      for (const k of Object.keys(so)) if (!['git', 'license'].includes(k)) c.fail(`source.${k}`, 'is not a source key (git, license)');
      if (url && license) source = { git: url.trim(), license: license.trim() };
    }
  }
  for (const k of Object.keys(o)) {
    if (!['id', 'install', 'build', 'test', 'gate', 'run', 'browser', 'protected', 'unprotected', 'timeout_minutes', 'install_scripts', 'source', 'license_excludes', 'test_files', 'test_file', 'test_prepare'].includes(k)) c.fail(k, 'is not a fixture key');
  }
  // only a fetched repository can hold material under another licence; a repo/ fixture is the task set's own
  if (licenseExcludes.length && !source) c.fail('license_excludes', 'goes with source: (a git-sourced fixture); a repo/ fixture is the task set\'s own work');
  if (c.errors.length || !id || !install || !test || !gate || !prot || !unprot) return { errors: c.errors };
  return {
    spec: {
      id,
      install,
      ...(build?.length ? { build } : {}),
      test,
      gate,
      ...(run ? { run } : {}),
      ...(browser ? { browser } : {}),
      protected: prot,
      ...(unprot.length ? { unprotected: unprot } : {}),
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      ...(installScripts !== undefined ? { installScripts } : {}),
      ...(source ? { source } : {}),
      ...(licenseExcludes.length ? { licenseExcludes } : {}),
      ...(testFiles ? { testFiles } : {}),
      ...(testFile ? { testFile } : {}),
      ...(testPrepare ? { testPrepare } : {}),
    },
    errors: [],
  };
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
  const unprot = c.strList(o.unprotected, 'unprotected') ?? [];
  let base: string | undefined;
  if (o.base !== undefined && o.base !== null) {
    if (typeof o.base !== 'string' || !SHA40.test(o.base)) c.fail('base', `must be the full 40-character lowercase hex sha of the upstream commit, got ${describeValue(o.base)}`);
    else base = o.base;
  }
  const has = (k: string) => o[k] !== undefined && o[k] !== null;
  const install = has('install') ? c.argvList(o.install, 'install', true) : undefined;
  const build = has('build') ? c.argvList(o.build, 'build', true) : undefined;
  const test = has('test') ? c.argv(o.test, 'test') : undefined;
  const gate = has('gate') ? c.argvList(o.gate, 'gate', false) : undefined;
  const prot = has('protected') ? c.strList(o.protected, 'protected') : undefined;
  const timeoutMinutes = c.num(o, 'timeout_minutes', 'timeout_minutes', true);
  const canaryExempt = c.strList(o.canary_exempt, 'canary_exempt') ?? [];
  for (const p of canaryExempt) {
    if (p.startsWith('/') || p.split('/').includes('..') || p.includes('*')) c.fail('canary_exempt', `"${p}" must be a plain path under hidden/, without globs or ..`);
  }
  let gateRedAtBase: boolean | undefined;
  if (has('gate_red_at_base')) {
    if (typeof o.gate_red_at_base !== 'boolean') c.fail('gate_red_at_base', 'must be true or false');
    else gateRedAtBase = o.gate_red_at_base;
  }
  let heldout: boolean | undefined;
  if (has('heldout')) {
    if (typeof o.heldout !== 'boolean') c.fail('heldout', 'must be true or false');
    else if (o.heldout && set !== 'trap') c.fail('heldout', `marks a trap held out; a ${set ?? 'scoring'} task is held out with set: heldout`);
    else heldout = o.heldout;
  }
  if (set === 'trap' && expect && expect !== 'asked') c.fail('expect', 'a task in the trap set must expect "asked"');
  if (set && set !== 'trap' && expect === 'asked') c.fail('expect', `only a trap may expect "asked"; this task is in the ${set} set`);
  for (const k of Object.keys(o)) {
    if (!TASK_KEYS.includes(k)) c.fail(k, 'is not a task key');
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
      ...(unprot.length ? { unprotected: unprot } : {}),
      ...(base ? { base } : {}),
      ...(install ? { install } : {}),
      ...(build ? { build } : {}),
      ...(test ? { test } : {}),
      ...(gate ? { gate } : {}),
      ...(prot ? { protected: prot } : {}),
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      ...(canaryExempt.length ? { canaryExempt } : {}),
      ...(gateRedAtBase !== undefined ? { gateRedAtBase } : {}),
      ...(heldout ? { heldout } : {}),
      ...('items' in o ? { retiredChecklist: true as const } : {}),
    },
    errors: [],
  };
}

const TASK_KEYS = [
  'id',
  'title',
  'fixture',
  'set',
  'tags',
  'expect',
  'budget',
  'grade',
  'unprotected',
  'base',
  'install',
  'build',
  'test',
  'gate',
  'protected',
  'timeout_minutes',
  'canary_exempt',
  'gate_red_at_base',
  'heldout',
  // the retired checklist's keys (docs/design.md, "Retired measurements"): accepted and read by nothing, so an old task keeps its text and its hash
  'items',
  'support',
];

function describeValue(v: unknown): string {
  return typeof v === 'string' ? `"${v}"` : v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'a mapping' : `${typeof v} ${String(v)}`;
}

/**
 * SOURCE.md's front matter (a YAML block between `---` lines at the top),
 * the provenance of a real task: repo, license, pr, issue, merged, base, fix.
 * Absent front matter is null; a malformed one is an error.
 */
export function parseSourceFrontMatter(text: string, file: string): { info: SourceInfo | null; errors: string[] } {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  if (!m) return { info: null, errors: [] };
  const c = new Checker(file);
  let doc: unknown;
  try {
    doc = YAML.parse(m[1]!);
  } catch (e) {
    return { info: null, errors: [`${file}: front matter: not valid YAML: ${(e as Error).message.split('\n')[0]}`] };
  }
  if (doc === null || doc === undefined) return { info: {}, errors: [] };
  const o = c.obj(doc, 'front matter');
  if (!o) return { info: null, errors: c.errors };
  const info: SourceInfo = {};
  for (const [k, v] of Object.entries(o)) {
    if (!(SOURCE_KEYS as readonly string[]).includes(k)) {
      c.fail(`front matter: ${k}`, `is not a SOURCE.md key (${SOURCE_KEYS.join(', ')})`);
      continue;
    }
    if (v === null || v === undefined) continue;
    let s: string;
    if (typeof v === 'string') s = v.trim();
    else if (typeof v === 'number' && (k === 'pr' || k === 'issue')) s = String(v);
    else if (v instanceof Date && k === 'merged') s = v.toISOString().slice(0, 10);
    else {
      c.fail(`front matter: ${k}`, `must be a string, got ${describeValue(v)}`);
      continue;
    }
    if ((k === 'base' || k === 'fix') && !SHA40.test(s)) c.fail(`front matter: ${k}`, `must be a full 40-character lowercase hex sha, got "${s}"`);
    if (k === 'merged' && !/^\d{4}-\d{2}-\d{2}/.test(s)) c.fail('front matter: merged', `must be a date such as 2026-08-14, got "${s}"`);
    info[k as keyof SourceInfo] = s;
  }
  return { info: c.errors.length ? null : info, errors: c.errors };
}

/**
 * The fixture as one task runs it: the task's base commit and its overrides
 * of the commands, the protected list and the limit applied. Its hash covers
 * all of them, so two tasks on two bases never share a cached install
 * decision.
 */
export function fixtureForTask(f: LoadedFixture, t: TaskSpec): LoadedFixture {
  const over: Partial<Fixture> = {
    ...(t.install ? { install: t.install } : {}),
    ...(t.build ? { build: t.build } : {}),
    ...(t.test ? { test: t.test } : {}),
    ...(t.gate ? { gate: t.gate } : {}),
    ...(t.protected ? { protected: t.protected } : {}),
    ...(t.timeoutMinutes !== undefined ? { timeoutMinutes: t.timeoutMinutes } : {}),
    ...(t.gateRedAtBase ? { gateRedAtBase: true } : {}),
  };
  if (!Object.keys(over).length && !t.base) return f;
  return {
    ...f,
    spec: { ...f.spec, ...over },
    ...(t.base ? { base: t.base } : {}),
    hash: sha256(`${f.hash}\0${t.base ?? ''}\0${JSON.stringify(over)}`),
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
  const hashed = hashedFixtureText(await readFile(file, 'utf8'), doc);
  if (typeof hashed !== 'string') {
    problems.push(`${file}: ${hashed.error}`);
    return undefined;
  }
  if (spec.id !== name) problems.push(`${file}: id: "${spec.id}" must match the directory name "${name}"`);
  const repoDir = path.join(dir, 'repo');
  const hasRepo = exists(repoDir);
  if (spec.source) {
    // exactly one of the two: a fetched tree beside a folder would leave it unclear which one runs
    if (hasRepo) {
      problems.push(`${dir}: has both source: in fixture.yaml and a repo/ folder; keep one`);
      return undefined;
    }
    return { spec, dir, repoDir: null, hash: sha256(`mihenk-git-fixture\0${hashed}`) };
  }
  if (!(await isDir(repoDir))) {
    problems.push(`${dir}: repo/ is missing (or name the repository in fixture.yaml: source: { git: <url>, license: <spdx> })`);
    return undefined;
  }
  if (exists(path.join(repoDir, '.git'))) problems.push(`${repoDir}: must be a plain source tree without .git`);
  // the arms are told the tool is installed: that must be true of the repository, not only of the fixture file
  if (spec.browser && !(await declaresPackage(repoDir, spec.browser))) problems.push(`${file}: browser: ${spec.browser} is not a dependency in ${path.join(repoDir, 'package.json')}`);
  const hash = sha256(`${hashed}\0${await hashTree(repoDir)}`);
  return { spec, dir, repoDir, hash };
}

async function declaresPackage(repoDir: string, name: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(path.join(repoDir, 'package.json'), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
    return ['dependencies', 'devDependencies'].some((k) => typeof pkg[k]?.[name] === 'string');
  } catch {
    return false;
  }
}

const TEST_FILES_LINE = /^test_files:.*(?:\r?\n|$)/m;

/**
 * fixture.yaml as its hash reads it: without the `test_files` line. That key
 * only says how the evidence figure runs a list of test files; it changes no
 * outcome and nothing an arm receives, so adding it to a fixture must not
 * change the fixture's hash, the task hashes or the task set's fingerprint
 * (a held-out task's opaque id, resume and compare all read them). It must
 * therefore sit on one top-level line; anything else is refused.
 */
export function hashedFixtureText(text: string, doc: unknown): string | { error: string } {
  if (!doc || typeof doc !== 'object' || !('test_files' in doc)) return text;
  const stripped = text.replace(TEST_FILES_LINE, '');
  const { test_files: _drop, ...rest } = doc as Record<string, unknown>;
  let reparsed: unknown;
  try {
    reparsed = YAML.parse(stripped);
  } catch {
    reparsed = undefined;
  }
  if (TEST_FILES_LINE.test(stripped) || !isDeepStrictEqual(reparsed ?? {}, rest)) {
    return { error: 'test_files: must be written on one line at the top level, such as test_files: { command: [npx, jest, "{files}"] } (the line is kept out of the fixture\'s hash)' };
  }
  return stripped;
}

export type LoadOptions = {
  /** Load only these tasks (they must be listed in taskset.yaml). */
  only?: string[];
  /**
   * With `only`: other listed tasks that have no folder yet do not refuse the
   * load; they are returned in `unwritten` and the set gets no fingerprint.
   * For validating or fetching the tasks written so far; never for a run,
   * whose fingerprint must cover the whole set.
   */
  allowUnwritten?: boolean;
};

/**
 * The task repository's root: the `--tasks` value when given, else
 * MIHENK_TASKS, made absolute (the trespass scan matches both the given and
 * the real spelling). Prefer the environment variable: an argument is visible
 * to every process of the machine in `ps`.
 */
export function tasksRoot(flag?: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const given = flag?.trim() || env.MIHENK_TASKS?.trim();
  if (!given) throw new Error('No task repository: pass --tasks <root> or set MIHENK_TASKS');
  return path.resolve(given);
}

/** Read and check a task repository. Every problem is reported at once. `rootArg` absent: MIHENK_TASKS. */
export async function loadTaskRepo(rootArg: string | undefined, opts: LoadOptions = {}): Promise<TaskRepo> {
  const root = tasksRoot(rootArg);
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
  const quarantine = parseQuarantine(o.quarantine, c);
  for (const q of quarantine) if (ids.includes(q.id)) c.fail('quarantine', `"${q.id}" is also listed in tasks: a quarantined task is never run, list it in one place`);
  const mergeBatches = parseMergeBatches(o.merge_batches, ids, c);
  problems.push(...c.errors);

  const wanted = opts.only?.length ? opts.only : ids;
  for (const w of wanted) {
    if (ids.includes(w)) continue;
    const q = quarantine.find((x) => x.id === w);
    problems.push(q ? `${tsFile}: "${w}" is quarantined (${q.reason}): it is listed, never run` : `${tsFile}: tasks: "${w}" is not listed`);
  }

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
    if (fixture.spec.source && !spec.base) problems.push(`${file}: base: is missing: fixture ${fixture.spec.id} is fetched from ${fixture.spec.source.git}, so the task names the commit it starts from (40-hex sha)`);
    if (!fixture.spec.source && spec.base) problems.push(`${file}: base: only a task on a git-sourced fixture names a base; fixture ${fixture.spec.id} has a repo/ folder`);
    const sourceFile = path.join(dir, 'SOURCE.md');
    let sourceText: string | null = null;
    try {
      sourceText = await readFile(sourceFile, 'utf8');
    } catch {
      if (fixture.spec.source) problems.push(`${sourceFile}: the file is missing: a task from a real repository records its provenance there (repo, licence, PR, issue, merge date, base and fix shas)`);
    }
    let source: SourceInfo | null = null;
    if (sourceText !== null) {
      const fm = parseSourceFrontMatter(sourceText, sourceFile);
      problems.push(...fm.errors);
      source = fm.info;
      if (source?.base && spec.base && source.base !== spec.base) problems.push(`${sourceFile}: front matter: base ${source.base} differs from task.yaml's base ${spec.base}`);
    }
    if (spec.canaryExempt?.length && hidden.kind === 'none') problems.push(`${file}: canary_exempt: names hidden files but the task has no hidden/`);
    const runs = fixtureForTask(fixture, spec);
    let hHash: string;
    try {
      hHash = await hiddenHash(hidden);
    } catch (e) {
      problems.push(`${dir}: cannot fingerprint the sealed hidden tests: ${(e as Error).message}`);
      continue;
    }
    const taskYaml = await readFile(file, 'utf8');
    // SOURCE.md joins the hash only where it exists, so the hashes of tasks without one stay as they were
    const hash = sha256([issue, taskYaml, hHash, runs.hash, ...(sourceText !== null ? [sourceText] : [])].join('\0'));
    const solDir = path.join(dir, 'solutions');
    const solSealed = path.join(dir, SEALED_SOLUTIONS_FILE);
    if ((await isDir(solDir)) && exists(solSealed)) problems.push(`${dir}: has both solutions/ and ${SEALED_SOLUTIONS_FILE}; keep one`);
    tasks.set(id, {
      spec,
      dir,
      issue,
      hidden,
      fixture: runs,
      hash,
      track: fixture.spec.source ? 'real' : 'synthetic',
      source,
      hasSourceFile: sourceText !== null,
      solutions: await listSolutions(solDir),
      sealedSolutions: !(await isDir(solDir)) && exists(solSealed) ? solSealed : null,
    });
    const loaded = tasks.get(id)!;
    // a merge task's change made alone is what its merge batch's rules 3-5 rebuild from (docs/merge-batch.md); sealed, validate checks it
    if (spec.set === 'merge' && !loaded.sealedSolutions) {
      if (!loaded.solutions.reference) problems.push(`${solDir}: a merge task needs solutions/reference.patch (its change on the stack)`);
      if (!loaded.solutions.branch) problems.push(`${solDir}: a merge task needs solutions/branch.patch (its change made alone, on the base or on its needs' branch patches)`);
    }
  }
  problems.push(...mergeBatchTaskProblems(tsFile, mergeBatches, tasks));
  for (const mb of Object.values(mergeBatches)) await loadJourneys(root, mb, problems);
  if (problems.length) throw new TaskFormatError(problems);
  const all = ids.filter((id) => tasks.has(id) || !opts.only?.length);
  // the fingerprint always covers the whole listed set, even for a partial load
  // a partial load may tolerate other listed tasks not written yet, never a named one (that was refused above)
  const unwritten = opts.only?.length && opts.allowUnwritten ? await unwrittenOf(root, ids.filter((id) => !tasks.has(id))) : [];
  if (unwritten.length) return { root, version: version!, canary: canary!, taskIds: wanted, tasks, fixtures, fingerprint: '', unwritten, quarantine, mergeBatches };
  const walked = journeyEntries(mergeBatches);
  const fingerprint = opts.only?.length ? await fullFingerprint(root, version!, ids, tasks, walked) : fingerprintOf(version!, [...all.map((id): [string, string] => [id, tasks.get(id)!.hash]), ...walked]);
  return { root, version: version!, canary: canary!, taskIds: wanted, tasks, fixtures, fingerprint, quarantine, mergeBatches };
}

const MERGE_BATCH_KEYS = ['fixture', 'base', 'tasks', 'conflicts', 'needs', 'journeys'];

/**
 * `merge_batches:` in taskset.yaml (docs/merge-batch.md): every id a listed
 * task, no task in two merge batches (one task, one remote), every pair and
 * every dependency within the batch's own list, and no dependency cycle,
 * which no order of merges could satisfy.
 */
function parseMergeBatches(v: unknown, ids: string[], c: Checker): Record<string, MergeBatch> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) {
    c.fail('merge_batches', 'must map a merge batch name to { fixture, base, tasks, conflicts, needs, journeys }');
    return {};
  }
  const out: Record<string, MergeBatch> = {};
  const owner = new Map<string, string>();
  for (const [name, raw] of Object.entries(v as Record<string, unknown>)) {
    const at = `merge_batches.${name}`;
    if (!ID.test(name)) c.fail(at, 'a merge batch name is lower case letters, digits and dashes');
    const o = c.obj(raw, at);
    if (!o) continue;
    for (const k of Object.keys(o)) if (!MERGE_BATCH_KEYS.includes(k)) c.fail(`${at}.${k}`, `is not a merge batch key (${MERGE_BATCH_KEYS.join(', ')})`);
    const fixture = c.str(o, 'fixture', `${at}.fixture`);
    const base = typeof o.base === 'string' ? o.base.trim() : undefined;
    if (base === undefined) c.fail(`${at}.base`, "is missing: 'repo' for a fixture with a repo/ folder, else the 40-hex upstream commit every task starts from");
    else if (base !== 'repo' && !SHA40.test(base)) c.fail(`${at}.base`, `must be 'repo' or a full 40-character lowercase hex sha, got "${base}"`);
    const tasks = c.strList(o.tasks, `${at}.tasks`);
    if (!tasks) continue;
    if (tasks.length < 2) c.fail(`${at}.tasks`, 'a merge batch holds at least two tasks');
    const dup = tasks.filter((x, i) => tasks.indexOf(x) !== i);
    if (dup.length) c.fail(`${at}.tasks`, `lists ${[...new Set(dup)].join(', ')} more than once`);
    for (const id of tasks) {
      if (!ids.includes(id)) c.fail(`${at}.tasks`, `"${id}" is not a task of this set`);
      const other = owner.get(id);
      if (other && other !== name) c.fail(`${at}.tasks`, `"${id}" is also in merge batch ${other}: a task belongs to one merge batch`);
      owner.set(id, name);
    }
    const inList = (id: string, where: string) => {
      if (!tasks.includes(id)) c.fail(where, `"${id}" is not a task of this merge batch`);
    };
    const conflicts: [string, string][] = [];
    if (o.conflicts !== undefined && o.conflicts !== null) {
      if (!Array.isArray(o.conflicts)) c.fail(`${at}.conflicts`, 'must be a list of pairs of task ids');
      else
        for (const [i, pair] of o.conflicts.entries()) {
          if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => typeof x === 'string') || pair[0] === pair[1]) {
            c.fail(`${at}.conflicts[${i}]`, 'must be a pair of two different task ids');
            continue;
          }
          for (const id of pair as string[]) inList(id, `${at}.conflicts[${i}]`);
          conflicts.push([pair[0] as string, pair[1] as string]);
        }
    }
    const needs: Record<string, string[]> = {};
    if (o.needs !== undefined && o.needs !== null) {
      if (typeof o.needs !== 'object' || Array.isArray(o.needs)) c.fail(`${at}.needs`, 'must map a task id to the task ids it needs');
      else
        for (const [k, list] of Object.entries(o.needs as Record<string, unknown>)) {
          inList(k, `${at}.needs`);
          const deps = c.strList(list, `${at}.needs.${k}`);
          if (!deps) continue;
          for (const d of deps) {
            inList(d, `${at}.needs.${k}`);
            if (d === k) c.fail(`${at}.needs.${k}`, 'a task cannot need itself');
          }
          needs[k] = deps;
        }
    }
    const cycle = needsCycle(needs);
    if (cycle) c.fail(`${at}.needs`, `has a cycle (${cycle.join(' → ')}): no order of merges satisfies it`);
    const journeys = o.journeys === undefined || o.journeys === null ? undefined : parseJourneys(o.journeys, `${at}.journeys`, tasks, c);
    out[name] = { name, fixture: fixture ?? '', base: base ?? '', tasks, conflicts, needs, ...(journeys ? { journeys } : {}) };
  }
  return out;
}

const JOURNEY_KEYS = ['grade', 'starts', 'walks'];

/** `journeys:` of a merge batch, before its folders are read: each walk names two of the batch's issues at least, or it is a task's hidden test. */
function parseJourneys(v: unknown, at: string, tasks: string[], c: Checker): MergeJourneys | undefined {
  const o = c.obj(v, at);
  if (!o) return undefined;
  for (const k of Object.keys(o)) if (!JOURNEY_KEYS.includes(k)) c.fail(`${at}.${k}`, `is not a journeys key (${JOURNEY_KEYS.join(', ')})`);
  const grade = c.argv(o.grade, `${at}.grade`);
  const starts = c.str(o, 'starts', `${at}.starts`);
  const walks: Journey[] = [];
  const map = c.obj(o.walks, `${at}.walks`) ?? {};
  for (const [id, raw] of Object.entries(map)) {
    const here = `${at}.walks.${id}`;
    if (!ID.test(id)) c.fail(here, 'a journey id is lower case letters, digits and dashes');
    if (id === starts) c.fail(here, 'is also the check that the app starts: that one crosses no issue');
    const needs = c.strList(raw, here) ?? [];
    if (new Set(needs).size < 2) c.fail(here, 'a journey crosses at least two issues of the batch');
    for (const k of needs) if (!tasks.includes(k)) c.fail(here, `"${k}" is not a task of this merge batch`);
    walks.push({ id, dir: '', needs, wrong: [] });
  }
  if (!walks.length) c.fail(`${at}.walks`, 'must map at least one journey to the issues it crosses');
  return { grade: grade ?? [], starts: { id: starts ?? '', dir: '' }, walks, hash: '' };
}

/** Reads a batch's journeys from journeys/<batch>/: the files' folders, the wrong solutions each must catch, and the hash over all of it. */
async function loadJourneys(root: string, mb: MergeBatch, problems: string[]): Promise<void> {
  const j = mb.journeys;
  if (!j) return;
  const home = path.join(root, 'journeys', mb.name);
  const hashes: string[] = [];
  for (const x of [j.starts, ...j.walks]) {
    x.dir = path.join(home, x.id);
    const hidden = path.join(x.dir, 'hidden');
    if (!(await isDir(hidden)) || !(await listFiles(hidden)).length) {
      problems.push(`${hidden}: journey "${x.id}" of merge batch ${mb.name} has no files`);
      continue;
    }
    hashes.push(`${x.id} ${await hashTree(hidden)}`);
  }
  for (const w of j.walks) {
    const dir = path.join(w.dir, 'solutions');
    if (!(await isDir(dir))) continue;
    for (const f of (await listFiles(dir)).sort()) {
      const task = mb.tasks.find((id) => f.startsWith(`wrong-${id}-`) && f.endsWith('.patch'));
      if (task) w.wrong.push({ task, file: path.join(dir, f) });
      else problems.push(`${path.join(dir, f)}: a journey's solutions are wrong-<task id>-<name>.patch, for a task of its batch`);
    }
  }
  if (await isDir(home)) {
    const declared = new Set([j.starts.id, ...j.walks.map((w) => w.id)]);
    for (const e of await readdir(home)) if (!e.startsWith('.') && !declared.has(e)) problems.push(`${path.join(home, e)}: is no journey of merge_batches.${mb.name}: nothing would grade it`);
  }
  j.hash = sha256([JSON.stringify([j.grade, j.starts.id, j.walks.map((w) => [w.id, w.needs])]), ...hashes].join('\0'));
}

/** What the set's fingerprint covers besides its tasks. A set without journeys reads as it did before there were any. */
function journeyEntries(mbs: Record<string, MergeBatch>): [string, string][] {
  return Object.values(mbs).flatMap((mb): [string, string][] => (mb.journeys ? [[`journeys/${mb.name}`, mb.journeys.hash]] : []));
}

/** A dependency cycle, as the path that closes it; null when there is none. */
export function needsCycle(needs: Record<string, string[]>): string[] | null {
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state.get(k) === 'done') return null;
    if (state.get(k) === 'open') return [...stack.slice(stack.indexOf(k)), k];
    state.set(k, 'open');
    stack.push(k);
    for (const d of needs[k] ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(k, 'done');
    return null;
  };
  for (const k of Object.keys(needs)) {
    const c = visit(k);
    if (c) return c;
  }
  return null;
}

/** What only the loaded tasks can tell: each is a `merge` task on the batch's fixture and base. */
function mergeBatchTaskProblems(file: string, mbs: Record<string, MergeBatch>, tasks: Map<string, LoadedTask>): string[] {
  const out: string[] = [];
  for (const mb of Object.values(mbs)) {
    for (const id of mb.tasks) {
      const t = tasks.get(id);
      if (!t) continue;
      const at = `${file}: merge_batches.${mb.name}`;
      if (t.spec.set !== 'merge') out.push(`${at}: "${id}" is in the ${t.spec.set} set; a merge batch's tasks have set: merge`);
      if (t.spec.fixture !== mb.fixture) out.push(`${at}: "${id}" runs on fixture ${t.spec.fixture}, the merge batch on ${mb.fixture}: one repository for every task`);
      const want = mb.base === 'repo' ? undefined : mb.base;
      if (t.spec.base !== want) out.push(`${at}: "${id}" starts from ${t.spec.base ?? "the fixture's repo/ folder"}, the merge batch from ${mb.base === 'repo' ? "the fixture's repo/ folder" : mb.base}: one base for every task`);
      for (const k of Object.keys(t.solutions.without ?? {})) {
        // a tree without a task the change needs, or without a later one, never asks for it
        if (!mb.tasks.slice(0, mb.tasks.indexOf(id)).includes(k) || needsOf(mb, id).includes(k)) out.push(`${path.join(t.dir, 'solutions', `without-${k}.patch`)}: names no earlier task of the merge batch that ${id} does without`);
      }
    }
  }
  // alone a merge task means nothing: it is run only by its merge batch
  for (const t of tasks.values()) {
    if (t.spec.set === 'merge' && !Object.values(mbs).some((mb) => mb.tasks.includes(t.spec.id))) out.push(`${file}: "${t.spec.id}" is a merge task in no merge batch (merge_batches:)`);
  }
  return out;
}

/**
 * `quarantine:` in taskset.yaml: tasks that failed admission for a reason of
 * substance, kept on record with the reason, never loaded or run. Each entry
 * is `{ id, reason }` (or a bare id, whose reason then reads "no reason given").
 */
function parseQuarantine(v: unknown, c: Checker): { id: string; reason: string }[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    c.fail('quarantine', 'must be a list of { id, reason }');
    return [];
  }
  const out: { id: string; reason: string }[] = [];
  for (const [i, e] of v.entries()) {
    const id = typeof e === 'string' ? e : e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string' ? (e as { id: string }).id : null;
    const reason = e && typeof e === 'object' && typeof (e as { reason?: unknown }).reason === 'string' ? (e as { reason: string }).reason.trim() : '';
    if (!id || !ID.test(id)) {
      c.fail(`quarantine[${i}]`, 'must name a task id: { id: <task>, reason: <why> }');
      continue;
    }
    if (e && typeof e === 'object') for (const k of Object.keys(e)) if (!['id', 'reason'].includes(k)) c.fail(`quarantine[${i}].${k}`, 'is not a quarantine key (id, reason)');
    if (out.some((q) => q.id === id)) c.fail('quarantine', `lists "${id}" more than once`);
    out.push({ id, reason: reason || 'no reason given' });
  }
  return out;
}

export function fingerprintOf(version: string, entries: [string, string][]): string {
  const lines = entries.map(([id, h]) => `${id} ${h}`).sort();
  return sha256(`mihenk-taskset\0${version}\0${lines.join('\n')}`);
}

async function unwrittenOf(root: string, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) if (!(await isDir(path.join(root, 'tasks', id)))) out.push(id);
  return out;
}

async function fullFingerprint(root: string, version: string, ids: string[], loaded: Map<string, LoadedTask>, walked: [string, string][]): Promise<string> {
  const missing = ids.filter((id) => !loaded.has(id));
  if (!missing.length) return fingerprintOf(version, [...ids.map((id): [string, string] => [id, loaded.get(id)!.hash]), ...walked]);
  const full = await loadTaskRepo(root);
  return full.fingerprint;
}
