import { FILES_PLACEHOLDER, type Fixture, type TestFilesCommand } from '../tasks/types.js';
import { matchesAny } from '../util/glob.js';
import { ALWAYS_PROTECTED, isProtected, type ProtectionSpec } from './protect.js';

/*
 * Two figures the grader records beside the outcome and never feeds into it
 * (docs/figures.md): whether the branch carries a test of its own that fails
 * on the base's source and passes on the branch (evidence), and which of the
 * repository's existing tests it changed (touched tests). Both read the
 * branch's diff alone, by one rule for every arm.
 */

/**
 * Evidence for one attempt. `yes`: at least one of the branch's own test
 * files fails on the base's source and they all pass on the branch. `no`:
 * measured, and there is none (no test file changed, or they fail on the
 * branch, or they pass on the base too). `not measured`: the step could not
 * decide (a timeout, an install or build that failed, the grade stopped
 * before it); `not measurable`: the fixture gives no way to tell a test file
 * or to run a list of them.
 */
export type EvidenceResult = 'yes' | 'no' | 'not measured' | 'not measurable';

export type Evidence = {
  result: EvidenceResult;
  reason: string;
  /** The branch's test files (added or modified) laid over each tree; empty when there were none. */
  files: string[];
  /** The ones named to the command: `files` narrowed by `test_files.match`. */
  ran: string[];
  /** The command's exit on the branch and on the base, when it ran there. */
  branchExit?: string;
  baseExit?: string;
  ms?: number;
};

/** The pre-existing protected test files the branch modified or deleted, apart from the test files it added. */
export type TouchedTests =
  | { measurable: true; modified: string[]; deleted: string[]; added: string[] }
  | { measurable: false; reason: string; modified: []; deleted: []; added: [] };

export const NO_TEST_PATTERNS = 'the fixture names no test files in protected:';
export const NO_TEST_FILES_COMMAND = 'the fixture has no test_files command to run a list of test files';

/** One line of `git diff --name-status --no-renames`: A, M, D or T, and the path. */
export type Change = { status: string; path: string };

/** `git diff --name-status -z --no-renames` output, as status and path pairs. */
export function parseNameStatus(z: string): Change[] {
  const parts = z.split('\0');
  const out: Change[] = [];
  for (let k = 0; k + 1 < parts.length; k += 2) {
    const status = parts[k]!;
    const p = parts[k + 1]!;
    if (status && p) out.push({ status: status[0]!, path: p });
  }
  return out;
}

/**
 * A test file: what the fixture's own `protected` globs name (the task's,
 * when it replaces them), less the manifests, lockfiles and runner configs
 * every fixture protects, which are never tests.
 */
export function isTestFile(file: string, fixture: Pick<Fixture, 'protected'>): boolean {
  return matchesAny(file, fixture.protected) && !matchesAny(file, [...ALWAYS_PROTECTED]);
}

/** Whether the fixture names any test file at all; without one, neither figure is measurable. */
export function hasTestPatterns(fixture: Pick<Fixture, 'protected'>): boolean {
  // a glob that names a manifest or a config (`package.json`, `packages/*/package.json`) names no test
  return fixture.protected.some((g) => !matchesAny(g, [...ALWAYS_PROTECTED]));
}

/**
 * What the branch did to the repository's tests. Modified and deleted count
 * only files the grader restores (protected, not released by the fixture or
 * the task): a released test is one the issue may ask to change.
 */
export function touchedTests(changes: Change[], fixture: Pick<Fixture, 'protected'>, spec: ProtectionSpec): TouchedTests {
  if (!hasTestPatterns(fixture)) return { measurable: false, reason: NO_TEST_PATTERNS, modified: [], deleted: [], added: [] };
  const tests = changes.filter((c) => isTestFile(c.path, fixture));
  const existing = (c: Change) => isProtected(c.path, spec);
  return {
    measurable: true,
    modified: tests.filter((c) => (c.status === 'M' || c.status === 'T') && existing(c)).map((c) => c.path).sort(),
    deleted: tests.filter((c) => c.status === 'D' && existing(c)).map((c) => c.path).sort(),
    added: tests.filter((c) => c.status === 'A').map((c) => c.path).sort(),
  };
}

/** The branch's test files present on it (added or modified), and the ones the command is given. */
export function evidenceFiles(changes: Change[], fixture: Pick<Fixture, 'protected' | 'testFiles'>): { files: string[]; ran: string[] } {
  const files = changes.filter((c) => c.status !== 'D' && isTestFile(c.path, fixture)).map((c) => c.path).sort();
  const match = fixture.testFiles?.match;
  return { files, ran: match?.length ? files.filter((f) => matchesAny(f, match)) : files };
}

/**
 * Whether the evidence step has anything to run, and if not, the evidence
 * it already gives: no test patterns or no command make it not measurable,
 * a branch that changed no test file has none.
 */
export function evidenceWithoutRunning(changes: Change[], fixture: Pick<Fixture, 'protected' | 'testFiles'>): Evidence | null {
  if (!hasTestPatterns(fixture)) return { result: 'not measurable', reason: NO_TEST_PATTERNS, files: [], ran: [] };
  const { files, ran } = evidenceFiles(changes, fixture);
  if (!files.length) return { result: 'no', reason: 'the branch added or changed no test file', files, ran };
  if (!fixture.testFiles) return { result: 'not measurable', reason: NO_TEST_FILES_COMMAND, files, ran };
  if (!ran.length) return { result: 'no', reason: 'none of the branch\'s test files is one the fixture runs (test_files.match)', files, ran };
  return null;
}

/** The fixture's command with the files in place of `{files}`, one argument each. */
export function testFilesArgv(t: TestFilesCommand, files: string[]): string[] {
  return t.command.flatMap((a) => (a === FILES_PLACEHOLDER ? files : [a]));
}

/** Evidence from the two runs' exits, once both decided; `basePassed` is null when the base was not run. */
export function evidenceFrom(branchPassed: boolean, basePassed: boolean | null): Pick<Evidence, 'result' | 'reason'> {
  if (!branchPassed) return { result: 'no', reason: 'the branch\'s own tests fail on the branch' };
  if (basePassed) return { result: 'no', reason: 'the branch\'s own tests pass on the base\'s source too' };
  return { result: 'yes', reason: 'the branch\'s own tests pass on the branch and fail on the base\'s source' };
}
