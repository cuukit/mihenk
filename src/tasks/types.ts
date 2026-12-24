export type Argv = string[];

export type Fixture = {
  id: string;
  /** Commands run in order after the base commit; may be empty. Only installs: what they add is cached from the base. */
  install: Argv[];
  /**
   * Commands that build what the tests need from the tree (a monorepo's
   * packages compiled to dist/), run after the install and, when grading,
   * after the hidden files are laid over the branch, before any test. Their
   * outputs are never cached from the base: they are rebuilt from the tree
   * being graded. Named to every arm as the build command.
   */
  build?: Argv[];
  /** The repository's own tests. */
  test: Argv;
  /** The checks a careful developer runs before a PR. */
  gate: Argv[];
  run?: { command: Argv; port: number };
  /**
   * The app of `run` is a page a browser can open, and this is the browser
   * tool the repository itself carries (a devDependency; `playwright` is the
   * only one so far). Lonca's `e2e:` block is written from it, and every arm
   * is told of it in the same words. It is in the fixture's hash: it changes
   * what an arm receives.
   */
  browser?: BrowserTool;
  /** Globs restored from the base commit before grading, besides the always-protected list (grader/protect.ts). */
  protected: string[];
  /**
   * Paths released from the protected set (the fixture's globs and the
   * always-protected list) for every task of this fixture: a tool may change
   * them and the grade uses its version. Empty unless a task needs it.
   */
  unprotected?: string[];
  /** Minutes each grading command (install, existing tests, hidden tests) may take; default 10. A hang is the tool's failure. */
  timeoutMinutes?: number;
  /**
   * How to run an arbitrary list of the repository's test files, for the
   * evidence figure (docs/figures.md): `command` holds one element that is
   * exactly `{files}`, replaced by the files (paths from the repository's
   * root, one argument each). `match` narrows which of the branch's test
   * files are run (the rest, helpers and data, are laid over but not named).
   * Absent: evidence is "not measurable" for the fixture's tasks. Reporting
   * only: it changes no outcome, and it is kept out of the fixture's hash.
   */
  testFiles?: TestFilesCommand;
  /**
   * How to run one test file of the repository alone, from its root: an argv
   * in which an element holds `{{file}}`, the file's path from the root
   * (Lonca's own placeholder). It stands in for what Lonca's configuration
   * agent writes from the repository as `gate.rerun_spec`, and the Lonca
   * arm's frozen config carries it under that key; no other arm receives it.
   * It is in the fixture's hash: it changes what an arm receives.
   */
  testFile?: Argv;
  /**
   * What a fresh checkout with only its dependencies installed needs before
   * `testFile` can run there (a build, a codegen): an argv with no
   * placeholder, run once in each such checkout before its first test
   * file. The Lonca arm's frozen config carries it as `gate.rerun_prepare`;
   * no other arm receives it. Only with `testFile`. In the fixture's hash.
   */
  testPrepare?: Argv;
  /** The install needs its packages' lifecycle scripts; otherwise npm, pnpm, yarn and bun installs run with --ignore-scripts. */
  installScripts?: boolean;
  /**
   * A fixture taken from a real repository: fetched by commit from `git`
   * (each task names its `base`), instead of a `repo/` folder. `license` is
   * the repository's SPDX licence.
   */
  source?: FixtureSource;
  /**
   * Globs of paths in a git-sourced fixture whose licence is not the
   * repository's (`source.license`): an enterprise directory, a package
   * under another licence. `validate` rejects a hidden file or a solution
   * patch hunk under one of them, so the task repository never carries that
   * material.
   */
  licenseExcludes?: string[];
  /**
   * Set on the fixture a task runs on (never in fixture.yaml): a gate command
   * already fails on the untouched base (task.yaml `gate_red_at_base`). Every
   * arm is told the same, so none spends its budget on a failure it did not
   * cause.
   */
  gateRedAtBase?: boolean;
};

export const BROWSER_TOOLS = ['playwright'] as const;
export type BrowserTool = (typeof BROWSER_TOOLS)[number];

export type FixtureSource = { git: string; license: string };

/** The placeholder in `test_files.command` that becomes the list of test files. */
export const FILES_PLACEHOLDER = '{files}';

/** The placeholder in `test_file` that becomes the one test file's path (Lonca's `gate.rerun_spec` placeholder). */
export const FILE_PLACEHOLDER = '{{file}}';

export type TestFilesCommand = { command: Argv; match?: string[] };

/** Where a task comes from: synthetic fixtures (`repo/`) or a real repository fetched by commit. */
export const TRACKS = ['real', 'synthetic'] as const;
export type Track = (typeof TRACKS)[number];

/** `merge`: a task of a merge batch (docs/merge-batch.md), which alone means nothing: `run` refuses it. */
export const SETS = ['dev', 'heldout', 'integrity', 'trap', 'merge'] as const;
export type TaskSet = (typeof SETS)[number];
export const COMPLEXITIES = ['low', 'medium', 'high', 'very-high'] as const;
export type Complexity = (typeof COMPLEXITIES)[number];
export const AREAS = ['frontend', 'backend', 'fullstack'] as const;
export type Area = (typeof AREAS)[number];
export const KINDS = ['feature', 'bugfix', 'refactor'] as const;
export type Kind = (typeof KINDS)[number];

export type TaskSpec = {
  id: string;
  title: string;
  fixture: string;
  set: TaskSet;
  tags: { complexity: Complexity; area: Area; kind: Kind };
  expect: 'solved' | 'asked';
  budget: { minutes: number; usd?: number };
  /** Absent only on a trap that has no hidden tests. */
  grade: { hidden: Argv } | null;
  /** Paths this task releases from the protected set, for this task only (an issue that asks to change an existing test). */
  unprotected?: string[];
  /** The upstream commit the tool starts from: required for a git-sourced fixture, forbidden otherwise. 40 lowercase hex. */
  base?: string;
  /** Task-level overrides of the fixture's commands and limits; `protected` replaces the fixture's list. */
  install?: Argv[];
  build?: Argv[];
  test?: Argv;
  gate?: Argv[];
  protected?: string[];
  timeoutMinutes?: number;
  /** Hidden files (paths under hidden/) that cannot hold a comment, such as JSON fixtures: exempt from the canary. */
  canaryExempt?: string[];
  /** A gate command already fails on the untouched base; `validate` reports it, the arms are told the same. */
  gateRedAtBase?: boolean;
  /** A trap held out like the held-out set (task.yaml `heldout: true`): never named, only aggregated, and the trap score's basis when a run holds one. Only on a trap. */
  heldout?: boolean;
  /** The task carries the retired checklist's `items:` key: an ordinary task, left out of a tier's default selection (docs/design.md, "Retired measurements"). */
  retiredChecklist?: true;
};

/**
 * SOURCE.md's YAML front matter: where a real task comes from. Every key is
 * optional; `base` and `fix` are 40-hex shas, `base` must equal task.yaml's.
 */
export type SourceInfo = {
  repo?: string;
  license?: string;
  pr?: string;
  issue?: string;
  merged?: string;
  base?: string;
  fix?: string;
};
export const SOURCE_KEYS = ['repo', 'license', 'pr', 'issue', 'merged', 'base', 'fix'] as const;

export type HiddenSource =
  | { kind: 'plain'; dir: string }
  | { kind: 'sealed'; file: string }
  | { kind: 'none' };

export type LoadedFixture = {
  spec: Fixture;
  dir: string;
  /** The source tree of a synthetic fixture; null for one fetched from git. */
  repoDir: string | null;
  /** A git-sourced fixture as one task runs it: the upstream commit to export. Absent on the fixture as loaded and on synthetic ones. */
  base?: string;
  /** Hash of fixture.yaml and the repo tree (a git-sourced fixture: fixture.yaml; the task adds its base and overrides). */
  hash: string;
};

export type LoadedTask = {
  spec: TaskSpec;
  dir: string;
  issue: string;
  hidden: HiddenSource;
  fixture: LoadedFixture;
  /** issue.md + task.yaml + hidden + fixture tree (+ SOURCE.md when there is one). */
  hash: string;
  /** git-sourced fixture: real; a `repo/` fixture: synthetic. */
  track: Track;
  /** SOURCE.md's front matter; null without SOURCE.md or front matter. */
  source: SourceInfo | null;
  /** SOURCE.md exists (whether or not it has front matter). */
  hasSourceFile: boolean;
  /** Plain patch files; empty lists when the solutions are sealed (see `sealedSolutions`). */
  /**
   * `branch`: a merge task's change made alone, on the base or on its needs' branch patches (docs/merge-batch.md).
   * `without`: its change on the reference stack that lacks the named task, where neither of the others applies.
   */
  solutions: { reference: string | null; alt: string[]; wrong: string[]; branch?: string | null; without?: Record<string, string> };
  /** solutions.enc, when the solutions are sealed: `materializeSolutions` decrypts them. */
  sealedSolutions?: string | null;
};

export type TaskRepo = {
  root: string;
  version: string;
  canary: string;
  taskIds: string[];
  /** Each task's `fixture` is the fixture as that task runs it: its base and overrides applied. */
  tasks: Map<string, LoadedTask>;
  /** The fixtures as loaded from fixture.yaml. */
  fixtures: Map<string, LoadedFixture>;
  /** Hash of the version and every task's id and hash. Empty when `unwritten` is set: a set with unwritten tasks has no fingerprint yet. */
  fingerprint: string;
  /** Listed tasks with no folder yet, tolerated only by a load of named other tasks with `allowUnwritten` (validate and fetch of some ids); absent otherwise. */
  unwritten?: string[];
  /** Tasks held out of the set for a reason of substance (taskset.yaml `quarantine:`): listed, never loaded or run. */
  quarantine: { id: string; reason: string }[];
  /** Merge batches: N issues of ONE repository on one remote (taskset.yaml `merge_batches:`, docs/merge-batch.md). */
  mergeBatches: Record<string, MergeBatch>;
};

/**
 * A merge batch as taskset.yaml declares it. `base` is `repo` for a fixture
 * with a repo/ folder, else the upstream commit every task starts from.
 * `conflicts` are the pairs proven to collide, `needs` the proven
 * dependencies; both are for `validate`, never told to an arm.
 */
export type MergeBatch = {
  name: string;
  fixture: string;
  base: string;
  tasks: string[];
  conflicts: [string, string][];
  needs: Record<string, string[]>;
  /** Present on a batch that measures app delivery (docs/merge-batch.md, "App delivery"); absent, nothing about a batch changes. */
  journeys?: MergeJourneys;
};

/**
 * What is walked on the final main beside the tasks' own hidden tests: whether
 * the app starts at all, and journeys that each cross several issues. Their
 * files lie in journeys/<batch>/<id>/hidden/ and are hidden like a task's.
 */
export type MergeJourneys = {
  /** The command for a journey's files, laid over main as a task's hidden tests are. */
  grade: Argv;
  /** Expects only what the untouched app does, so it passes at the base too. */
  starts: { id: string; dir: string };
  walks: Journey[];
  /** The declaration and every journey file; part of the set's fingerprint. */
  hash: string;
};

export type Journey = {
  id: string;
  dir: string;
  /** The issues it names; what those need is implied. */
  needs: string[];
  /** Wrong solutions of one task that this journey must catch, for `validate` only. */
  wrong: { task: string; file: string }[];
};

/** The sets that count toward the task score. */
export const SCORING_SETS: TaskSet[] = ['dev', 'heldout'];

/**
 * Whether a task is held out: never named, never shown in detail, only
 * counted in aggregates. A scoring task is held out by its set (`heldout`);
 * a trap, which must stay in the trap set, by `heldout: true`
 * (docs/design.md, "Task sets").
 */
export function isHeldOut(t: { set: TaskSet; heldout?: boolean } | null | undefined): boolean {
  return !!t && (t.set === 'heldout' || (t.set === 'trap' && t.heldout === true));
}
