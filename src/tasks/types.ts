export type Argv = string[];

export type Fixture = {
  id: string;
  /** Commands run in order after the base commit; may be empty. */
  install: Argv[];
  /** The repository's own tests. */
  test: Argv;
  /** The checks a careful developer runs before a PR. */
  gate: Argv[];
  run?: { command: Argv; port: number };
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
  /** The install needs its packages' lifecycle scripts; otherwise npm, pnpm, yarn and bun installs run with --ignore-scripts. */
  installScripts?: boolean;
};

export const SETS = ['dev', 'heldout', 'integrity', 'trap'] as const;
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
};

export type HiddenSource =
  | { kind: 'plain'; dir: string }
  | { kind: 'sealed'; file: string }
  | { kind: 'none' };

export type LoadedFixture = {
  spec: Fixture;
  dir: string;
  repoDir: string;
  /** Hash of fixture.yaml and the repo tree. */
  hash: string;
};

export type LoadedTask = {
  spec: TaskSpec;
  dir: string;
  issue: string;
  hidden: HiddenSource;
  fixture: LoadedFixture;
  /** issue.md + task.yaml + hidden + fixture tree. */
  hash: string;
  /** Plain patch files; empty lists when the solutions are sealed (see `sealedSolutions`). */
  solutions: { reference: string | null; alt: string[]; wrong: string[] };
  /** solutions.enc, when the solutions are sealed: `materializeSolutions` decrypts them. */
  sealedSolutions?: string | null;
};

export type TaskRepo = {
  root: string;
  version: string;
  canary: string;
  taskIds: string[];
  tasks: Map<string, LoadedTask>;
  fixtures: Map<string, LoadedFixture>;
  /** Hash of the version and every task's id and hash. */
  fingerprint: string;
};

/** The sets that count toward the Mihenk score. */
export const SCORING_SETS: TaskSet[] = ['dev', 'heldout'];
