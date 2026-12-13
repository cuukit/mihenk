import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDir } from '../util/fs.js';
import { matchesAny } from '../util/glob.js';
import type { Checker } from './check.js';
import type { ChecklistItem, Fixture } from './types.js';

/*
 * Checklist tasks (docs/checklist.md): an ordinary task whose task.yaml also
 * lists 5 to 9 items, each proven by hidden test files of its own. Nothing
 * here reaches an arm; it is read by the grader, validate and the figures.
 */

export const ITEMS_MIN = 5;
export const ITEMS_MAX = 9;
const ITEM_KEYS = ['id', 'title', 'tests'];

/** A hidden file whose name reads as a test, beside what the fixture's `test_files.match` names. */
const TEST_NAME = /(\.(test|spec)\.[^/]+|-test\.[^/]+)$/;

/**
 * `items:` of task.yaml: ids i1..iN in order, a title, and the hidden test
 * files as plain paths under hidden/, no file in two items. Returns undefined
 * when the key is absent; problems go to the checker.
 */
export function parseItems(v: unknown, c: Checker): ChecklistItem[] | undefined {
  if (v === undefined || v === null) return undefined;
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

function testPathProblem(t: string): string | null {
  if (path.isAbsolute(t) || t.startsWith('/')) return 'must be a path from the task folder, not an absolute one';
  if (t.split('/').includes('..') || t.split('/').includes('.')) return 'must be a plain path, without . or ..';
  if (/[*?[\]{}]/.test(t)) return 'must name one file, without globs';
  if (!t.startsWith('hidden/') || t === 'hidden/') return 'must be a file under hidden/';
  return null;
}

/** An item's test file as the grader runs it: its path in the repository, where hidden/ is laid at the root. */
export function repoPathOf(test: string): string {
  return test.slice('hidden/'.length);
}

/** Whether a hidden file (its path in the repository) is a test file, which some item must own. */
export function isHiddenTestFile(rel: string, fixture: Pick<Fixture, 'testFiles'>): boolean {
  return TEST_NAME.test(path.posix.basename(rel)) || (!!fixture.testFiles?.match?.length && matchesAny(rel, fixture.testFiles.match));
}

/**
 * What the hidden files say about the items: every listed file exists, and
 * every hidden test file is owned by an item. `hiddenFiles` are the paths
 * under hidden/ (as the repository has them once laid over).
 */
export function itemFileProblems(items: ChecklistItem[], hiddenFiles: string[], fixture: Pick<Fixture, 'testFiles'>): string[] {
  const out: string[] = [];
  const present = new Set(hiddenFiles);
  const owned = new Set(items.flatMap((i) => i.tests.map(repoPathOf)));
  for (const i of items) for (const t of i.tests) if (!present.has(repoPathOf(t))) out.push(`items: ${i.id} names ${t}, which is not in hidden/`);
  const unowned = hiddenFiles.filter((f) => isHiddenTestFile(f, fixture) && !owned.has(f));
  if (unowned.length) out.push(`items: hidden test file${unowned.length === 1 ? '' : 's'} owned by no item: ${unowned.map((f) => `hidden/${f}`).join(', ')}`);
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
