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
  /** Globs restored from the base commit before grading. */
  protected: string[];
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
  solutions: { reference: string | null; alt: string[]; wrong: string[] };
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
