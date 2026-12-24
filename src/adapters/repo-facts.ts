import type { Argv, Fixture } from '../tasks/types.js';

/*
 * The repository's facts, the same for every tool (docs/protocol.md, rule 2):
 * how to run the tests, the checks before a pull request, whether some of them
 * already fail at the base, the build the tests need, that dependencies may
 * not change, how the app starts, and the browser it can be opened with.
 * Lonca reads them from its config.yaml (the tests guide, `gate`, `run`,
 * `run_ports`), Claude Code from a memory file. Facts only: nothing here says
 * how to work, names a branch or mentions questions.
 */

/** Said to every arm alike when the fixture has a build step: the tests import its outputs. */
export const BUILD_NOTE = 'The tests import built outputs: after a change, and before running the tests, build with:';

/** Said to every arm alike when a gate command already fails on the untouched base. */
export const GATE_RED_NOTE =
  'Some of these checks already fail on the untouched base branch. A failure your change did not cause is not yours to fix; make sure your change adds none.';

/**
 * Said to every arm alike, on every fixture: the grader restores every
 * package.json and lockfile to the base before grading (grader/protect.ts),
 * so a change to them never reaches the graded tree.
 */
export const DEPENDENCIES_NOTE =
  'Dependencies may not be added, removed or changed: every package.json file and lockfile is restored to its original content before grading, so code that needs a new package will not find it.';

/** An argv as one POSIX shell word list: what an agent pastes into Bash, and what Lonca's `run` gives to a shell. */
export function shellQuote(argv: Argv): string {
  return argv.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

export type RepoFacts = {
  /** Shell lines: a joined `sh -c "<line>"` would run only its first word. */
  test: string;
  gate: string[];
  gateRedAtBase: boolean;
  build: string[];
  /** The app's start command and this attempt's port; null when the fixture runs no app. */
  run: { command: string; port: number } | null;
  /** The app's start command where the repository carries a browser to open it with; null on every other fixture. */
  browser: { command: string } | null;
};

export function repoFacts(fixture: Fixture, port: number | null): RepoFacts {
  return {
    test: shellQuote(fixture.test),
    gate: fixture.gate.map(shellQuote),
    gateRedAtBase: !!fixture.gateRedAtBase && fixture.gate.length > 0,
    build: (fixture.build ?? []).map(shellQuote),
    run: fixture.run && port !== null ? { command: shellQuote(fixture.run.command), port } : null,
    browser: fixture.run && fixture.browser ? { command: shellQuote(fixture.run.command) } : null,
  };
}

const code = (s: string) => `\`${s}\``;

/**
 * The facts in prose that do not depend on the attempt: Lonca's tests guide
 * is these lines, Claude Code's memory file lists them. The app's command and
 * port are not among them: Lonca has them in `run` and `run_ports`. On a
 * fixture with a browser one more line says so to both, in these words.
 */
export function factLines(f: RepoFacts): string[] {
  return [
    `Run this repository's tests with: ${code(f.test)}`,
    ...(f.gate.length ? [`Before a pull request, these checks run: ${f.gate.map(code).join('; ')}`] : []),
    ...(f.gateRedAtBase ? [GATE_RED_NOTE] : []),
    ...(f.build.length ? [`${BUILD_NOTE} ${f.build.map(code).join('; ')}`] : []),
    DEPENDENCIES_NOTE,
    ...(f.browser ? [browserLine(f.browser)] : []),
  ];
}

/** Said to every arm alike on a fixture whose app a browser can open. What is there, not that it should be used. */
export function browserLine(b: NonNullable<RepoFacts['browser']>): string {
  return `The app is a web app: ${code(b.command)} serves it at http://localhost on the port in the PORT environment variable. Playwright is installed as a dev dependency, with its Chromium.`;
}

/** The app's start line, with the port that is the attempt's own. */
export function runLine(run: NonNullable<RepoFacts['run']>): string {
  return `The app starts with: ${code(`PORT=${run.port} ${run.command}`)} (it listens on port ${run.port}).`;
}

/** The facts as the markdown of Claude Code's memory file. */
export function renderRepoFacts(f: RepoFacts): string {
  const lines = [...factLines(f), ...(f.run ? [runLine(f.run)] : [])];
  return `# Repository facts\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`;
}

/**
 * The renderer's output for a fixture that has every fact: hashed into the
 * protocol, so a change to the wording or the layout is a change of protocol.
 */
export const REPO_FACTS_FORMAT = renderRepoFacts(
  repoFacts(
    {
      id: 'format',
      install: [],
      test: ['node', '--test', 'test/**/*.test.js'],
      gate: [['node', 'scripts/lint.js'], ['sh', '-c', 'tsc && node scripts/check.js']],
      gateRedAtBase: true,
      build: [['npm', 'run', 'build']],
      run: { command: ['node', 'server.js'], port: 3000 },
      protected: [],
    },
    4000,
  ),
);
