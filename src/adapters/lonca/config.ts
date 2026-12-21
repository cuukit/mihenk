import YAML from 'yaml';
import type { ModelChoice, ModelSetting, Role } from '../../models/settings.js';
import type { Argv, Fixture } from '../../tasks/types.js';
import { sha256 } from '../../util/fs.js';
import { BUILD_NOTE, factLines, GATE_RED_NOTE, repoFacts, shellQuote } from '../repo-facts.js';

export { BUILD_NOTE, GATE_RED_NOTE, shellQuote };

/*
 * The config.yaml Lonca runs an attempt on, generated from the fixture and the
 * model setting alone. It is frozen with the task set: nothing here may depend
 * on the release under test, the machine or the attempt, except the values
 * `instantiate` fills in (paths and ports), which the hash leaves out.
 */

export const WORKSPACE_ID = 'mihenk';
export const LOCAL_PREFIX = 'MH';
/** The one story of an attempt: the issue under Lonca's own local-story key format. */
export const STORY_KEY = `${LOCAL_PREFIX}-1`;
export const STAGE_AGENT_ID = 'claude-stage';
export const LEAD_AGENT_ID = 'claude-lead';
export const QUERY_LABEL = 'Open';

/** Placeholders the frozen template carries; `instantiate` replaces them. */
export const SLOT = {
  repoPath: '{{MIHENK_REPO}}',
  issuesRoot: '{{MIHENK_ISSUES}}',
  portStart: '{{MIHENK_PORT_START}}',
} as const;

export type InstallRoute =
  /** Lonca's own setup step installs from the lockfile it finds (setup/install.ts); the fixture asks for nothing else. */
  | { kind: 'lonca-builtin'; note: string }
  /** Lonca has no configurable install command; the fixture's commands run first in the gate and the implementer is told to run them. */
  | { kind: 'gate-and-guide'; note: string; commands: Argv[] };

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/**
 * Lonca prepares a worktree itself: its setup runs `<manager> install` for the
 * package manager whose lockfile it finds (npm without one), and copies only
 * small git-ignored files (`.worktreeinclude`), never node_modules. A config
 * cannot name an install command. So a fixture whose install is a plain
 * package-manager install is served by that step; anything else is run as the
 * gate's first commands and named in the tests guide, the least-bad route
 * the schema allows.
 */
export function installRoute(fixture: Fixture): InstallRoute {
  if (fixture.install.length === 0) return { kind: 'lonca-builtin', note: 'the fixture installs nothing; Lonca runs its own lockfile-detected install when a package.json is present' };
  const plain = fixture.install.every(isPlainInstall);
  if (plain) return { kind: 'lonca-builtin', note: `the fixture's install (${fixture.install.map((a) => a.join(' ')).join('; ')}) is served by Lonca's own lockfile-detected install` };
  return {
    kind: 'gate-and-guide',
    commands: fixture.install,
    note: "Lonca cannot run a custom install in a worktree; the fixture's install commands run first in the pre-PR gate and the tests guide tells the implementer to run them",
  };
}

/**
 * A package manager's install of the whole tree, flags aside: `npm ci`,
 * `pnpm install --frozen-lockfile`, `yarn install --immutable`, a bare
 * `yarn`, the same behind `corepack`. In a pnpm or yarn workspace that is the
 * root install, which installs every package: what Lonca's step runs too.
 */
function isPlainInstall(argv: Argv): boolean {
  const a = argv[0] === 'corepack' ? argv.slice(1) : argv;
  if (!PACKAGE_MANAGERS.has(a[0] ?? '')) return false;
  const words = a.slice(1).filter((x) => !x.startsWith('-'));
  if (a[0] === 'yarn' && words.length === 0) return true;
  return words.length === 1 && ['install', 'i', 'ci'].includes(words[0]!);
}

/** Each gate command's limit in Lonca: at least its own 15 minutes, more when the fixture's commands may take more (a large real repository). */
export function gateTimeoutMinutes(fixture: Fixture): number {
  return Math.max(15, Math.ceil(fixture.timeoutMinutes ?? 0));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A word of a command (no path, glob or dotted file name): what names the test runner, not its targets. */
const COMMAND_WORD = /^[A-Za-z0-9_:@=+-]+$/;

/**
 * The regex Lonca's hook uses to know a stage agent's Bash command is a test
 * run: the leading words of the fixture's test command (`node --test`,
 * `pnpm test`, `npx vitest run`), never its file arguments.
 */
export function testMatchPattern(test: Argv): string {
  const words: string[] = [];
  for (const arg of test) {
    if (!COMMAND_WORD.test(arg)) break;
    words.push(arg);
  }
  if (words.length === 0) words.push(test[0] ?? 'true');
  return `^${words.map(escapeRegExp).join('\\s+')}(\\s|$)`;
}

function roleChoice(models: ModelSetting, role: Role): ModelChoice {
  return models.roles?.[role] ?? models.default;
}

/** Lonca's repository id: the fixture's id where it fits Lonca's pattern. */
export function repoIdFor(fixture: Fixture): string {
  return /^[a-z][a-z0-9-]*$/.test(fixture.id) ? fixture.id : 'repo';
}

export type ConfigTemplate = {
  /** The config with SLOT placeholders: what is frozen and hashed. */
  doc: Record<string, unknown>;
  text: string;
  hash: string;
  install: InstallRoute;
  repoId: string;
};

/**
 * The frozen config for a fixture and a model setting. Every stage agent and
 * both leads take their model and effort from `models.roles` (falling back to
 * `models.default`); the leads are on (the settings file turns them on).
 */
export function configTemplate(fixture: Fixture, models: ModelSetting): ConfigTemplate {
  const repoId = repoIdFor(fixture);
  const { entry, install } = repoEntry(fixture, repoId, SLOT.repoPath, SLOT.portStart);
  const doc = configDoc([entry], models, 1);
  const text = YAML.stringify(doc, { lineWidth: 0 });
  return { doc, text, hash: sha256(text), install, repoId };
}

/** One repository of the config: its tests guide, gate, run and ports, from the fixture alone. */
function repoEntry(fixture: Fixture, repoId: string, repoPath: string, portStart: string): { entry: Record<string, unknown>; install: InstallRoute } {
  const install = installRoute(fixture);
  // The repository's facts in the same words Claude Code's memory file gives them (adapters/repo-facts.ts); the app's command and port go in `run` and `run_ports`.
  const facts = factLines(repoFacts(fixture, null));
  const guideLines = [
    ...facts.slice(0, 1),
    // Lonca-only: its worktrees cannot run a custom install, so the implementer is told to (Mihenk installs the clone Claude Code starts in).
    ...(install.kind === 'gate-and-guide' ? [`Prepare the worktree first with: ${install.commands.map(shellQuote).join('; ')}`] : []),
    ...facts.slice(1),
  ];
  // the build runs before the gate's checks, as the grader runs it before the tests
  const gateCommands = [...(install.kind === 'gate-and-guide' ? install.commands : []), ...(fixture.build ?? []), ...fixture.gate];
  const entry: Record<string, unknown> = {
    id: repoId,
    path: repoPath,
    base: 'origin/main',
    branch_pattern: 'feature/{{issueKey}}-{{slug}}',
    tests: { match: [testMatchPattern(fixture.test)], forbidden: [], guide: guideLines.join('\n') },
  };
  // `rerun_spec`: what Lonca's configuration agent would write from the repository; without it Lonca's base-tests check reads "not done"
  if (fixture.testFile && !gateCommands.length) throw new Error(`fixture ${fixture.id} has a test_file but no gate commands to carry it as gate.rerun_spec`);
  // `rerun_prepare`: what a scratch checkout of Lonca's check needs built before rerun_spec runs there
  if (fixture.testPrepare && !fixture.testFile) throw new Error(`fixture ${fixture.id} has a test_prepare but no test_file for it to prepare`);
  if (gateCommands.length) entry.gate = { commands: gateCommands, ...(fixture.testFile ? { rerun_spec: fixture.testFile } : {}), ...(fixture.testPrepare ? { rerun_prepare: fixture.testPrepare } : {}), timeout_minutes: gateTimeoutMinutes(fixture) };
  if (fixture.run) {
    // The fixture's app reads PORT; Lonca hands each task a port from this pool. No e2e block: fixtures carry no E2E routine.
    entry.run = shellQuote(fixture.run.command);
    entry.run_ports = { PORT: { start: portStart, count: 1 } };
  }
  return { entry, install };
}

/**
 * The config around the repositories. `concurrency`: the number a per-task
 * attempt writes (1: one task); null leaves the key out, so Lonca's own
 * default decides how many tasks run at once (a batch, docs/batch.md).
 */
function configDoc(repos: Record<string, unknown>[], models: ModelSetting, concurrency: number | null): Record<string, unknown> {
  const stage = (role: Role, terminal: boolean) => {
    const c = roleChoice(models, role);
    return { ...(terminal ? { agent: STAGE_AGENT_ID } : {}), model: c.model, effort: c.effort };
  };
  const lead = roleChoice(models, 'lead');
  return {
    issues: { root: SLOT.issuesRoot },
    workspaces: [{ id: WORKSPACE_ID, label: 'Mihenk', local_tasks: { prefix: LOCAL_PREFIX }, repos }],
    agents: [
      {
        id: STAGE_AGENT_ID,
        label: 'Claude Code (stage agent)',
        kind: 'claude',
        status: 'hook',
        // Lonca appends the same isolation flags itself; written here too so the config says what runs.
        command: 'claude --permission-mode auto --setting-sources project,local --strict-mcp-config {{model}} {{hooks}} {{systemPrompt}} {{readDirs}}',
      },
      { id: LEAD_AGENT_ID, label: 'Claude Code (leads)', kind: 'claude', command: 'claude' },
    ],
    // The headless runs (the acceptance-criteria inference) get the isolation flags here: Lonca adds them only where it passes an isolation.
    ai: { command: 'claude', args: ['-p', '--setting-sources', 'project,local', '--strict-mcp-config', '{{model}}', '{{readDirs}}', '{{tools}}', '--output-format', 'stream-json', '--verbose'], timeout_ms: 120000 },
    orchestration: {
      ...(concurrency !== null ? { concurrency } : {}),
      workspace_lead: { agent: LEAD_AGENT_ID, model: lead.model, effort: lead.effort, transport: 'cli' },
      stage_agents: {
        planner: stage('planner', false),
        implementer: stage('implementer', true),
        test_scenario: stage('test_scenario', false),
        test_runner: stage('test_runner', true),
        final_check: stage('final_check', false),
        reviewer: stage('reviewer', false),
      },
    },
  };
}

/**
 * Lonca's documented default for `orchestration.concurrency` when the key is
 * absent and load control is off (Lonca's docs/config.template.yaml and
 * `agentCeiling` in src/main/config/schema.ts, 12.5.7): what a batch runs
 * under, since its config leaves the key out. Recorded in every batch record.
 */
export const LONCA_DEFAULT_CONCURRENCY = { concurrency: 2, loadControl: false, source: "Lonca's default: `orchestration.concurrency` absent, load control off (its settings default)" } as const;

/** A batch's placeholders: one path and one port pool per repository. */
export const batchSlot = {
  repoPath: (id: string) => `{{MIHENK_REPO:${id}}}`,
  portStart: (id: string) => `{{MIHENK_PORT_START:${id}}}`,
};

export type BatchConfigTemplate = Omit<ConfigTemplate, 'install' | 'repoId'> & { repos: { task: string; repoId: string; install: InstallRoute }[] };

/**
 * The frozen config of a batch: one workspace holding every task's clone as
 * a repository of its own (two tasks of one upstream are two repositories),
 * each with the same entry a per-task attempt gets, and no concurrency
 * written: Lonca's load control and defaults decide what runs at once.
 */
export function batchConfigTemplate(units: readonly { task: string; fixture: Fixture }[], models: ModelSetting): BatchConfigTemplate {
  const repos = units.map((u) => ({ task: u.task, repoId: batchRepoId(u.task) }));
  const ids = repos.map((r) => r.repoId);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) throw new Error(`two tasks of the batch map to one Lonca repository id: ${[...new Set(dup)].join(', ')}`);
  const entries = units.map((u, i) => repoEntry(u.fixture, repos[i]!.repoId, batchSlot.repoPath(repos[i]!.repoId), batchSlot.portStart(repos[i]!.repoId)));
  const doc = configDoc(entries.map((e) => e.entry), models, null);
  const text = YAML.stringify(doc, { lineWidth: 0 });
  return { doc, text, hash: sha256(text), repos: repos.map((r, i) => ({ ...r, install: entries[i]!.install })) };
}

/** A task's repository id in a batch: its task id where it fits Lonca's pattern, else made to. */
export function batchRepoId(task: string): string {
  const id = task.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+/, '');
  return id || 'repo';
}

/** The batch template with each repository's path and port filled in. */
export function instantiateBatch(template: BatchConfigTemplate, values: { issuesRoot: string; repos: Record<string, { repoPath: string; portStart: number }> }): string {
  const fill = (v: unknown): unknown => {
    if (v === SLOT.issuesRoot) return values.issuesRoot;
    if (typeof v === 'string') {
      const m = /^\{\{MIHENK_(REPO|PORT_START):([a-z0-9-]+)\}\}$/.exec(v);
      if (m) {
        const r = values.repos[m[2]!];
        if (!r) throw new Error(`no value for ${v}`);
        return m[1] === 'REPO' ? r.repoPath : r.portStart;
      }
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return YAML.stringify(fill(template.doc), { lineWidth: 0 });
}

/** The template with this attempt's paths and port filled in. */
export function instantiate(template: ConfigTemplate, values: { repoPath: string; issuesRoot: string; portStart: number }): string {
  const fill = (v: unknown): unknown => {
    if (v === SLOT.repoPath) return values.repoPath;
    if (v === SLOT.issuesRoot) return values.issuesRoot;
    if (v === SLOT.portStart) return values.portStart;
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return YAML.stringify(fill(template.doc), { lineWidth: 0 });
}

/** Lonca's settings file (state.json): orchestration on, the leads on autopilot, nothing else. */
export function settingsFile(leads: boolean): Record<string, unknown> {
  return {
    orchestratorEnabled: true,
    leadsEnabled: leads,
    closeFinishedSessions: true,
    autonomy: leads ? 'autopilot' : 'assistant',
    loadControlEnabled: false,
  };
}

/**
 * The issue as a Lonca local story: the bullets under an "Acceptance
 * criteria" heading become the author's criteria (as a person would write
 * them in Lonca), everything else is the story's text.
 */
export function storyFile(issue: { title: string; markdown: string }, key = STORY_KEY): string {
  const lines = issue.markdown.replace(/\r\n/g, '\n').split('\n');
  const body: string[] = [];
  const criteria: string[] = [];
  let inCriteria = false;
  for (const line of lines) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      inCriteria = /acceptance criteria/i.test(heading[1] ?? '');
      if (inCriteria) continue;
    }
    if (!inCriteria) {
      body.push(line);
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) criteria.push(bullet[1]!.trim());
    else if (line.trim() && criteria.length) criteria[criteria.length - 1] += ` ${line.trim()}`;
  }
  const front = {
    key,
    title: issue.title,
    status: 'Ready for Analysis',
    acceptance_criteria: criteria.map((text) => ({ text, e2e: false })),
  };
  return `---\n${YAML.stringify(front, { lineWidth: 0 })}---\n${body.join('\n').trim()}\n`;
}
