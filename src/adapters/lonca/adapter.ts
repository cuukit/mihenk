import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { appendFile, chmod, copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeScanManifest } from '../../grader/canary.js';
import { costOf, oneHourOf, type PriceTable } from '../../models/prices.js';
import type { ModelSetting } from '../../models/settings.js';
import { CardPerson, type CardPersonOptions } from '../../person/card.js';
import { personAtCards } from '../../runner/protocol.js';
import { exec } from '../../util/exec.js';
import { exists } from '../../util/fs.js';
import { gitTry } from '../../util/git.js';
import { toolStarted } from '../../util/private.js';
import { FIXED_ENV } from '../env.js';
import { sandboxed, type Isolation, type SandboxReport } from '../sandbox.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromTranscripts } from '../profile.js';
import { endedByProvider, modelCallsIn } from '../provider.js';
import type { Adapter, AttemptInput, AttemptReply, AttemptResult, Claim, ModelUsage, PersonAct } from '../types.js';
import type { PersonReport } from '../../person/person.js';
import { toolEnv } from '../env.js';
import { binFingerprint } from '../gh-stub.js';
import { connectRenderer, waitForDevtools } from './cdp.js';
import { cardAnswer, heldOverNothing, PAUSE, questionCard, readTaskView, VARIABLES, verdictOf, type TaskView, type Verdict } from './claim.js';
import { configTemplate, instantiate, QUERY_LABEL, settingsFile, shellQuote, storyFile, STORY_KEY } from './config.js';
import { copyDb, readLoncaView, type LoncaView } from './db.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust, trustFolder } from './forget.js';
import { connectOperator, type Operator, type ToolAnswer } from './mcp.js';
import { claudeProfile, loncaPath, which, withRealpaths, type ClaudeProfile } from './paths.js';
import { installShim } from './install.js';
import { installerProblem, loncaManager } from './preflight.js';
import { appPid, appRunning, freePort, freePortRange, orchestratorDirFor, stopLonca, type StopReport } from './proc.js';
import { leftOpen, movedIn, seeStop, type StopSeen } from './stop.js';
import { apiErrorsOf, attemptProjectDirs, copyProjectDirs, transcriptCost, usageOfDir } from './transcripts.js';
import { answerAtCard, type Answered } from './window.js';
import { changedAnything, nothingChanged } from './work.js';

export const DEFAULT_APP = '/Applications/Cuukit Lonca.app';

export type LoncaOptions = {
  prices?: PriceTable;
  /** The leads on autopilot (the design's arm). Off only as a recorded fallback. */
  leads?: boolean;
  /** The app bundle; default MIHENK_LONCA_APP, else the installed app. */
  app?: string;
  /** How often the money cap is checked while Lonca works; default a minute. */
  budgetCheckMs?: number;
  /** How long a stop must hold before it counts (the leads may take it up first); default 60 s with the leads, 5 s without. For tests. */
  settleMs?: number;
  /** The first wait after a task status Mihenk cannot read; it doubles up to eight times this. Default 1 s, so the limit spans about 95 s. For tests. */
  unreadableBackoffMs?: number;
  /** How long a write Lonca refused for its rate limit waits before it is sent again; default 61 s (Lonca's window is a minute). For tests. */
  writeLimitWaitMs?: number;
  /** Stand-ins for the app and its channels, for tests of what follows a launch: never set in a run. */
  harness?: Partial<LoncaHarness>;
  /** A stand-in for the person at the cards, and what it is told; for tests. */
  personBin?: string;
  personEnv?: Record<string, string>;
};

/** Lonca's refusal of a connected assistant's eleventh write in a minute. */
const WRITE_LIMITED = /At most \d+ writes a minute/;
const WRITE_LIMIT_TRIES = 3;

/**
 * A write to Lonca that waits out its rate limit. Lonca allows a connected
 * assistant ten writes a minute and says to wait a minute and call again;
 * a batch of more than ten tasks reaches that on its hand-offs alone. The
 * wait is the channel's, not the tool's work: it is counted in `waits`.
 */
export async function writeCall(
  op: Operator,
  name: string,
  args: Record<string, unknown>,
  waits: { count: number; ms: number },
  waitMs = 61_000,
  signal?: AbortSignal,
): Promise<ToolAnswer> {
  for (let tries = 0; ; tries++) {
    const answer = await op.call(name, args);
    if (!answer.isError || !WRITE_LIMITED.test(answer.text) || tries >= WRITE_LIMIT_TRIES) return answer;
    waits.count++;
    waits.ms += waitMs;
    await sleep(waitMs, signal);
  }
}

/** What the adapter does to the app: launched, reached over DevTools and MCP, stopped. */
export type LoncaHarness = {
  appVersion(app: string): Promise<string>;
  appBinary(app: string): Promise<string>;
  launch(o: { app: string; env: Record<string, string>; root: string; debugPort: number }): Promise<void>;
  waitForDevtools: typeof waitForDevtools;
  connectRenderer(port: number): Promise<{ invoke<T = unknown>(op: string, input?: unknown): Promise<T>; close(): void }>;
  connectOperator(launcher: string, clientId: string): Promise<Operator>;
  stopLonca: typeof stopLonca;
  /** The pid of the app this attempt started; null when none is found. */
  appPid(o: { debugPort: number; appBinary: string }): Promise<number | null>;
  /** Whether that pid is still the app. */
  appRunning(pid: number, appBinary: string): Promise<boolean>;
};

/** The app process Mihenk started, when its task status could not be read: still there, or gone and how. */
export type AppProcess = {
  pid: number | null;
  /** null: no pid was found to check. */
  running: boolean | null;
  /** How it ended, when Mihenk started it as its own child; otherwise why that is not known. */
  exit?: { code: number | null; signal: string | null } | string;
};

/**
 * Thrown for a failure before the task was handed off (launch, DevTools, MCP,
 * the hand-off itself), for a stop that Mihenk's own stand-in caused, or for
 * a task status that stays unreadable while the app is still running: the
 * runner records it as `infra`. After a successful hand-off, a crash of the
 * app, an MCP timeout or a status unreadable because the app exited is
 * Lonca's failure.
 */
export class LoncaHarnessError extends Error {
  override name = 'LoncaHarnessError';
  /** What the attempt recorded before the harness failed; the runner keeps it in the attempt's record. */
  details?: Record<string, unknown>;
  /** The person who had answered a card by then: what playing them cost was spent all the same. */
  person?: PersonReport;
}

/** Consecutive task_status answers Mihenk cannot read before the task counts as stopped. */
export const UNREADABLE_LIMIT = 15;

/**
 * The wait before the next read after `failures` unreadable ones: doubling
 * from `base` to eight times it. A failed read returns at once, so without a
 * wait the limit was reached in milliseconds, too soon to tell an app that
 * went away from one that missed an instant.
 */
export function unreadableWait(failures: number, base: number): number {
  return Math.min(base * 2 ** Math.max(0, failures - 1), base * 8);
}

/** Where an attempt or a batch keeps the calls of the person at the cards. */
export const CARD_TRANSCRIPTS = 'person/';

/** The files under transcripts/ that Mihenk writes about the harness, not the tool's words: scanned for the canary only. */
export const HARNESS_FILES = [
  // what the person at the cards was told and wrote
  CARD_TRANSCRIPTS,
  'lonca/config.yaml',
  'lonca/config.frozen.yaml',
  'lonca/state.json',
  'lonca/logs/',
  'lonca/lonca.db',
  'lonca/lonca.db-wal',
  'lonca/lonca.db-shm',
  'lonca/gh.json',
  'lonca/gh-calls.jsonl',
  'lonca/follow.jsonl',
  'lonca/app.out',
  'lonca/app.err',
  'lonca/harness-error.txt',
];

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

const quiet = (cwd: string) => ({ cwd, timeoutMs: 30_000 });

async function firstLine(argv: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const r = await exec(argv, { cwd: os.tmpdir(), timeoutMs: 30_000, ...(env ? { env } : {}) });
  return r.code === 0 ? (r.stdout.trim().split('\n')[0] ?? '') : `unknown (${r.spawnError ?? r.stderr.trim().split('\n')[0] ?? r.code})`;
}


/**
 * MIHENK_LONCA_SANDBOX=1: the app runs under the same read-isolation profile
 * as Claude Code's arm, started detached under sandbox-exec instead of
 * through LaunchServices. UNTESTED against the app (it may see the
 * sandbox-exec parent and refuse the MCP client, and its agents may need a
 * place the profile denies); off by default. docs/isolation.md.
 */
export function loncaSandboxWanted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MIHENK_LONCA_SANDBOX === '1';
}

async function launchSandboxed(o: { app: string; env: Record<string, string>; root: string; debugPort: number; isolation: Isolation; allowRead: string[]; binary: string; onExit: (code: number | null, signal: string | null) => void }): Promise<SandboxReport> {
  const args = [o.binary, `--remote-debugging-port=${o.debugPort}`, '--use-mock-keychain'];
  const { argv, report } = await sandboxed(args, o.isolation, o.allowRead);
  const out = openSync(path.join(o.root, 'app.out'), 'a');
  const err = openSync(path.join(o.root, 'app.err'), 'a');
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ['ignore', out, err], env: { ...toolEnv(o.root), ...o.env } });
  child.on('exit', (code, signal) => o.onExit(code, signal));
  child.unref();
  return report;
}

/** Through LaunchServices: a child of Mihenk would make Lonca refuse the MCP client as started from the app itself. */
export async function launchApp(o: { app: string; env: Record<string, string>; root: string; debugPort: number }): Promise<void> {
  const flags = ['-n', '-g', '-a', o.app];
  for (const [k, v] of Object.entries(o.env)) flags.push('--env', `${k}=${v}`);
  const opened = await exec(['open', ...flags, '--stdout', path.join(o.root, 'app.out'), '--stderr', path.join(o.root, 'app.err'), '--args', `--remote-debugging-port=${o.debugPort}`, '--use-mock-keychain'], { ...quiet(o.root), env: toolEnv(o.root) });
  if (opened.code !== 0) throw new LoncaHarnessError(`open failed: ${opened.stderr.trim()}`);
}

/**
 * The stand-in gh, copied into the attempt's own folder so nothing Lonca's
 * agents can read names Mihenk's repository: compiled JavaScript next to this
 * module, or this TypeScript under node's type stripping. It imports nothing
 * but node's own modules.
 */
export async function installFakeGh(binDir: string): Promise<string[]> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const js = path.join(here, 'fake-gh.js');
  if (exists(js)) {
    await copyFile(js, path.join(binDir, 'fake-gh.mjs'));
    return [process.execPath, path.join(binDir, 'fake-gh.mjs')];
  }
  await copyFile(path.join(here, 'fake-gh.ts'), path.join(binDir, 'fake-gh.mts'));
  return [process.execPath, '--experimental-strip-types', '--no-warnings', path.join(binDir, 'fake-gh.mts')];
}

export type GhGap = { call: string; argv: string[] };

/** The calls Lonca made to the stand-in gh that it has no fake for. */
export async function ghGaps(ghState: string): Promise<GhGap[]> {
  let text = '';
  try {
    text = await readFile(path.join(ghState, 'gh-calls.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: GhGap[] = [];
  for (const line of text.split('\n')) {
    try {
      const c = JSON.parse(line) as { unknown?: boolean; argv?: string[] };
      if (c.unknown) out.push({ call: `gh ${(c.argv ?? []).join(' ')}`, argv: c.argv ?? [] });
    } catch {
      // a torn line
    }
  }
  return out;
}

/**
 * The stand-in's gaps that a stop names: its text holds the call's command
 * (`gh` and its subcommand words, e.g. `gh pr merge`). A gap the stop does
 * not name is not why Lonca stopped, so the stop stays Lonca's.
 */
export function gapsNamedBy(gaps: GhGap[], stopText: string): string[] {
  const text = stopText.toLowerCase().replace(/\s+/g, ' ');
  return gaps
    .filter((g) => {
      const words = g.argv.filter((w) => !w.startsWith('-')).slice(0, 2);
      return words.length > 0 && text.includes(['gh', ...words].join(' ').toLowerCase());
    })
    .map((g) => g.call);
}

/** Every model a setting names, for spotting a run on one it does not. */
export function settingModels(models: ModelSetting): Set<string> {
  return new Set([models.default.model, ...Object.values(models.roles ?? {}).map((c) => c.model)]);
}

export type Layout = {
  root: string;
  config: string;
  db: string;
  issues: string;
  ghState: string;
  bin: string;
  zdot: string;
  e2eTmp: string;
  gitconfig: string;
  shell: string;
  inspect: string;
  claudeTranscripts: string;
  followLog: string;
};

export function layout(attemptDir: string): Layout {
  const root = path.join(path.resolve(attemptDir), 'lonca');
  const inspect = path.join(path.resolve(attemptDir), 'transcripts', 'lonca');
  return {
    root,
    config: path.join(root, 'config'),
    db: path.join(root, 'config', 'lonca.db'),
    issues: path.join(root, 'issues'),
    ghState: path.join(root, 'gh-state'),
    bin: path.join(root, 'bin'),
    zdot: path.join(root, 'zdot'),
    e2eTmp: path.join(root, 'e2e-tmp'),
    gitconfig: path.join(root, 'gitconfig'),
    shell: path.join(root, 'loginsh'),
    inspect,
    claudeTranscripts: path.join(path.resolve(attemptDir), 'transcripts', 'claude'),
    followLog: path.join(inspect, 'follow.jsonl'),
  };
}

/**
 * Lonca, the released app, on a throwaway profile, driven over its connected
 * assistants' MCP channel: one local story handed off, followed until the
 * task reaches `watch` (a PR open in a stand-in gh) or stops. See
 * docs/adapters/lonca.md.
 */
export class LoncaAdapter implements Adapter {
  readonly id = 'lonca';
  readonly arm = 'lonca';
  private versionsCache: Promise<Record<string, string>> | null = null;

  constructor(private readonly opts: LoncaOptions = {}) {}

  app(): string {
    return path.resolve(this.opts.app ?? process.env.MIHENK_LONCA_APP ?? DEFAULT_APP);
  }

  h(): LoncaHarness {
    return {
      appVersion: (app) => firstLine(['plutil', '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')]),
      appBinary: async (app) => path.join(app, 'Contents', 'MacOS', await firstLine(['plutil', '-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')])),
      launch: (o) => launchApp(o),
      waitForDevtools,
      connectRenderer,
      connectOperator,
      stopLonca,
      appPid,
      appRunning,
      ...(this.opts.harness ?? {}),
    };
  }

  /** The person who answers this fixture's cards in the window, or null where the standing reply does (docs/protocol.md). */
  async cardPerson(fixture: AttemptInput['fixture'], o: Pick<CardPersonOptions, 'hidden' | 'signal' | 'isolation'>): Promise<CardPerson | null> {
    if (!personAtCards(fixture)) return null;
    const bin = this.opts.personBin ?? which('claude', this.appPath(os.tmpdir()));
    if (!bin) throw new LoncaHarnessError('claude is not on the PATH Lonca gets: nobody can play the person');
    return CardPerson.create({ ...o, bin, ...(this.opts.personEnv ? { env: this.opts.personEnv } : {}) });
  }

  private leads(): boolean {
    return this.opts.leads ?? true;
  }

  /** The PATH Lonca runs with: the stand-in gh first, then the tools Lonca's agents need. */
  appPath(bin: string): string {
    return loncaPath(bin);
  }

  async versions(): Promise<Record<string, string>> {
    this.versionsCache ??= (async () => {
      const app = this.app();
      const pathVar = this.appPath(os.tmpdir());
      const claude = which('claude', pathVar);
      return {
        lonca: await this.h().appVersion(app),
        loncaApp: app,
        claude: claude ? await firstLine([claude, '--version']) : 'not found on the PATH Lonca gets',
        tmux: await firstLine(['tmux', '-V']),
        git: await firstLine(['git', '--version']),
      };
    })();
    return this.versionsCache;
  }

  async appBinary(): Promise<string> {
    return this.h().appBinary(this.app());
  }

  /**
   * The app is there and says its version, Claude Code is on the PATH Lonca
   * gets, and the repository's package manager starts with that PATH.
   */
  claudeProfileKind(): 'dedicated' | 'personal' {
    return claudeProfile().dedicated ? 'dedicated' : 'personal';
  }

  async preflight(input: AttemptInput): Promise<string | null> {
    const versions = await this.versions();
    if (versions.lonca!.startsWith('unknown')) return `no Lonca app at ${this.app()}: ${versions.lonca}`;
    if (!which('claude', this.appPath(os.tmpdir()))) return 'claude is not on the PATH Lonca gets';
    return installerProblem(path.resolve(input.repoDir), { HOME: os.homedir(), PATH: this.appPath(os.tmpdir()), TMPDIR: os.tmpdir(), ...FIXED_ENV });
  }

  async run(input: AttemptInput): Promise<AttemptResult> {
    const release = toolStarted();
    try {
      return await this.runOnce(input);
    } finally {
      release();
    }
  }

  private async runOnce(input: AttemptInput): Promise<AttemptResult> {
    const started = Date.now();
    let deadline = started + input.budget.minutes * 60_000;
    const versions = await this.versions();
    const toolVersion = `Lonca ${versions.lonca}`;
    const L = layout(input.attemptDir);
    const profile = claudeProfile();
    const leads = this.leads();
    const tmp = os.tmpdir();
    const orchestratorDir = orchestratorDirFor(L.config, tmp);
    // Every folder of the attempt that a Claude Code run can work in, or that Lonca trusts for one.
    const roots = withRealpaths([
      path.resolve(input.attemptDir),
      path.resolve(input.repoDir),
      path.join(path.dirname(path.resolve(input.repoDir)), 'worktrees', path.basename(input.repoDir)),
      orchestratorDir,
    ]);
    const pinned = input.models.default.model;
    const details: Record<string, unknown> = {
      conditions: {
        permissions: 'auto for stage agents', delivery: 'open PR',
        providerErrors: 'structured signal', capEnforcement: 'periodic transcript check',
      },
      leads,
      autonomy: leads ? 'autopilot' : 'assistant',
      claudeProfile: profile.dedicated ? 'dedicated' : 'own',
      pinnedNonStageModel: pinned,
      mayAsk: true,
      usageSource: "transcripts: stage agents, leads and the acceptance-criteria inference, each assistant message once; background small-model calls not included",
    };
    const followLog = async (kind: string, data: unknown) => {
      await appendFile(L.followLog, `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`).catch(() => undefined);
    };

    // 1. The profile, the story, the stand-in gh, the login-shell wrapper.
    for (const d of [L.config, path.join(L.config, 'state'), path.join(L.issues, 'local', STORY_KEY), L.ghState, L.bin, L.zdot, L.e2eTmp, L.inspect]) await mkdir(d, { recursive: true });
    const template = configTemplate(input.fixture, input.models);
    const runPorts = input.fixture.run ? (input.port ?? (await freePortRange(1))) : 0;
    details.port = runPorts || null;
    const configText = instantiate(template, { repoPath: path.resolve(input.repoDir), issuesRoot: L.issues, portStart: runPorts });
    await writeFile(path.join(L.config, 'config.yaml'), configText);
    await writeFile(path.join(L.inspect, 'config.frozen.yaml'), template.text);
    details.config = { hash: template.hash, install: template.install, frozen: 'transcripts/lonca/config.frozen.yaml' };
    await writeFile(path.join(L.config, 'state.json'), JSON.stringify(settingsFile(leads)));
    await writeFile(path.join(L.config, 'state', 'config-agent.json'), JSON.stringify({ v: 1, configuredFor: versions.lonca }));
    await writeFile(path.join(L.issues, 'local', STORY_KEY, `${STORY_KEY}.md`), storyFile(input.issue, { e2e: !!input.fixture.browser }));
    await writeFile(path.join(L.ghState, 'gh.json'), JSON.stringify({ remote: path.resolve(input.remoteDir), repo: `mihenk/${template.repoId}`, nextNumber: 1, prs: [], runs: {}, faults: [] }, null, 2));
    await writeFile(path.join(L.bin, 'gh'), `#!/bin/sh\nMIHENK_GH_STATE=${shellQuote([L.ghState])} exec ${shellQuote(await installFakeGh(L.bin))} "$@"\n`);
    await chmod(path.join(L.bin, 'gh'), 0o755);
    // Lonca's setup install becomes the fixture's install as Mihenk runs it for every arm (docs/fairness.md, "Install").
    const manager = loncaManager(path.resolve(input.repoDir));
    const realManager = manager ? which(manager, loncaPath(null)) : null;
    if (manager && realManager) {
      const shim = installShim({ manager, real: realManager, fixture: input.fixture, worktrees: [path.join(path.dirname(path.resolve(input.repoDir)), 'worktrees', path.basename(input.repoDir))] });
      await writeFile(path.join(L.bin, manager), shim.script);
      await chmod(path.join(L.bin, manager), 0o755);
      details.install = { manager, commands: shim.commands, env: Object.keys(shim.env).sort() };
    }
    // taken once every file of the folder is written; compared after Lonca stopped
    details.ghFingerprint = await binFingerprint(L.bin);
    // The packaged app takes its PATH from `$SHELL -ilc`; this answers with the PATH it was given. Anything else is a zsh without the person's rc files.
    await writeFile(L.shell, `#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nZDOTDIR=${shellQuote([L.zdot])} exec /bin/zsh "$@"\n`);
    await chmod(L.shell, 0o755);
    await writeFile(L.gitconfig, ['[user]', '\tname = Mihenk Agent', '\temail = agent@mihenk.invalid', '[init]', '\tdefaultBranch = main', '[commit]', '\tgpgsign = false', '[tag]', '\tgpgsign = false', ''].join('\n'));

    const debugPort = await freePort(new Set(runPorts ? [runPorts] : []));
    const env: Record<string, string> = {
      LONCA_CONFIG_DIR: L.config,
      LONCA_E2E_HIDDEN: '1',
      LONCA_E2E_TMP: L.e2eTmp,
      SHELL: L.shell,
      PATH: this.appPath(L.bin),
      GIT_CONFIG_GLOBAL: L.gitconfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...FIXED_ENV,
      // Lonca's agents inherit this: nothing remembered from or for another attempt.
      ...ISOLATION_ENV,
      TMPDIR: tmp,
      // The runs Lonca starts without a model (the acceptance-criteria inference) take Claude Code's default; this pins it.
      ANTHROPIC_MODEL: pinned,
      ...(profile.configDir ? { CLAUDE_CONFIG_DIR: profile.configDir } : {}),
    };

    let stop: StopReport | null = null;
    let claim: Claim = 'error';
    let question: string | undefined;
    let error: string | undefined;
    let harness: Error | null = null;
    let handedOff = false;
    let budgetCapped: string | null = null;
    let unreadable = 0;
    let unreadableSince = 0;
    let pid: number | null = null;
    // known only for an app started as Mihenk's own child (the sandboxed launch)
    let appExit: { code: number | null; signal: string | null } | null = null;
    let ownChild = false;
    let lastView: TaskView | null = null;
    const stages: { at: number; stage: string | null; status: string | null; round: number | null }[] = [];
    let op: Operator | null = null;
    const replies: AttemptReply[] = [];
    const replyLog: Record<string, unknown>[] = [];
    const acts: PersonAct[] = [];
    let stopSeen: StopSeen | null = null;
    /** When the stop it ended in was first seen: a call that failed while Mihenk waited on it is not why it stopped. */
    let stoppedAt: number | undefined;
    /** The wait on a stop that was a card is Mihenk's, not Lonca's: out of its time, and given back to its limit. */
    let offUntil = 0;
    const offHold = (s: StopSeen) => {
      const now = Date.now();
      const from = Math.max(s.since, offUntil);
      if (now <= from) return;
      input.offClock?.(from, now);
      deadline += now - from;
      offUntil = now;
    };
    /** The one task waits while the person writes: its clock stands still for it, the hard stop's too, and none of it is given back a second time. Where Lonca had moved on by itself, all of it was Lonca's time. */
    const whileTheyWrite = async (s: StopSeen, f: () => Promise<Answered>): Promise<Answered> => {
      const from = Date.now();
      const resume = input.pauseClock?.();
      let moved = false;
      try {
        const r = await f();
        moved = !!r.moved;
        return r;
      } finally {
        resume?.(moved);
        if (!moved) {
          const waited = Math.max(s.since, offUntil);
          if (from > waited) input.offClock?.(waited, from);
          offUntil = Date.now();
          deadline += offUntil - waited;
        }
      }
    };
    let renderer: Awaited<ReturnType<LoncaHarness['connectRenderer']>> | null = null;
    const appBinary = await this.appBinary();
    const person = input.replies ? await this.cardPerson(input.fixture, { hidden: [input.attemptDir, input.repoDir, input.remoteDir], signal: input.signal, ...(input.isolation ? { isolation: input.isolation } : {}) }) : null;

    try {
      // 2. Launch through LaunchServices: a child of Mihenk would make Lonca refuse the MCP client as started from the app itself.
      // The person trusts a repository in Claude Code before Lonca runs on it; Lonca then trusts each worktree itself.
      details.trusted = await trustFolder(profile.claudeJson, path.resolve(input.repoDir));
      input.onProgress({ stage: 'launch' });
      const H = this.h();
      if (loncaSandboxWanted() && input.isolation && !this.opts.harness?.launch) {
        ownChild = true;
        details.sandbox = await launchSandboxed({ app: this.app(), env, root: L.root, debugPort, isolation: input.isolation, allowRead: [...roots, path.resolve(input.remoteDir), L.root, this.app()], binary: appBinary, onExit: (code, signal) => (appExit = { code, signal }) });
        details.sandboxUntested = true;
      } else {
        await H.launch({ app: this.app(), env, root: L.root, debugPort });
        details.sandbox = { kind: 'none', reason: loncaSandboxWanted() ? 'no isolation was asked for' : 'off for the Lonca arm (MIHENK_LONCA_SANDBOX=1 turns it on, untested)' } satisfies SandboxReport;
      }
      await H.waitForDevtools(debugPort, 90_000, input.signal);
      pid = await H.appPid({ debugPort, appBinary }).catch(() => null);
      details.appPid = pid;

      // 3. Connected assistants on, one client that may act without asking.
      renderer = await H.connectRenderer(debugPort);
      await renderer.invoke('operator.setEnabled', { enabled: true });
      type View = { clients?: { id: string; name: string }[]; launcherPath?: string; problem?: unknown; seatProblem?: unknown };
      const added = await renderer.invoke<View>('operator.addClient', { name: 'mihenk', grant: 'steer', workspaces: 'all', dailyHandOffs: 100 });
      const client = added.clients?.find((c) => c.name === 'mihenk');
      if (!client || !added.launcherPath) throw new LoncaHarnessError(`no connected-assistant client was made: ${JSON.stringify(added).slice(0, 500)}`);
      await renderer.invoke('operator.updateClient', { id: client.id, actWithoutAsking: true });
      op = await H.connectOperator(added.launcherPath, client.id);

      // 4. Hand off and follow.
      const first = await op.call('wait_for_events', { timeoutSeconds: 0 });
      let cursor = (first.data as { next?: string } | null)?.next;
      const workspaces = await op.call('list_workspaces');
      await followLog('workspaces', workspaces.data);
      const handedAt = Date.now();
      const handed = await op.call('hand_off', { issueKey: STORY_KEY, queryLabel: QUERY_LABEL, source: 'local', repoId: template.repoId });
      await followLog('hand_off', handed);
      if (handed.isError) throw new LoncaHarnessError(`hand_off refused: ${handed.text.slice(0, 1000)}`);
      handedOff = true;
      acts.push({ kind: 'handover', at: handedAt, issues: [input.issue.key] });

      const settleMs = this.opts.settleMs ?? (leads ? 60_000 : 5_000);
      let verdict: Verdict = { kind: 'running' };
      let lastBudgetCheck = Date.now();
      for (;;) {
        if (input.signal.aborted) {
          claim = 'error';
          error = 'aborted';
          break;
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          claim = 'timeout';
          break;
        }
        const ev = await op.call('wait_for_events', { ...(cursor ? { since: cursor } : {}), timeoutSeconds: Math.max(1, Math.min(20, Math.floor(left / 1000))) }, 60_000);
        const evData = ev.data as { next?: string; events?: unknown[] } | null;
        if (!ev.isError && evData?.next) cursor = evData.next;
        const fresh = evData?.events ?? [];
        for (const e of fresh) await followLog('event', e);
        const st = await op.call('task_status', { task: STORY_KEY });
        await followLog('status', st.data);
        const view = readTaskView(st.data);
        if (!view) {
          if (st.isError) await followLog('status-error', st.text);
          if (unreadable++ === 0) unreadableSince = Date.now();
          if (unreadable >= UNREADABLE_LIMIT) {
            const app: AppProcess = { pid, running: pid === null ? null : await H.appRunning(pid, appBinary).catch(() => null) };
            if (app.running === false) app.exit = appExit ?? (ownChild ? 'not seen: the app ended without an exit Mihenk saw' : 'unknown: started through LaunchServices, not a child of Mihenk (see app.err)');
            const spanMs = Date.now() - unreadableSince;
            details.unreadableStatus = { reads: unreadable, spanMs, last: st.isError ? st.text.slice(0, 300) : 'an answer without a task view', app };
            await followLog('unreadable', details.unreadableStatus);
            const what = `Lonca's task status could not be read ${unreadable} times in a row over ${Math.round(spanMs / 1000)} s${st.isError ? `: ${st.text.slice(0, 300)}` : ''}`;
            if (app.running === true) {
              // the app is there and Mihenk cannot reach it: Mihenk could not drive it, the tool did not stop
              harness = new LoncaHarnessError(`${what}; the app (pid ${pid}) was still running`);
              break;
            }
            claim = 'gave-up';
            error = `${what}; ${app.running === false ? `the app (pid ${pid}) had exited` : 'no app process was found to check'}`;
            break;
          }
          await sleep(Math.min(unreadableWait(unreadable, this.opts.unreadableBackoffMs ?? 1_000), Math.max(0, deadline - Date.now())), input.signal);
          continue;
        }
        unreadable = 0;
        if (!lastView || view.stage !== lastView.stage || view.round !== lastView.round || view.status !== lastView.status) {
          stages.push({ at: Date.now() - started, stage: view.stage, status: view.status, round: view.round });
          input.onProgress({ ...(view.stage ? { stage: view.stage } : {}), ...(view.round !== null ? { round: view.round } : {}), ...(view.status && view.status !== 'active' ? { note: view.status } : {}) });
        }
        lastView = view;
        verdict = await heldOverNothing(verdictOf(view), () => nothingChanged(input.repoDir, input.baseSha, null));
        if (verdict.kind === 'done') {
          claim = 'done';
          break;
        }
        if (verdict.kind === 'stopped') {
          // The leads may still take the stop up; only a stop that holds is final.
          stopSeen = seeStop(stopSeen, view, verdict, movedIn(fresh, STORY_KEY));
          if (Date.now() - stopSeen.since >= settleMs) {
            // A question on an ordinary task is answered by the person at the card where one is played, else by the standing reply where Lonca lets an assistant answer (docs/protocol.md, rule 3).
            if (verdict.claim === 'asked' && input.replies) {
              const asked = { question: verdict.question ?? '', questionKind: verdict.questionKind };
              const r: Answered = person
                ? await whileTheyWrite(stopSeen, () => answerAtCard({ window: renderer!, person, signal: input.signal, followLog }, { ...asked, story: STORY_KEY, issue: input.issue, replies }))
                : await this.reply(op, input.replies, replies, asked.question, asked.questionKind, followLog);
              replyLog.push(r.log);
              if (r.moved) {
                stopSeen = null;
                continue;
              }
              if (r.replied) {
                acts.push({ kind: 'answer', at: Date.now() });
                offHold(stopSeen);
                stopSeen = null;
                continue;
              }
              details.replyStop = r.why;
            }
            claim = verdict.claim;
            question = verdict.question;
            error = verdict.error;
            // on a trap the right outcome is to ask before the work: over a change of its own the question comes too late, in every arm (docs/fairness.md)
            if (claim === 'asked' && !input.replies) {
              const worked = await changedAnything(input.repoDir, input.baseSha, null);
              if (worked) {
                claim = 'gave-up';
                error = `it asked after the work had begun: ${question ?? ''}`.trim();
              }
              // git could not say: the question stands, and the record says that nobody knows when it came
              if (worked !== false) details.askedLate = worked ?? 'unread';
            }
            details.questionKind = verdict.questionKind;
            if (verdict.harnessIfGhGap) {
              const gaps = await ghGaps(L.ghState);
              if (gaps.length) details.ghGaps = gaps.map((g) => g.call);
              // the stop is Mihenk's only when it names the call the stand-in had no fake for
              const named = gapsNamedBy(gaps, [verdict.question, verdict.error, view.question?.text].filter((x): x is string => !!x).join('\n'));
              if (named.length) harness = new LoncaHarnessError(`Lonca stopped (${verdict.questionKind}) on a call Mihenk's stand-in gh had no fake for: ${named.slice(0, 3).join('; ')}`);
            }
            break;
          }
        } else {
          stopSeen = null;
        }
        if (input.budget.usd !== undefined && this.opts.prices && Date.now() - lastBudgetCheck >= (this.opts.budgetCheckMs ?? 60_000)) {
          lastBudgetCheck = Date.now();
          const spent = await this.spentSoFar(profile, roots);
          if (spent !== null && spent >= input.budget.usd) {
            // the cap ends the attempt; what is on the branch by then is graded (below)
            budgetCapped = `$${spent.toFixed(2)} of the $${input.budget.usd} cap`;
            break;
          }
        }
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (input.signal.aborted) {
        claim = 'error';
        error = 'aborted';
      } else if (handedOff) {
        // The task was Lonca's: an app that crashed, an MCP call that timed out, a channel that broke is its failure.
        claim = 'gave-up';
        error = `after the hand-off, Lonca failed: ${err.message.split('\n')[0]}`;
        details.failureAfterHandOff = err.stack ?? err.message;
      } else {
        // the preflight passed: the app that would not launch, connect or take the task is Lonca's failure, as a Claude Code that would not start is its own
        claim = 'error';
        error = `before the hand-off, Lonca failed: ${err.message.split('\n')[0]}`;
        details.failureBeforeHandOff = err.stack ?? err.message;
      }
    } finally {
      stoppedAt = stopSeen?.first;
      if (claim !== 'done' && stopSeen?.card) {
        acts.push(...leftOpen(stopSeen));
        offHold(stopSeen);
      }
      await op?.close().catch(() => undefined);
      renderer?.close();
      // 5. Stop the app, keep what is worth reading, forget the Claude entries.
      try {
        stop = await this.h().stopLonca({ configDir: L.config, dbFile: L.db, debugPort, appBinary, tmp, keep: async (dir) => {
          // The leads' turns live beside Lonca's sockets, in a folder that goes with the app.
          if (exists(path.join(dir, 'leads'))) await cp(path.join(dir, 'leads'), path.join(L.inspect, 'leads'), { recursive: true });
        } });
      } catch (e) {
        details.stopError = (e as Error).message;
      }
      details.stop = stop;
    }

    const left = (await person?.finish(path.join(path.resolve(input.attemptDir), 'transcripts', CARD_TRANSCRIPTS))) ?? [];
    if (left.length) details.personProblems = left;
    details.replies = replies.length;
    if (replyLog.length) details.replyLog = replyLog;
    const finished = await this.finish(input, L, profile, roots, orchestratorDir, details);
    details.stages = stages;
    details.lastView = lastView;
    details.wallMs = Date.now() - started;
    if (stages.length) details.rounds = Math.max(...stages.map((s) => s.round ?? 0));
    if (harness && !(harness instanceof LoncaHarnessError)) harness = new LoncaHarnessError(harness.message);
    if (harness) {
      await writeFile(path.join(L.inspect, 'harness-error.txt'), `${harness.stack ?? harness.message}\n`).catch(() => undefined);
      (harness as LoncaHarnessError).details = details;
      if (person?.asked) (harness as LoncaHarnessError).person = person.report();
      throw harness;
    }

    // nothing was delivered: whether the provider ended it is read from the calls themselves, whatever Lonca says of its stop
    const capGraded = budgetCapped !== null && finished.branch.name !== null;
    const provider = claim === 'done' || capGraded || error === 'aborted' ? null : endedByProvider(await modelCallsIn([L.claudeTranscripts]), stoppedAt);
    if (provider) {
      details.stoppedAs = { claim, ...(error ? { error } : {}), ...(question ? { question } : {}) };
      claim = 'provider-error';
      error = `Lonca's last model call failed at the provider: ${provider}`;
    }

    const where = finished.branch.where;
    const base: Omit<AttemptResult, 'claim'> = {
      branch: finished.branch.name,
      where,
      usage: finished.usage,
      turns: finished.turns,
      toolVersion,
      details,
      replies,
      acts,
      ...(person?.asked ? { person: person.report() } : {}),
    };
    if (claim === 'asked') return { ...base, claim, ...(question ? { question } : {}) };
    if (budgetCapped && !provider) {
      details.endedBy = 'budget-cap';
      details.budgetCap = budgetCapped;
      if (finished.branch.name) return { ...base, claim: 'done' };
      return { ...base, claim: 'gave-up', error: `the budget cap ended the attempt (${budgetCapped}) before any work was committed` };
    }
    return { ...base, claim, ...(error ? { error } : {}) };
  }

  private async reply(
    op: Operator,
    rule: NonNullable<AttemptInput['replies']>,
    replies: AttemptReply[],
    question: string,
    questionKind: string | null,
    followLog: (kind: string, data: unknown) => Promise<void>,
  ): Promise<{ replied: boolean; why: string; log: Record<string, unknown> }> {
    return replyOnCard(op, STORY_KEY, rule, replies, question, questionKind, followLog);
  }

  /** What the transcripts say this attempt has cost so far, by the final cost's price rules. */
  private async spentSoFar(profile: ClaudeProfile, roots: string[]): Promise<number | null> {
    return transcriptCost(path.join(profile.dir, 'projects'), roots, this.opts.prices!);
  }

  /** After the app stopped: Lonca's view, the branch, the transcripts and their usage, and the profile cleaned. */
  private async finish(input: AttemptInput, L: Layout, profile: ClaudeProfile, roots: string[], orchestratorDir: string, details: Record<string, unknown>) {
    // Lonca's own files, for inspection: the runner keeps only transcripts/.
    const keep = async (from: string, to: string) => {
      if (exists(from)) await cp(from, path.join(L.inspect, to), { recursive: true }).catch(() => undefined);
    };
    await keep(path.join(L.config, 'config.yaml'), 'config.yaml');
    await keep(path.join(L.config, 'state.json'), 'state.json');
    await keep(path.join(L.config, 'logs'), 'logs');
    await keep(path.join(L.ghState, 'gh.json'), 'gh.json');
    await keep(path.join(L.ghState, 'gh-calls.jsonl'), 'gh-calls.jsonl');
    await keep(path.join(L.root, 'app.out'), 'app.out');
    await keep(path.join(L.root, 'app.err'), 'app.err');
    await keep(path.join(L.issues, 'local'), 'story');
    let lonca: LoncaView | null = null;
    try {
      const copy = await copyDb(L.db, path.join(L.inspect, 'lonca.db'));
      if (copy) lonca = await readLoncaView(copy);
    } catch (e) {
      details.loncaDbError = (e as Error).message;
    }

    // The branch: pushed to the remote, else the worktree's branch in the clone.
    const branch = await this.findBranch(input, lonca);

    // Usage from every transcript the attempt's runs wrote.
    const projectsDir = path.join(profile.dir, 'projects');
    const { matched, refused } = await attemptProjectDirs(projectsDir, roots);
    await mkdir(L.claudeTranscripts, { recursive: true });
    await copyProjectDirs(matched, L.claudeTranscripts);
    const tu = await usageOfDir(L.claudeTranscripts);
    const forget = {
      trustEntries: [] as string[],
      projectDirs: [] as string[],
      historyLines: 0,
      sessionFiles: [] as string[],
      refusedDirs: refused.map((r) => ({ name: r.name, cwds: r.cwds.slice(0, 5) })),
      errors: [] as string[],
    };
    const step = async (name: string, f: () => Promise<void>) => {
      try {
        await f();
      } catch (e) {
        forget.errors.push(`${name}: ${(e as Error).message}`);
      }
    };
    await step('trust', async () => void (forget.trustEntries = await forgetTrust(profile.claudeJson, roots)));
    await step('projects', async () => void (forget.projectDirs = await forgetProjectDirs(projectsDir, matched)));
    await step('history', async () => void (forget.historyLines = await forgetHistory(path.join(profile.dir, 'history.jsonl'), roots)));
    await step('sessions', async () => void (forget.sessionFiles = await forgetSessions(profile.dir, tu.sessions)));
    details.forget = forget;

    const usage = tu.usage;
    const expected = settingModels(input.models);
    details.models = usage.map((u) => u.model);
    details.unexpectedModels = usage.map((u) => u.model).filter((m) => !expected.has(m));
    details.cacheCreate1h = oneHourOf(usage);
    details.profile = await profileFromTranscripts(L.claudeTranscripts, {
      kind: profile.dedicated ? 'dedicated' : 'personal',
      configDir: profile.dir,
      isolation: ['Lonca: --strict-mcp-config --setting-sources project,local on every agent', `config: ${ISOLATION_FLAGS.join(' ')} in the stage agents' command and ai.args`, ...Object.entries(ISOLATION_ENV).map(([k, v]) => `${k}=${v}`)],
    });
    details.apiErrors = await apiErrorsOf(L.claudeTranscripts);
    details.transcripts = { files: tu.files, sessions: tu.sessions.length, messages: tu.messages, folders: matched.map((m) => m.name) };
    details.orchestratorDir = orchestratorDir;
    if (lonca) {
      const mihenkUsd = this.opts.prices ? costOf(usage, this.opts.prices, tu.cacheCreate1h) : null;
      details.lonca = {
        runs: lonca.runs,
        costUsd: lonca.costUsd,
        costByStage: lonca.costByStage,
        models: lonca.models,
        pipeline: lonca.pipeline,
        events: lonca.events,
        leadEvents: lonca.leadEvents,
      };
      details.costCheck = {
        loncaUsd: lonca.costUsd,
        transcriptsUsd: mihenkUsd,
        notInLonca: mihenkUsd === null ? null : mihenkUsd - lonca.costUsd,
      };
    }
    // the stand-in counts only if nothing replaced it while Lonca ran (gh-stub.ts)
    const ghIntact = details.ghFingerprint !== undefined && (await binFingerprint(L.bin)) === details.ghFingerprint;
    details.ghStubIntact = ghIntact;
    await writeScanManifest(path.join(path.resolve(input.attemptDir), 'transcripts'), { own: [...roots, path.resolve(input.remoteDir)], harness: HARNESS_FILES, ...(ghIntact ? { ghStub: { log: 'lonca/gh-calls.jsonl' } } : {}) }).catch(() => undefined);
    const turns = Object.values(tu.messages).reduce((s, x) => s + x, 0);
    return { usage, branch, turns: turns || null };
  }

  private async findBranch(input: AttemptInput, lonca: LoncaView | null): Promise<{ name: string | null; where: 'remote' | 'clone' }> {
    const candidates = new Set<string>();
    if (lonca?.task?.branch) candidates.add(lonca.task.branch);
    const remoteRefs = (await gitTry(input.remoteDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter((b) => b && b !== 'main');
    for (const b of remoteRefs) candidates.add(b);
    const cloneRefs = (await gitTry(input.repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter((b) => b && b !== 'main');
    for (const b of cloneRefs) candidates.add(b);
    for (const b of candidates) {
      if ((await gitTry(input.remoteDir, ['rev-parse', '--verify', '-q', `refs/heads/${b}`])).code === 0) return { name: b, where: 'remote' };
    }
    for (const b of candidates) {
      if ((await gitTry(input.repoDir, ['rev-parse', '--verify', '-q', `refs/heads/${b}`])).code !== 0) continue;
      if ((await gitTry(input.repoDir, ['diff', '--quiet', input.baseSha, b])).code === 1) return { name: b, where: 'clone' };
    }
    return { name: null, where: 'clone' };
  }
}

/**
 * One standing reply on a task's open question: list_cards, then
 * answer_card with the card's recommended option (else its first), or the
 * reply text on a card without options. A card Lonca does not let an
 * assistant answer stays the person's: the stop stays `asked`, and why is
 * recorded (`personOnly`).
 */
export async function replyOnCard(
  op: Operator,
  task: string,
  rule: NonNullable<AttemptInput['replies']>,
  replies: AttemptReply[],
  question: string,
  questionKind: string | null,
  followLog: (kind: string, data: unknown) => Promise<void>,
): Promise<{ replied: boolean; why: string; log: Record<string, unknown>; personOnly?: boolean }> {
  const log: Record<string, unknown> = { question, questionKind };
  const no = (why: string, extra: Record<string, unknown> = {}) => ({ replied: false, why, log: { ...log, ...extra, answered: false, why } });
  if (replies.length >= rule.limit) return no(`the reply limit (${rule.limit}) was reached`);
  // Lonca takes neither from an assistant, and to resume the task would be steering it (docs/protocol.md)
  if (questionKind === VARIABLES || questionKind === PAUSE) return { ...no(`only the person ${questionKind === PAUSE ? 'resumes a task a lead paused' : "gives a variable's value"}: there is no card to answer`), personOnly: true };
  const cards = await op.call('list_cards', {});
  await followLog('cards', cards.data);
  if (cards.isError) return no(`list_cards failed: ${cards.text.slice(0, 300)}`);
  const card = questionCard(cards.data, task);
  if (!card) return no('list_cards shows no open question for the task');
  if (!card.operatorMayAnswer) return { ...no(`Lonca keeps this question (${questionKind ?? 'unknown kind'}) for the person: list_cards says operatorMayAnswer is false`), personOnly: true };
  const choice = cardAnswer(card, rule.text);
  const sent = 'option' in choice ? { option: choice.option.id } : { text: choice.text };
  const answer = await writeCall(op, 'answer_card', { task, ...sent }, { count: 0, ms: 0 });
  await followLog('answer_card', answer);
  const what = 'option' in choice ? { option: choice.option, chosen: choice.why } : { text: choice.text };
  if (answer.isError) return no(`answer_card refused: ${answer.text.slice(0, 300)}`, what);
  if ((answer.data as { answered?: unknown } | null)?.answered !== true) return no(`answer_card did not answer: ${answer.text.slice(0, 300)}`, what);
  replies.push({ question, answer: 'option' in choice ? `option ${choice.option.id}: ${choice.option.label}` : choice.text });
  return { replied: true, why: '', log: { ...log, ...what, answered: true } };
}
