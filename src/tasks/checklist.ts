import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDir } from '../util/fs.js';
import type { Checker } from './check.js';
import type { ChecklistItem, TestFilesCommand } from './types.js';

/*
 * Checklist tasks (docs/checklist.md): an ordinary task whose task.yaml also
 * lists 5 to 9 items, each proven by hidden test files of its own. Nothing
 * here reaches an arm; it is read by the grader, validate and the figures.
 */

export const ITEMS_MIN = 5;
export const ITEMS_MAX = 9;
const ITEM_KEYS = ['id', 'title', 'tests'];

/**
 * `items:` of task.yaml: ids i1..iN in order, a title, and the hidden test
 * files as plain paths under hidden/, no file in two items. Returns undefined
 * when the key is absent; problems go to the checker.
 */
export function parseItems(v: unknown, c: Checker): ChecklistItem[] | undefined {
  if (v === undefined || v === null) {
    // an `items:` left empty is a checklist task gone wrong, never an ordinary task
    c.fail('items', 'is empty: a checklist task lists its 5 to 9 items here; an ordinary task has no items key');
    return undefined;
  }
  if (!Array.isArray(v)) {
    c.fail('items', 'must be a list of { id, title, tests }');
    return undefined;
  }
  if (v.length < ITEMS_MIN || v.length > ITEMS_MAX) c.fail('items', `a checklist task has ${ITEMS_MIN} to ${ITEMS_MAX} items, this one has ${v.length}`);
  const out: ChecklistItem[] = [];
  const owner = new Map<string, string>();
  for (const [k, raw] of v.entries()) {
    const at = `items[${k}]`;
    const o = c.obj(raw, at);
    if (!o) continue;
    for (const key of Object.keys(o)) if (!ITEM_KEYS.includes(key)) c.fail(`${at}.${key}`, `is not an item key (${ITEM_KEYS.join(', ')})`);
    const id = c.str(o, 'id', `${at}.id`);
    const want = `i${k + 1}`;
    // the position names the item: a reader of the issue's numbered list finds item 3 as i3
    if (id !== undefined && id !== want) c.fail(`${at}.id`, `must be "${want}": items are numbered i1, i2, … in order, got "${id}"`);
    const title = c.str(o, 'title', `${at}.title`);
    const tests = c.strList(o.tests, `${at}.tests`);
    if (tests && !tests.length) c.fail(`${at}.tests`, 'names no test file: every item is proven by at least one hidden test file');
    for (const t of tests ?? []) {
      const why = testPathProblem(t);
      if (why) {
        c.fail(`${at}.tests`, `"${t}" ${why}`);
        continue;
      }
      const prev = owner.get(t);
      if (prev) c.fail(`${at}.tests`, `"${t}" is also a test of ${prev}: every hidden test file belongs to exactly one item`);
      else owner.set(t, id ?? want);
    }
    if (id && title && tests?.length) out.push({ id, title, tests: [...tests] });
  }
  return out;
}

/**
 * Why a path in `tests:` or `support:` is not a plain file under hidden/.
 * The grader names these files to a command, so nothing in them may read as
 * an option (a segment starting with -) or hide a character a reader cannot see.
 */
export function testPathProblem(t: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) return 'must not hold a control character';
  if (path.isAbsolute(t) || t.startsWith('/')) return 'must be a path from the task folder, not an absolute one';
  const segs = t.split('/');
  if (segs.includes('..') || segs.includes('.')) return 'must be a plain path, without . or ..';
  if (segs.some((x) => x === '')) return 'must not hold an empty segment (// or a trailing /)';
  if (segs.some((x) => x.startsWith('-'))) return 'must not have a segment starting with -, which a command would read as an option';
  if (/[*?[\]{}]/.test(t)) return 'must name one file, without globs';
  if (segs[0] !== 'hidden' || segs.length < 2) return 'must be a file under hidden/';
  return null;
}

/**
 * `support:` of task.yaml: the hidden files that are no item's (a helper, a
 * data file), laid over the branch for every item. With the items' tests they
 * must name every file under hidden/: nothing in hidden/ is left unaccounted.
 */
export function parseSupport(v: unknown, items: ChecklistItem[] | undefined, c: Checker): string[] | undefined {
  if (v === undefined) return undefined;
  if (!items) {
    c.fail('support', 'goes with items: (a checklist task)');
    return undefined;
  }
  const list = c.strList(v, 'support');
  if (!list) return undefined;
  if (v === null || !list.length) c.fail('support', 'is empty: leave the key out when every hidden file is an item\'s');
  const owned = new Map(items.flatMap((i) => i.tests.map((t) => [t, i.id] as const)));
  const seen = new Set<string>();
  for (const f of list) {
    const why = testPathProblem(f);
    if (why) c.fail('support', `"${f}" ${why}`);
    else if (owned.has(f)) c.fail('support', `"${f}" is a test of ${owned.get(f)}: a file is an item's or support, not both`);
    else if (seen.has(f)) c.fail('support', `lists "${f}" more than once`);
    seen.add(f);
  }
  return list;
}

/**
 * The fixture's test_files command with an item's files. For node's own
 * runner, `--` goes before them, so a file can never be read as an option;
 * other runners read what follows `--` in their own ways, and the loader
 * refuses a path segment starting with - for every runner.
 */
export function itemArgv(t: TestFilesCommand, files: string[]): string[] {
  const nodeTest = path.basename(t.command[0] ?? '') === 'node' && t.command.includes('--test');
  return t.command.flatMap((a) => (a === '{files}' ? (nodeTest ? ['--', ...files] : files) : [a]));
}

/** An item's test file as the grader runs it: its path in the repository, where hidden/ is laid at the root. */
export function repoPathOf(test: string): string {
  return test.slice('hidden/'.length);
}

/**
 * What the hidden files say about the items: every listed file exists, and
 * every file under hidden/ is an item's test or listed in support:.
 * `hiddenFiles` are the paths under hidden/ (as the repository has them once
 * laid over).
 */
export function itemFileProblems(items: ChecklistItem[], support: string[], hiddenFiles: string[]): string[] {
  const out: string[] = [];
  const present = new Set(hiddenFiles);
  const named = new Set([...items.flatMap((i) => i.tests), ...support].map(repoPathOf));
  for (const i of items) for (const t of i.tests) if (!present.has(repoPathOf(t))) out.push(`items: ${i.id} names ${t}, which is not in hidden/`);
  for (const f of support) if (!present.has(repoPathOf(f))) out.push(`support: names ${f}, which is not in hidden/`);
  const stray = hiddenFiles.filter((f) => !named.has(f));
  if (stray.length) out.push(`items: hidden file${stray.length === 1 ? '' : 's'} neither an item's test nor in support: ${stray.map((f) => `hidden/${f}`).join(', ')}`);
  return out;
}

/** The partial solution for an item: the reference with only that item left out. */
export const PARTIAL_DIR = 'partial';
export const PARTIAL_FILE = /^without-(.+)\.patch$/;

/** A checklist task's partial solutions, by the item id their name gives; null when there is no partial/ folder. */
export async function partialPatches(dir: string): Promise<Record<string, string> | null> {
  if (!(await isDir(dir))) return null;
  const out: Record<string, string> = {};
  for (const f of (await readdir(dir)).sort()) {
    const m = PARTIAL_FILE.exec(f);
    if (m) out[m[1]!] = path.join(dir, f);
  }
  return out;
}
