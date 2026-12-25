import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { batchPorts, BUILD_NOTE, configTemplate, GATE_RED_NOTE, installRoute, instantiate, mergeConfigTemplate, settingsFile, SLOT, storyFile, testMatchPattern, shellQuote } from '../src/adapters/lonca/config.js';
import { DEPENDENCIES_NOTE, factLines, renderRepoFacts, repoFacts } from '../src/adapters/repo-facts.js';
import type { Fixture } from '../src/adapters/types.js';
import { loadModelSetting, type ModelSetting } from '../src/models/settings.js';
import { sha256 } from '../src/util/fs.js';
import { ROOT, tempDir } from './helpers/env.js';

const fixture: Fixture = {
  id: 'tiny-shop',
  install: [],
  test: ['node', '--test', 'test/**/*.test.js'],
  gate: [['node', 'scripts/lint.js'], ['node', '--test', 'test/**/*.test.js']],
  protected: ['test/**'],
};

type Doc = {
  issues: { root: string };
  workspaces: { id: string; local_tasks: { prefix: string }; repos: Record<string, unknown>[] }[];
  agents: { id: string; command: string }[];
  ai: { command: string; args: string[] };
  orchestration: { concurrency: number; workspace_lead: Record<string, unknown>; stage_agents: Record<string, Record<string, unknown>> };
};

let low: ModelSetting;
beforeAll(async () => {
  low = await loadModelSetting('low');
});

describe('the Lonca config for a fixture', () => {
  it('names one workspace and one repository with the fixture gate and tests policy', () => {
    // Act
    const t = configTemplate(fixture, low);
    const doc = t.doc as Doc;

    // Assert
    expect(doc.workspaces).toHaveLength(1);
    const repo = doc.workspaces[0]!.repos[0]!;
    expect(doc.workspaces[0]!.repos).toHaveLength(1);
    expect(repo.path).toBe(SLOT.repoPath);
    expect(repo.base).toBe('origin/main');
    expect(repo.branch_pattern).toBe('feature/{{issueKey}}-{{slug}}');
    expect((repo.gate as { commands: string[][] }).commands).toEqual(fixture.gate);
    const tests = repo.tests as { match: string[]; forbidden: string[]; guide: string };
    expect(tests.match).toEqual(['^node\\s+--test(\\s|$)']);
    expect(tests.forbidden).toEqual([]);
    expect(tests.guide).toContain("node --test 'test/**/*.test.js'");
    expect(repo.run).toBeUndefined();
    expect(doc.orchestration.concurrency).toBe(1);
    expect(doc.ai.command).toBe('claude');
  });

  it('takes every stage agent and the leads from the setting roles', () => {
    // Arrange
    const setting: ModelSetting = {
      ...low,
      roles: { ...low.roles!, implementer: { model: 'claude-sonnet-5-5', effort: 'high' }, lead: { model: 'claude-opus-5-5', effort: 'medium' } },
    };

    // Act
    const doc = configTemplate(fixture, setting).doc as Doc;

    // Assert
    const s = doc.orchestration.stage_agents;
    expect(Object.keys(s).sort()).toEqual(['final_check', 'implementer', 'planner', 'reviewer', 'test_runner', 'test_scenario']);
    expect(s.implementer).toEqual({ agent: 'claude-stage', model: 'claude-sonnet-5-5', effort: 'high' });
    expect(s.test_runner!.agent).toBe('claude-stage');
    expect(s.planner).toEqual({ model: 'claude-haiku-5-5', effort: 'low' });
    expect(doc.orchestration.workspace_lead).toEqual({ agent: 'claude-lead', model: 'claude-opus-5-5', effort: 'medium', transport: 'cli' });
    expect(doc.agents.map((a) => a.id)).toEqual(['claude-stage', 'claude-lead']);
  });

  it('gives Lonca a trial only when the setting names one', () => {
    // Arrange
    const trial = { model: 'claude-haiku-5-5', effort: 'high' as const };

    // Act
    const doc = configTemplate(fixture, { ...low, roles: { ...low.roles!, trial } }).doc as Doc;

    // Assert
    expect(doc.orchestration.stage_agents.trial).toEqual(trial);
    expect((configTemplate(fixture, low).doc as Doc).orchestration.stage_agents).not.toHaveProperty('trial');
  });

  it('falls back to the default model where a setting has no roles', () => {
    // Arrange
    const plain: ModelSetting = { id: 'p', description: 'd', default: { model: 'claude-sonnet-5-5', effort: 'medium' } };

    // Act
    const doc = configTemplate(fixture, plain).doc as Doc;

    // Assert
    for (const s of Object.values(doc.orchestration.stage_agents)) expect(s.model).toBe('claude-sonnet-5-5');
    expect(doc.orchestration.workspace_lead.model).toBe('claude-sonnet-5-5');
  });

  it('is the same text and hash from run to run, whatever the attempt fills in', () => {
    // Act
    const a = configTemplate(fixture, low);
    const b = configTemplate(fixture, low);
    const x = instantiate(a, { repoPath: '/x/repo', issuesRoot: '/x/issues', portStart: 41000 });
    const y = instantiate(b, { repoPath: '/y/repo', issuesRoot: '/y/issues', portStart: 42000 });

    // Assert
    expect(a.text).toBe(b.text);
    expect(a.hash).toBe(b.hash);
    expect(x).not.toBe(y);
    expect(x).not.toContain('{{MIHENK');
    expect((YAML.parse(x) as Doc).workspaces[0]!.repos[0]!.path).toBe('/x/repo');
  });

  it("a merge batch's config is a per-task one with the batch's name, fitted to Lonca's pattern, and no concurrency written", () => {
    const single = configTemplate(fixture, low).doc as Doc & { orchestration: Record<string, unknown> };
    const merge = mergeConfigTemplate('2nd.batch', fixture, low);
    expect(merge.repoId).toBe('nd-batch');
    const { concurrency, ...orchestration } = single.orchestration;
    expect(concurrency).toBe(1);
    expect(merge.doc).toEqual({ ...single, orchestration, workspaces: [{ ...single.workspaces[0]!, repos: [{ ...single.workspaces[0]!.repos[0]!, id: 'nd-batch' }] }] });
  });

  it('changes its hash when the model setting changes', async () => {
    expect(configTemplate(fixture, low).hash).not.toBe(configTemplate(fixture, await loadModelSetting('mid')).hash);
  });

  it('writes the fixture\'s one-file command as gate.rerun_spec, unchanged and with {{file}} kept for Lonca', () => {
    // Arrange
    const f: Fixture = { ...fixture, testFile: ['node', '--test', '{{file}}'] };
    // Act
    const t = configTemplate(f, low);
    const filled = YAML.parse(instantiate(t, { repoPath: '/r', issuesRoot: '/i', portStart: 45000 })) as Doc;
    const batch = mergeConfigTemplate('a-batch', f, low).doc as Doc;
    // Assert
    expect((filled.workspaces[0]!.repos[0]!.gate as { rerun_spec: string[] }).rerun_spec).toEqual(['node', '--test', '{{file}}']);
    expect((batch.workspaces[0]!.repos[0]!.gate as { rerun_spec?: string[] }).rerun_spec).toEqual(['node', '--test', '{{file}}']);
    expect(t.hash).not.toBe(configTemplate(fixture, low).hash);
  });

  it('writes no rerun_spec when the fixture has no one-file command: the frozen config is byte for byte what it was before test_file existed', () => {
    // Arrange: a real fixture with every other fact; the hashes were computed with the code of origin/main before test_file (3b272b1)
    const real: Fixture = { ...fixture, id: 'calc', install: [['sh', '-c', 'corepack pnpm install --frozen-lockfile']], build: [['pnpm', 'build']], test: ['pnpm', 'vitest', 'run', 'x.test.ts'], gate: [['pnpm', 'lint']], timeoutMinutes: 40, gateRedAtBase: true, run: { command: ['node', 'server.js'], port: 3000 }, source: { git: 'https://github.com/acme/calc.git', license: 'MIT' } };
    // Act
    const t = configTemplate(fixture, low);
    // Assert
    expect(Object.keys((t.doc as Doc).workspaces[0]!.repos[0]!.gate as Record<string, unknown>)).toEqual(['commands', 'timeout_minutes']);
    expect(t.hash).toBe('99b528dc1b9c441e76ed281750ccdfb1423da016fbc4727bc22b7f7c070b6ef4');
    expect(configTemplate(real, low).hash).toBe('89071556130800c1f4d58b859e7778f931599b8c4402e2879bc11bda7ce09e53');
  });

  it('writes the fixture\'s prepare as gate.rerun_prepare beside rerun_spec, unchanged', () => {
    // Arrange
    const withFile: Fixture = { ...fixture, testFile: ['node', '--test', '{{file}}'] };
    const f: Fixture = { ...withFile, testPrepare: ['node', 'build.js'] };
    // Act
    const t = configTemplate(f, low);
    const gate = (t.doc as Doc).workspaces[0]!.repos[0]!.gate as Record<string, unknown>;
    const batch = mergeConfigTemplate('a-batch', f, low).doc as Doc;
    // Assert
    expect(gate.rerun_prepare).toEqual(['node', 'build.js']);
    expect(gate.rerun_spec).toEqual(['node', '--test', '{{file}}']);
    expect(batch.workspaces[0]!.repos[0]!.gate).toEqual(gate);
    expect(t.hash).not.toBe(configTemplate(withFile, low).hash);
  });

  it('refuses a prepare with no one-file command to prepare for, rather than writing it alone (abuse case)', () => {
    const f: Fixture = { ...fixture, testPrepare: ['node', 'build.js'] };
    expect(() => configTemplate(f, low)).toThrow('fixture tiny-shop has a test_prepare but no test_file for it to prepare');
  });

  it('refuses a one-file command with no gate to carry it, rather than dropping it (abuse case)', () => {
    const f: Fixture = { ...fixture, gate: [], testFile: ['node', '--test', '{{file}}'] };
    expect(() => configTemplate(f, low)).toThrow('fixture tiny-shop has a test_file but no gate commands to carry it as gate.rerun_spec');
    expect(() => mergeConfigTemplate('a-batch', f, low)).toThrow(/no gate commands/);
  });

  it('maps a run command to a shell line and a PORT pool', () => {
    // Act
    const t = configTemplate({ ...fixture, run: { command: ['node', 'server.js', "it's"], port: 3000 } }, low);
    const repo = (YAML.parse(instantiate(t, { repoPath: '/r', issuesRoot: '/i', portStart: 45000 })) as Doc).workspaces[0]!.repos[0]!;

    // Assert
    expect(repo.run).toBe(`node server.js 'it'\\''s'`);
    expect(repo.run_ports).toEqual({ PORT: { start: 45000, count: 1 } });
  });
});

describe('a fixture whose app a browser can open', () => {
  /** `desk` as it stands in the task repository: an app, and no browser. */
  const desk: Fixture = {
    id: 'desk',
    install: [['npm', 'ci']],
    test: ['npm', 'test'],
    gate: [['npm', 'run', 'typecheck'], ['npm', 'test']],
    run: { command: ['npm', 'run', 'dev'], port: 4330 },
    protected: ['server/test/**'],
    testFile: ['sh', '-c', 'case "$0" in server/*) exec node --experimental-strip-types --disable-warning=ExperimentalWarning --test "$0";; *) exec npx vitest run "$0";; esac', '{{file}}'],
  };
  const repoOf = (doc: Record<string, unknown>) => (doc as Doc).workspaces[0]!.repos[0]!;

  it('leaves the config and the facts of a fixture without one byte for byte as they were, so recorded runs stay comparable', async () => {
    const mixed = await loadModelSetting('mixed');
    expect(configTemplate(desk, low).hash).toBe('544711382b29d96d74589a327280bd7b3455727d7875c369fbed1044ba16b73f');
    expect(configTemplate(desk, mixed).hash).toBe('b0b70c13bfda02c18898bbd94976fa723d324266edf0c7073568fec384c02dff');
    expect(mergeConfigTemplate('a-batch', desk, low).hash).toBe('8b5cf36b6b18bacc2d009b09d942b1314a4176d356c0cf7c8b18f8144a16e475');
    expect(sha256(renderRepoFacts(repoFacts(desk, 4321)))).toBe('4adc857281e50292fc20db6ca8136478c7b2d9680d799bb22351135e60236af4');
  });

  it("turns Lonca's E2E stage on with every key at its default, and only there", () => {
    expect(repoOf(configTemplate(desk, low).doc)).not.toHaveProperty('e2e');
    const repo = repoOf(configTemplate({ ...desk, browser: 'playwright' }, low).doc);
    expect(repo.e2e).toEqual({});
    expect(repo.run).toBe('npm run dev');
    expect(repo.run_ports).toEqual({ PORT: { start: SLOT.portStart, count: 1 } });
  });

  it('gives the apps of a merge batch a pool of ports, so its tasks do not take turns', () => {
    const f: Fixture = { ...desk, browser: 'playwright' };
    expect(repoOf(mergeConfigTemplate('a-batch', f, low).doc).run_ports).toEqual({ PORT: { start: SLOT.portStart, count: 5 } });
    expect(batchPorts(f)).toBe(5);
    expect(batchPorts(desk)).toBe(1);
  });

  it('runs a merge batch with its E2E stage under the setting without a trial too, and changes nothing but that role', async () => {
    const f: Fixture = { ...desk, browser: 'playwright' };
    const [mixed, without] = await Promise.all(['mixed', 'mixed-no-trial'].map(async (name) => mergeConfigTemplate('a-batch', f, await loadModelSetting(name)).doc as Doc));
    const { trial, ...others } = mixed!.orchestration.stage_agents;
    expect(trial).toBeTruthy();
    expect(repoOf(without!).e2e).toEqual({});
    expect(without).toEqual({ ...mixed, orchestration: { ...mixed!.orchestration, stage_agents: others } });
  });

  it('tells both tools of the app and the browser in the same one sentence', () => {
    // Arrange
    const f: Fixture = { ...desk, browser: 'playwright' };
    const line = 'The app is a web app: `npm run dev` serves it at http://localhost on the port in the PORT environment variable. Playwright is installed as a dev dependency, with its Chromium.';

    // Act
    const added = (a: string, b: string) => a.split('\n').filter((l) => !b.split('\n').includes(l));
    const guide = (x: Fixture) => (repoOf(configTemplate(x, low).doc).tests as { guide: string }).guide;

    // Assert
    expect(added(guide(f), guide(desk))).toEqual([line]);
    expect(added(renderRepoFacts(repoFacts(f, 4321)), renderRepoFacts(repoFacts(desk, 4321)))).toEqual([`- ${line}`]);
  });
});

describe('installing in a worktree', () => {
  it('leaves a plain package-manager install to Lonca', () => {
    expect(installRoute(fixture).kind).toBe('lonca-builtin');
    expect(installRoute({ ...fixture, install: [['pnpm', 'install', '--frozen-lockfile']] }).kind).toBe('lonca-builtin');
    expect(installRoute({ ...fixture, install: [['npm', 'ci']] }).kind).toBe('lonca-builtin');
  });

  it('leaves the root install of a pnpm or yarn workspace to Lonca, with or without corepack', () => {
    for (const install of [[['yarn']], [['yarn', 'install', '--immutable']], [['corepack', 'pnpm', 'install', '--frozen-lockfile']], [['pnpm', 'i']]]) {
      expect(installRoute({ ...fixture, install }).kind).toBe('lonca-builtin');
    }
    // a filtered or partial install is not what Lonca's own step does (abuse case)
    expect(installRoute({ ...fixture, install: [['pnpm', 'install', 'left-pad']] }).kind).toBe('gate-and-guide');
    expect(installRoute({ ...fixture, install: [['yarn', 'workspace', 'a', 'install']] }).kind).toBe('gate-and-guide');
  });

  it('gives a real repository the task\'s test policy, a gate limit that fits its commands, and the gate-red note', () => {
    const real: Fixture = { ...fixture, id: 'calc', test: ['pnpm', 'vitest', 'run', 'packages/a/test/x.test.ts'], gate: [['pnpm', 'lint']], timeoutMinutes: 40, gateRedAtBase: true, source: { git: 'https://github.com/acme/calc.git', license: 'MIT' } };
    const repo = (configTemplate(real, low).doc as Doc).workspaces[0]!.repos[0]!;
    expect((repo.gate as { timeout_minutes: number }).timeout_minutes).toBe(40);
    expect((repo.tests as { match: string[] }).match).toEqual(['^pnpm\\s+vitest\\s+run(\\s|$)']);
    expect((repo.tests as { guide: string }).guide).toContain(GATE_RED_NOTE);
    const plain = (configTemplate(fixture, low).doc as Doc).workspaces[0]!.repos[0]!;
    expect((plain.gate as { timeout_minutes: number }).timeout_minutes).toBe(15);
    expect((plain.tests as { guide: string }).guide).not.toContain('already fail');
  });

  it('puts any other install first in the gate and in the guide', () => {
    // Arrange
    const f = { ...fixture, install: [['make', 'deps']] };

    // Act
    const repo = (configTemplate(f, low).doc as Doc).workspaces[0]!.repos[0]!;

    // Assert
    expect(installRoute(f).kind).toBe('gate-and-guide');
    expect((repo.gate as { commands: string[][] }).commands[0]).toEqual(['make', 'deps']);
    expect((repo.tests as { guide: string }).guide).toContain('make deps');
  });

  it('writes the guide\'s commands as shell lines an agent can paste', () => {
    // Arrange: a real fixture's install is `sh -c "<line>"`, and a test argument may hold shell characters
    const f = {
      ...fixture,
      install: [['sh', '-c', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile']],
      test: ['npx', 'jest', '--testPathIgnorePatterns', 'reset\\.test\\.tsx$'],
      gate: [['sh', '-c', 'tsc && eslint src']],
    };

    // Act
    const guide = ((configTemplate(f, low).doc as Doc).workspaces[0]!.repos[0]!.tests as { guide: string }).guide;

    // Assert
    expect(guide).toContain(`Prepare the worktree first with: sh -c 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile'`);
    expect(guide).toContain(`Run this repository's tests with: \`npx jest --testPathIgnorePatterns 'reset\\.test\\.tsx$'\``);
    expect(guide).toContain(`Before a pull request, these checks run: \`sh -c 'tsc && eslint src'\``);
  });
});

describe('the test-run pattern', () => {
  it('keeps the command words and drops file arguments', () => {
    expect(testMatchPattern(['node', '--test', 'test/**/*.test.js'])).toBe('^node\\s+--test(\\s|$)');
    expect(testMatchPattern(['pnpm', 'exec', 'vitest', 'run'])).toBe('^pnpm\\s+exec\\s+vitest\\s+run(\\s|$)');
    const re = new RegExp(testMatchPattern(['node', '--test', 'test/x.test.js']));
    expect(re.test('node --test "test/**/*.test.js"')).toBe(true);
    expect(re.test('node --test')).toBe(true);
    expect(re.test('node --testing')).toBe(false);
    expect(re.test('node server.js')).toBe(false);
  });

  it('quotes for a shell only what needs it', () => {
    expect(shellQuote(['node', 'a b', '/x/y.js'])).toBe(`node 'a b' /x/y.js`);
  });
});

describe('the story file', () => {
  it("leaves each criterion's E2E switch as Lonca's story form does: on where the repository has an e2e block", () => {
    const markdown = 'Do it.\n\n## Acceptance criteria\n\n- One\n- Two\n';
    const [, front] = /^---\n([\s\S]*?)---\n/.exec(storyFile({ title: 'T', markdown }, { key: 'MH-3', e2e: true }))!;
    expect(YAML.parse(front!)).toMatchObject({ key: 'MH-3', acceptance_criteria: [{ text: 'One', e2e: true }, { text: 'Two', e2e: true }] });
  });

  it('puts the acceptance criteria in the frontmatter and the rest in the body', () => {
    // Arrange
    const markdown = 'Do the thing.\n\n## Acceptance criteria\n\n- First one\n  continues here.\n- Second `code`\n\n## Notes\n\nMore.\n';

    // Act
    const text = storyFile({ title: 'A title', markdown });
    const [, front, body] = /^---\n([\s\S]*?)---\n([\s\S]*)$/.exec(text)!;
    const fm = YAML.parse(front!) as Record<string, unknown>;

    // Assert
    expect(fm.key).toBe('MH-1');
    expect(fm.status).toBe('Ready for Analysis');
    expect(fm.acceptance_criteria).toEqual([
      { text: 'First one continues here.', e2e: false },
      { text: 'Second `code`', e2e: false },
    ]);
    expect(body).toContain('Do the thing.');
    expect(body).toContain('## Notes');
    expect(body).not.toContain('First one');
  });
});

describe('the settings file', () => {
  it('turns the leads on at autopilot', () => {
    expect(settingsFile(true)).toMatchObject({ orchestratorEnabled: true, leadsEnabled: true, autonomy: 'autopilot' });
    expect(settingsFile(false)).toMatchObject({ leadsEnabled: false });
    // an attempt's single task shares the machine with no other
    expect(settingsFile(true)).toMatchObject({ loadControlEnabled: false });
    expect(settingsFile(true, true)).toMatchObject({ loadControlEnabled: true });
  });
});

/*
 * The generated config through Lonca's own loader, when its source is beside
 * this repository (MIHENK_LONCA_SRC, else ../lonca): the check that the
 * schema of the release under test accepts it.
 */
const LONCA_SRC = process.env.MIHENK_LONCA_SRC ?? path.resolve(ROOT, '..', 'lonca');
const LOADER = path.join(LONCA_SRC, 'src', 'main', 'config', 'load.ts');

// The loader reads no dotenv file here; a checkout whose install predates that dependency still loads.
vi.mock('dotenv', () => ({ parse: () => ({}), default: { parse: () => ({}) } }));

describe.skipIf(!existsSync(LOADER))("Lonca's loader", () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeAll(async () => {
    t = await tempDir('lonca-config');
  });
  afterAll(async () => t.cleanup());

  it.each([
    ['without a run command', fixture],
    ['with a run command and a custom install', { ...fixture, install: [['make', 'deps']], run: { command: ['node', 'server.js'], port: 3000 } }],
    ['with a one-file command as rerun_spec', { ...fixture, testFile: ['env', 'CI=1', 'npx', 'vitest', 'run', '{{file}}'] }],
    ['with an app a browser opens, and its E2E stage', { ...fixture, run: { command: ['npm', 'run', 'dev'], port: 3000 }, browser: 'playwright' as const }],
    ['with a prepare as rerun_prepare', { ...fixture, testFile: ['npx', 'vitest', 'run', '{{file}}'], testPrepare: ['pnpm', '-r', 'build'] }],
  ])('accepts the config %s', async (_name, f) => {
    // Arrange
    const { parseConfigText } = (await import(LOADER)) as { parseConfigText: (raw: string, file: string) => { orchestration: { workspaceLead: unknown } } };
    await mkdir(path.join(t.dir, 'repo'), { recursive: true });
    const text = instantiate(configTemplate(f, low), { repoPath: path.join(t.dir, 'repo'), issuesRoot: path.join(t.dir, 'issues'), portStart: 45000 });

    // Act
    const parsed = parseConfigText(text, path.join(t.dir, 'config.yaml'));

    // Assert
    expect(parsed.orchestration.workspaceLead).toBeTruthy();
  });
});

describe('the same repository facts for every tool (docs/protocol.md, rule 2)', () => {
  // a fixture with every fact: a build, a gate red at base, an app with a port
  const full: Fixture = {
    ...fixture,
    build: [['npm', 'run', 'build']],
    gate: [['node', 'scripts/lint.js'], ['sh', '-c', 'tsc && node scripts/check.js']],
    gateRedAtBase: true,
    run: { command: ['node', 'server.js'], port: 3000 },
  };

  it('every command and note in the Claude Code memory file is in the generated Lonca config, and the file holds nothing else', () => {
    // Arrange
    const port = 4321;
    const memory = renderRepoFacts(repoFacts(full, port));
    const doc = YAML.parse(instantiate(configTemplate(full, low), { repoPath: '/r', issuesRoot: '/i', portStart: port })) as Doc;
    const repo = doc.workspaces[0]!.repos[0]! as { tests: { guide: string }; gate: { commands: string[][] }; run: string; run_ports: { PORT: { start: number } } };
    const guide = repo.tests.guide.split('\n');
    // Act
    const [heading, blank, ...bullets] = memory.trimEnd().split('\n');
    // Assert: the file is a heading and bullets, each one found in Lonca's config
    expect([heading, blank]).toEqual(['# Repository facts', '']);
    expect(bullets.length).toBeGreaterThan(0);
    for (const b of bullets) {
      expect(b.startsWith('- ')).toBe(true);
      const line = b.slice(2);
      const run = /^The app starts with: `PORT=(\d+) (.+)` \(it listens on port \1\)\.$/.exec(line);
      if (run) {
        // the app's line: Lonca has its command in `run` and its port in `run_ports`
        expect(repo.run).toBe(run[2]);
        expect(repo.run_ports.PORT.start).toBe(Number(run[1]));
      } else {
        expect(guide).toContain(line);
      }
    }
    // every command the fixture names is in both
    for (const cmd of [shellQuote(full.test), ...full.gate.map(shellQuote), ...full.build!.map(shellQuote)]) {
      expect(memory).toContain(`\`${cmd}\``);
      expect(repo.tests.guide).toContain(`\`${cmd}\``);
    }
    expect(memory).toContain(GATE_RED_NOTE);
    expect(memory).toContain(BUILD_NOTE);
    expect(repo.gate.commands).toEqual([...full.build!, ...full.gate]);
  });

  it('the one-file command reaches Lonca\'s gate only: no memory file line and no guide line carries it', () => {
    const withFile: Fixture = { ...full, testFile: ['npx', 'only-one-file', '{{file}}'], testPrepare: ['npx', 'only-the-prepare'] };
    expect(renderRepoFacts(repoFacts(withFile, 4321))).toBe(renderRepoFacts(repoFacts(full, 4321)));
    const repo = (configTemplate(withFile, low).doc as Doc).workspaces[0]!.repos[0]! as { tests: { guide: string } };
    expect(repo.tests.guide).toBe(((configTemplate(full, low).doc as Doc).workspaces[0]!.repos[0]! as { tests: { guide: string } }).tests.guide);
    expect(repo.tests.guide).not.toContain('only-one-file');
    expect(repo.tests.guide).not.toContain('only-the-prepare');
  });

  it('Lonca\'s guide adds only its own worktree install to the shared facts', () => {
    const custom: Fixture = { ...full, install: [['make', 'deps']] };
    const memoryLines = factLines(repoFacts(custom, null));
    const guide = (configTemplate(custom, low).doc as Doc).workspaces[0]!.repos[0]!.tests as { guide: string };
    expect(guide.guide.split('\n').filter((l) => !memoryLines.includes(l))).toEqual(['Prepare the worktree first with: make deps']);
  });

  it('a fixture without a gate, build or app gives only the test line and the dependency sentence, to both (abuse case: no empty facts)', () => {
    const bare: Fixture = { ...fixture, gate: [], gateRedAtBase: true };
    expect(renderRepoFacts(repoFacts(bare, 5000))).toBe(`# Repository facts\n\n- Run this repository's tests with: \`node --test 'test/**/*.test.js'\`\n- ${DEPENDENCIES_NOTE}\n`);
    expect(((configTemplate(bare, low).doc as Doc).workspaces[0]!.repos[0]!.tests as { guide: string }).guide).toBe(`Run this repository's tests with: \`node --test 'test/**/*.test.js'\`\n${DEPENDENCIES_NOTE}`);
  });

  it('tells every fixture the same dependency sentence, whatever its install or package manager', () => {
    const installs: Fixture['install'][] = [[], [['npm', 'ci']], [['sh', '-c', 'corepack pnpm install --frozen-lockfile']], [['yarn', 'install', '--immutable']], [['npm', 'install', '--no-package-lock']]];
    for (const install of installs) {
      const f: Fixture = { ...fixture, install };
      expect(factLines(repoFacts(f, null)).filter((l) => l === DEPENDENCIES_NOTE)).toHaveLength(1);
      expect(renderRepoFacts(repoFacts(f, 5000))).toContain(`- ${DEPENDENCIES_NOTE}\n`);
      expect(((configTemplate(f, low).doc as Doc).workspaces[0]!.repos[0]!.tests as { guide: string }).guide.split('\n')).toContain(DEPENDENCIES_NOTE);
      // the merge batch's config carries the same line
      const batch = mergeConfigTemplate('a-batch', f, low).doc as Doc;
      for (const r of batch.workspaces[0]!.repos) expect((r.tests as { guide: string }).guide.split('\n')).toContain(DEPENDENCIES_NOTE);
    }
    expect(DEPENDENCIES_NOTE).toBe('Dependencies may not be added, removed or changed: every package.json file and lockfile is restored to its original content before grading, so code that needs a new package will not find it.');
  });
});
