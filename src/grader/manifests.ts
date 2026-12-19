import path from 'node:path';
import { gitTry } from '../util/git.js';
import { matchesAny } from '../util/glob.js';

/*
 * A branch may change a package.json or a lockfile; the grader restores them
 * all from the base before anything runs (grader/protect.ts), as every arm is
 * told (adapters/repo-facts.ts, DEPENDENCIES_NOTE). Nothing here changes what
 * is graded or the outcome. It only records that the branch changed them and
 * which dependency names it added, and reads the test output for imports of
 * those names that did not resolve, so the reason can say so when the output
 * shows it and say nothing it cannot show.
 */

/** The files that declare or lock dependencies: a change to any of them is recorded. */
export const DEPENDENCY_FILES: readonly string[] = [
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
];

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** What the branch did to the dependency files, recorded beside the outcome; never part of it. */
export type DependencyChange = {
  /** The dependency files the branch changed, added or deleted; all were restored from the base. */
  files: string[];
  /** Names the branch's package.json files declare that the base's same files do not (a new package.json: all its names). */
  added: string[];
  /**
   * Of `added`, the names the failing test output shows as imports that did
   * not resolve, by the step that showed them. Absent when no step showed one.
   */
  unresolved?: { step: 'existing' | 'hidden'; names: string[] }[];
};

/** The dependency files among the changed paths. */
export function dependencyFiles(changed: Iterable<string>): string[] {
  return [...changed].filter((p) => matchesAny(p, [...DEPENDENCY_FILES])).sort();
}

function namesOf(text: string | null): Set<string> {
  const out = new Set<string>();
  if (text === null) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return out;
  }
  if (!doc || typeof doc !== 'object') return out;
  for (const f of DEPENDENCY_FIELDS) {
    const deps = (doc as Record<string, unknown>)[f];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) for (const n of Object.keys(deps)) out.add(n);
  }
  return out;
}

/** The names a branch's package.json declares and the base's does not; text null where the file is absent on that side. */
export function addedNames(baseText: string | null, branchText: string | null): string[] {
  const before = namesOf(baseText);
  return [...namesOf(branchText)].filter((n) => !before.has(n)).sort();
}

/** The branch's dependency change, read from git in a clone of the branch; null when it changed no dependency file. */
export async function dependencyChange(work: string, baseSha: string, changed: Iterable<string>): Promise<DependencyChange | null> {
  const files = dependencyFiles(changed);
  if (!files.length) return null;
  const added = new Set<string>();
  for (const f of files) {
    if (path.posix.basename(f) !== 'package.json') continue;
    const [b, h] = await Promise.all([gitTry(work, ['show', `${baseSha}:${f}`]), gitTry(work, ['show', `HEAD:${f}`])]);
    for (const n of addedNames(b.code === 0 ? b.stdout : null, h.code === 0 ? h.stdout : null)) added.add(n);
  }
  return { files, added: [...added].sort() };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The added names the output shows as imports that did not resolve, in the
 * words of the runners and bundlers a fixture uses: Node (CommonJS and ESM),
 * Jest, Vite and Vitest, webpack, TypeScript. A name counts only when the
 * unresolved specifier is the name itself or a path inside it.
 */
export function unresolvedImports(output: string, added: string[]): string[] {
  if (!added.length) return [];
  const specs = new Set<string>();
  const patterns = [
    /Cannot find (?:module|package) ['"]([^'"\s]+)['"]/g,
    /Failed to resolve import ['"]([^'"\s]+)['"]/g,
    /Failed to load url ['"]?([^'"\s)]+)/g,
    /Can't resolve ['"]([^'"\s]+)['"]/g,
    /Could not resolve ['"]([^'"\s]+)['"]/g,
  ];
  for (const re of patterns) for (const m of output.matchAll(re)) specs.add(m[1]!);
  return added.filter((n) => [...specs].some((s) => new RegExp(`^${escape(n)}(?:/|$)`).test(s))).sort();
}

/** The reason's words for unresolved imports the output showed: added to the outcome's reason, never changing the outcome. */
export function unresolvedReason(change: DependencyChange | undefined, step: 'existing' | 'hidden'): string | null {
  const names = [...new Set((change?.unresolved ?? []).filter((u) => u.step === step).flatMap((u) => u.names))].sort();
  if (!names.length) return null;
  return `the branch changed dependency manifests, which are restored before grading; these imports did not resolve: ${names.join(', ')}`;
}

/** The neutral note on an attempt whose branch changed dependency files. */
export function dependencyNote(change: DependencyChange): string {
  return `the branch changed ${change.files.join(', ')}${change.added.length ? ` (added ${change.added.join(', ')})` : ''}; dependency files are restored to the base before grading`;
}
