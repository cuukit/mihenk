import { appendFile, chmod, cp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeScanManifest } from '../../grader/canary.js';
import { costOf, oneHourOf } from '../../models/prices.js';
import { exists } from '../../util/fs.js';
import { gitTry } from '../../util/git.js';
import { toolStarted } from '../../util/private.js';
import { FIXED_ENV } from '../env.js';
import { binFingerprint } from '../gh-stub.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromTranscripts } from '../profile.js';
import type { SandboxReport } from '../sandbox.js';
import { deliveredPr, writeWorldGh, type PrMatch, type TaskMatch, type WorldPr } from '../../merge/world.js';
import type { AttemptReply, BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, Claim, MergeWorld, ModelUsage } from '../types.js';
import {
  gapsNamedBy,
  ghGaps,
  HARNESS_FILES,
  installFakeGh,
  layout,
  LoncaAdapter,
  LoncaHarnessError,
  replyOnCard,
  settingModels,
  sleep,
  UNREADABLE_LIMIT,
  unreadableWait,
  writeCall,
  type AppProcess,
  type LoncaHarness,
  type LoncaOptions,
} from './adapter.js';
import { readTaskView, verdictOf, type TaskView } from './claim.js';
import { batchConfigTemplate, instantiateBatch, LOCAL_PREFIX, LONCA_DEFAULT_CONCURRENCY, QUERY_LABEL, settingsFile, shellQuote, storyFile } from './config.js';
import { copyDb, readLoncaView } from './db.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust, trustFolder } from './forget.js';
import type { Operator } from './mcp.js';
import { claudeProfile, loncaPath, which, withRealpaths } from './paths.js';
import { installShimFor } from './install.js';
import { loncaManager, type PackageManager } from './preflight.js';
import { freePort, freePortRange, orchestratorDirFor, type StopReport } from './proc.js';
import { apiErrorsOf, attemptProjectDirs, copyProjectDirs, transcriptCost, usageOfDir, type ProjectMatch } from './transcripts.js';

/** Statuses in which a task is in progress: a stage agent or a lead works on it (queued and waiting ones are not). */
const IN_PROGRESS = new Set(['active', 'consulting']);

/** One task of the batch as Lonca holds it. */
type Unit = {
  t: BatchTaskInput;
  key: string;
  repoId: string;
  worktrees: string;
  /** The task's own places: its clone and its worktrees. */
  roots: string[];
  ghState: string;
  port: number;
  settled: boolean;
  settledMs: number | null;
  claim: Claim | null;
  claimedDone: boolean;
  question?: string;
  error?: string;
  questionKind?: string | null;
  personOnly?: boolean;
  infra?: string;
  stopSeen: { key: string; since: number } | null;
  lastView: TaskView | null;
  stages: { at: number; stage: string | null; status: string | null; round: number | null }[];
  replies: AttemptReply[];
  replyLog: Record<string, unknown>[];
  replyStop?: string;
};

/**
 * Lonca on a batch (docs/batch.md): ONE app, ONE throwaway profile, one
 * workspace that holds every task's clone as a repository of its own, one
 * local story per task, and every hand_off issued back to back at t0. From
 * then on Mihenk only follows: Lonca's own load control and defaults decide
 * how many tasks run at once (the config writes no concurrency). A task
 * settles when it reaches a PR, ends on a question past the reply rule, or
 * stops; a person-only question on one task never stops the others.
 */
export class LoncaBatchAdapter implements BatchAdapter {
  readonly id = 'lonca';
  readonly arm = 'lonca';
  private readonly single: LoncaAdapter;

  constructor(private readonly opts: LoncaOptions = {}) {
    this.single = new LoncaAdapter(opts);
  }

  versions(): Promise<Record<string, string>> {
    return this.single.versions();
  }

  claudeProfileKind(): 'dedicated' | 'personal' {
    return this.single.claudeProfileKind();
  }

  async preflight(input: BatchInput): Promise<string | null> {
    for (const t of input.tasks) {
      const p = await this.single.preflight({ ...t, signal: input.signal, onProgress: () => undefined });
      if (p) return `${t.issue.key}: ${p}`;
    }
    return null;
  }

  async runBatch(input: BatchInput): Promise<BatchResult> {
    const release = toolStarted();
    try {
      return await this.runOnce(input);
    } finally {
      release();
    }
  }

  private async runOnce(input: BatchInput): Promise<BatchResult> {
    const started = Date.now();
    const deadline = started + input.budget.minutes * 60_000;
    const versions = await this.versions();
    const toolVersion = `Lonca ${versions.lonca}`;
    const L = layout(input.batchDir);
    const profile = claudeProfile();
    const leads = this.opts.leads ?? true;
    const tmp = os.tmpdir();
    const orchestratorDir = orchestratorDirFor(L.config, tmp);
    const H: LoncaHarness = this.single.h();
    const world = input.world;
    // a merge batch is N issues of ONE repository: one entry in the config, every story handed off to it (docs/merge-batch.md)
    const template = world
      ? batchConfigTemplate([{ task: input.name, fixture: input.tasks[0]!.fixture }], input.models)
      : batchConfigTemplate(input.tasks.map((t) => ({ task: t.issue.key, fixture: t.fixture })), input.models);
    const taken = new Set<number>();
    const units: Unit[] = [];
    for (const [i, t] of input.tasks.entries()) {
      const repo = template.repos[world ? 0 : i]!;
      const repoDir = path.resolve(t.repoDir);
      const worktrees = path.join(path.dirname(repoDir), 'worktrees', path.basename(repoDir));
      const port = t.fixture.run ? (t.port ?? (await freePortRange(1, taken))) : 0;
      if (port) taken.add(port);
      units.push({
        t,
        key: `${LOCAL_PREFIX}-${i + 1}`,
        repoId: repo.repoId,
        worktrees,
        // in a merge batch the clone and its worktrees are every task's: their runs are the batch's, not one task's
        roots: withRealpaths(world ? [path.resolve(t.attemptDir)] : [repoDir, worktrees, path.resolve(t.attemptDir)]),
        ghState: world ? world.stateDir : path.join(L.root, 'gh', repo.repoId, 'gh-state'),
        port,
        settled: false,
        settledMs: null,
        claim: null,
        claimedDone: false,
        stopSeen: null,
        lastView: null,
        stages: [],
        replies: [],
        replyLog: [],
      });
    }
    const allRoots = withRealpaths([path.resolve(input.batchDir), path.resolve(input.root), ...units.flatMap((u) => [path.resolve(u.t.repoDir), u.worktrees, path.resolve(u.t.attemptDir)]), orchestratorDir]);
    const pinned = input.models.default.model;
    const details: Record<string, unknown> = {
      leads,
      autonomy: leads ? 'autopilot' : 'assistant',
      claudeProfile: profile.dedicated ? 'dedicated' : 'own',
      pinnedNonStageModel: pinned,
      // the config leaves `concurrency` out: Lonca's own default decides what runs at once
      concurrency: { written: null, ...LONCA_DEFAULT_CONCURRENCY },
      tasks: Object.fromEntries(units.map((u) => [u.t.issue.key, { story: u.key, repoId: u.repoId }])),
      usageSource: world
        ? 'transcripts: one repository for every task, so every run is the batch\'s'
        : 'transcripts: each task\'s own runs (its clone and worktrees) are the task\'s; the leads\' and every run outside one task\'s folders are the batch\'s',
      ...(world ? { merge: { repository: template.repos[0]!.repoId, settle: 'a task settles when its pull request is merged, or on a stop past the reply rule' } } : {}),
    };
    const followLog = async (kind: string, data: unknown) => {
      await appendFile(L.followLog, `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`).catch(() => undefined);
    };

    // 1. The profile: the config with every repository, one story per task, a stand-in gh per repository.
    for (const d of [L.config, path.join(L.config, 'state'), L.bin, L.zdot, L.e2eTmp, L.inspect, ...units.flatMap((u) => [path.join(L.issues, 'local', u.key), ...(world ? [] : [u.ghState])])]) await mkdir(d, { recursive: true });
    const configText = instantiateBatch(template, { issuesRoot: L.issues, repos: Object.fromEntries(units.map((u) => [u.repoId, { repoPath: path.resolve(u.t.repoDir), portStart: u.port }])) });
    await writeFile(path.join(L.config, 'config.yaml'), configText);
    await writeFile(path.join(L.inspect, 'config.frozen.yaml'), template.text);
    details.config = { hash: template.hash, installs: Object.fromEntries(template.repos.map((r) => [r.task, r.install])), frozen: 'transcripts/lonca/config.frozen.yaml' };
    await writeFile(path.join(L.config, 'state.json'), JSON.stringify(settingsFile(leads)));
    await writeFile(path.join(L.config, 'state', 'config-agent.json'), JSON.stringify({ v: 1, configuredFor: versions.lonca }));
    for (const u of units) {
      await writeFile(path.join(L.issues, 'local', u.key, `${u.key}.md`), storyFile(u.t.issue, u.key));
      if (!world) await writeFile(path.join(u.ghState, 'gh.json'), JSON.stringify({ remote: path.resolve(u.t.remoteDir), repo: `mihenk/${u.repoId}`, nextNumber: 1, prs: [], runs: {}, faults: [] }, null, 2));
    }
    if (world) {
      // one repository, one world: every call reaches the world's state, wherever it is made
      await writeWorldGh(L.bin, world);
    } else {
      // Each repository answers from its own state: the shim picks it by the folder the call is made in.
      const fake = shellQuote(await installFakeGh(L.bin));
      const cases = units.map((u) => `  ${withRealpaths([path.resolve(u.t.repoDir), u.worktrees]).map((r) => `${shellQuote([r])}|${shellQuote([r])}/*`).join('|')}) MIHENK_GH_STATE=${shellQuote([u.ghState])} exec ${fake} "$@" ;;`);
      await writeFile(path.join(L.bin, 'gh'), ['#!/bin/sh', 'here=$(pwd -P)', 'case "$here" in', ...cases, 'esac', 'echo "mihenk fake gh: $here is not a repository of the batch" >&2', 'exit 2', ''].join('\n'));
      await chmod(path.join(L.bin, 'gh'), 0o755);
    }
    // every story at once: one pull request is never two stories' (world.ts, assignPrs)
    const prsOf = async (u: Unit) => (world ? ((await world.prs(units.map(matchOf))).get(u.t.issue.key) ?? []) : []);
    const mergedPr = async (u: Unit) => (await prsOf(u)).find((p) => p.state === 'MERGED') ?? null;
    const byManager = new Map<PackageManager, Unit[]>();
    // one clone in a merge batch: one install shim entry for it
    for (const u of world ? units.slice(0, 1) : units) {
      const m = loncaManager(path.resolve(u.t.repoDir));
      if (m) byManager.set(m, [...(byManager.get(m) ?? []), u]);
    }
    const installs: Record<string, unknown> = {};
    for (const [manager, list] of byManager) {
      const real = which(manager, loncaPath(null));
      if (!real) continue;
      const shim = installShimFor({ manager, real, units: list.map((u) => ({ fixture: u.t.fixture, worktrees: [u.worktrees] })) });
      await writeFile(path.join(L.bin, manager), shim.script);
      await chmod(path.join(L.bin, manager), 0o755);
      installs[manager] = { tasks: list.map((u) => u.t.issue.key), commands: shim.commands, env: Object.keys(shim.env).sort() };
    }
    details.install = installs;
    details.ghFingerprint = await binFingerprint(L.bin);
    await writeFile(L.shell, `#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nZDOTDIR=${shellQuote([L.zdot])} exec /bin/zsh "$@"\n`);
    await chmod(L.shell, 0o755);
    await writeFile(L.gitconfig, ['[user]', '\tname = Mihenk Agent', '\temail = agent@mihenk.invalid', '[init]', '\tdefaultBranch = main', '[commit]', '\tgpgsign = false', '[tag]', '\tgpgsign = false', ''].join('\n'));

    const debugPort = await freePort(taken);
    const env: Record<string, string> = {
      LONCA_CONFIG_DIR: L.config,
      LONCA_E2E_HIDDEN: '1',
      LONCA_E2E_TMP: L.e2eTmp,
      SHELL: L.shell,
      PATH: this.single.appPath(L.bin),
      GIT_CONFIG_GLOBAL: L.gitconfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...FIXED_ENV,
      ...ISOLATION_ENV,
      TMPDIR: tmp,
      ANTHROPIC_MODEL: pinned,
      ...(profile.configDir ? { CLAUDE_CONFIG_DIR: profile.configDir } : {}),
    };

    let stop: StopReport | null = null;
    let harness: Error | null = null;
    let handedOff = 0;
    let t0 = 0;
    let endedBy: BatchEnd = 'settled';
    let budgetCapped: string | null = null;
    let failure: string | null = null;
    let unreadable = 0;
    let unreadableSince = 0;
    let pid: number | null = null;
    let peak = 0;
    const parallelism: { at: number; running: number }[] = [];
    let op: Operator | null = null;
    let renderer: Awaited<ReturnType<LoncaHarness['connectRenderer']>> | null = null;
    const appBinary = await this.single.appBinary();
    const since = () => Date.now() - (t0 || started);

    try {
      details.trusted = [];
      for (const u of world ? units.slice(0, 1) : units) (details.trusted as string[]).push(...(await trustFolder(profile.claudeJson, path.resolve(u.t.repoDir))));
      input.onProgress(null, { stage: 'launch' });
      await H.launch({ app: this.single.app(), env, root: L.root, debugPort });
      details.sandbox = { kind: 'none', reason: 'off for the Lonca arm' } satisfies SandboxReport;
      await H.waitForDevtools(debugPort, 90_000, input.signal);
      pid = await H.appPid({ debugPort, appBinary }).catch(() => null);
      details.appPid = pid;
      renderer = await H.connectRenderer(debugPort);
      await renderer.invoke('operator.setEnabled', { enabled: true });
      type View = { clients?: { id: string; name: string }[]; launcherPath?: string };
      const added = await renderer.invoke<View>('operator.addClient', { name: 'mihenk', grant: 'steer', workspaces: 'all', dailyHandOffs: Math.max(100, units.length) });
      const client = added.clients?.find((c) => c.name === 'mihenk');
      if (!client || !added.launcherPath) throw new LoncaHarnessError(`no connected-assistant client was made: ${JSON.stringify(added).slice(0, 500)}`);
      await renderer.invoke('operator.updateClient', { id: client.id, actWithoutAsking: true });
      op = await H.connectOperator(added.launcherPath, client.id);

      // 2. Every hand_off back to back, at t0; then Mihenk only follows.
      const first = await op.call('wait_for_events', { timeoutSeconds: 0 });
      let cursor = (first.data as { next?: string } | null)?.next;
      await followLog('workspaces', (await op.call('list_workspaces')).data);
      t0 = Date.now();
      details.launchMs = t0 - started;
      // Lonca takes ten writes a minute from a connected assistant: a larger batch waits
      // out the window inside the hand-over, and t0 stays at the first hand-off.
      const writeWaits = { count: 0, ms: 0 };
      for (const u of units) {
        const handed = await writeCall(op, 'hand_off', { issueKey: u.key, queryLabel: QUERY_LABEL, source: 'local', repoId: u.repoId }, writeWaits, this.opts.writeLimitWaitMs, input.signal);
        await followLog('hand_off', { task: u.t.issue.key, ...handed });
        if (handed.isError) throw new LoncaHarnessError(`hand_off of ${u.t.issue.key} (${u.key}) refused: ${handed.text.slice(0, 1000)}`);
        handedOff++;
      }
      details.handOffMs = Date.now() - t0;
      details.writeLimitWaits = writeWaits;

      const settleMs = this.opts.settleMs ?? (leads ? 60_000 : 5_000);
      let lastBudgetCheck = Date.now();
      for (;;) {
        if (input.signal.aborted) {
          endedBy = 'interrupted';
          break;
        }
        const open = units.filter((u) => !u.settled);
        if (!open.length) break;
        const left = deadline - Date.now();
        if (left <= 0) {
          endedBy = 'time-budget';
          break;
        }
        const ev = await op.call('wait_for_events', { ...(cursor ? { since: cursor } : {}), timeoutSeconds: Math.max(1, Math.min(20, Math.floor(left / 1000))) }, 60_000);
        const evData = ev.data as { next?: string; events?: unknown[] } | null;
        if (!ev.isError && evData?.next) cursor = evData.next;
        const fresh = evData?.events ?? [];
        for (const e of fresh) await followLog('event', e);
        let unreadableNow = false;
        for (const u of open) {
          // in a merge batch a task is done when the world merged its pull request, whatever Lonca has seen of it yet
          const merged = await mergedPr(u);
          if (merged) {
            Object.assign(u, { settled: true, settledMs: since(), claim: 'done', claimedDone: true });
            await followLog('merged', { task: u.t.issue.key, pr: merged.number });
            continue;
          }
          const st = await op.call('task_status', { task: u.key });
          await followLog('status', { task: u.t.issue.key, data: st.data });
          const view = readTaskView(st.data);
          if (!view) {
            unreadableNow = true;
            continue;
          }
          if (!u.lastView || view.stage !== u.lastView.stage || view.round !== u.lastView.round || view.status !== u.lastView.status) {
            u.stages.push({ at: since(), stage: view.stage, status: view.status, round: view.round });
            input.onProgress(u.t.issue.key, { ...(view.stage ? { stage: view.stage } : {}), ...(view.round !== null ? { round: view.round } : {}), ...(view.status && view.status !== 'active' ? { note: view.status } : {}) });
          }
          u.lastView = view;
          const verdict = verdictOf(view);
          if (verdict.kind === 'done') {
            // an open pull request is not delivery in a merge batch: Lonca goes on watching it (rebase on a conflict)
            if (world && view.stage !== 'done') {
              u.stopSeen = null;
              continue;
            }
            Object.assign(u, { settled: true, settledMs: since(), claim: 'done', claimedDone: true });
            continue;
          }
          if (verdict.kind !== 'stopped') {
            u.stopSeen = null;
            continue;
          }
          // The leads may still take the stop up; only a stop that holds is final.
          const stopKey = `${view.stage}|${view.status}|${verdict.questionKind}|${view.question?.text ?? ''}`;
          if (!u.stopSeen || u.stopSeen.key !== stopKey || fresh.length > 0) u.stopSeen = { key: stopKey, since: Date.now() };
          if (Date.now() - u.stopSeen.since < settleMs) continue;
          if (verdict.claim === 'asked' && u.t.replies) {
            const r = await replyOnCard(op, u.key, u.t.replies, u.replies, verdict.question ?? '', verdict.questionKind, followLog);
            u.replyLog.push(r.log);
            if (r.replied) {
              u.stopSeen = null;
              continue;
            }
            u.replyStop = r.why;
            // a question Lonca keeps for the person settles this task only: the others go on
            if (r.personOnly) u.personOnly = true;
          }
          Object.assign(u, { settled: true, settledMs: since(), claim: verdict.claim, questionKind: verdict.questionKind, ...(verdict.question ? { question: verdict.question } : {}), ...(verdict.error ? { error: verdict.error } : {}) });
          if (verdict.harnessIfGhGap) {
            const gaps = await ghGaps(u.ghState);
            const named = gapsNamedBy(gaps, [verdict.question, verdict.error, view.question?.text].filter((x): x is string => !!x).join('\n'));
            if (named.length) u.infra = `Lonca stopped (${verdict.questionKind}) on a call Mihenk's stand-in gh had no fake for: ${named.slice(0, 3).join('; ')}`;
          }
        }
        // in progress: a stage agent or a lead at work on the task; the peak is what Lonca chose to run at once
        const running = units.filter((u) => !u.settled && u.lastView?.status && IN_PROGRESS.has(u.lastView.status)).length;
        if (!parallelism.length || parallelism[parallelism.length - 1]!.running !== running) parallelism.push({ at: since(), running });
        peak = Math.max(peak, running);
        if (unreadableNow) {
          if (unreadable++ === 0) unreadableSince = Date.now();
          if (unreadable >= UNREADABLE_LIMIT) {
            const app: AppProcess = { pid, running: pid === null ? null : await H.appRunning(pid, appBinary).catch(() => null) };
            const spanMs = Date.now() - unreadableSince;
            details.unreadableStatus = { reads: unreadable, spanMs, app };
            const what = `Lonca's task status could not be read ${unreadable} times in a row over ${Math.round(spanMs / 1000)} s`;
            if (app.running === true) {
              harness = new LoncaHarnessError(`${what}; the app (pid ${pid}) was still running`);
              break;
            }
            failure = `${what}; ${app.running === false ? `the app (pid ${pid}) had exited` : 'no app process was found to check'}`;
            endedBy = 'error';
            break;
          }
          await sleep(Math.min(unreadableWait(unreadable, this.opts.unreadableBackoffMs ?? 1_000), Math.max(0, deadline - Date.now())), input.signal);
        } else {
          unreadable = 0;
        }
        if (input.budget.usd !== undefined && this.opts.prices && Date.now() - lastBudgetCheck >= (this.opts.budgetCheckMs ?? 60_000)) {
          lastBudgetCheck = Date.now();
          const spent = await transcriptCost(path.join(profile.dir, 'projects'), allRoots, this.opts.prices);
          if (spent !== null && spent >= input.budget.usd) {
            budgetCapped = `$${spent.toFixed(2)} of the $${input.budget.usd} cap`;
            endedBy = 'money-cap';
            break;
          }
        }
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (input.signal.aborted) endedBy = 'interrupted';
      else if (handedOff === units.length) {
        // every task was Lonca's: a crash or a broken channel is its failure, on every task still open
        endedBy = 'error';
        failure = `after the hand-off, Lonca failed: ${err.message.split('\n')[0]}`;
        details.failureAfterHandOff = err.stack ?? err.message;
      } else if (err instanceof LoncaHarnessError) {
        harness = err;
      } else {
        // the preflight passed: an app that would not launch, connect or take the batch is Lonca's failure
        endedBy = 'error';
        failure = `before every hand-off was made, Lonca failed: ${err.message.split('\n')[0]}`;
        details.failureBeforeHandOff = err.stack ?? err.message;
      }
    } finally {
      await op?.close().catch(() => undefined);
      renderer?.close();
      try {
        stop = await H.stopLonca({ configDir: L.config, dbFile: L.db, debugPort, appBinary, tmp, keep: async (dir) => {
          if (exists(path.join(dir, 'leads'))) await cp(path.join(dir, 'leads'), path.join(L.inspect, 'leads'), { recursive: true });
        } });
      } catch (e) {
        details.stopError = (e as Error).message;
      }
      details.stop = stop;
    }
    const endedMs = since();
    if (!t0) t0 = started;

    // 3. After the app stopped: what Lonca kept, each task's branch and transcripts, the profile cleaned.
    const keep = async (from: string, to: string) => {
      if (exists(from)) await cp(from, path.join(L.inspect, to), { recursive: true }).catch(() => undefined);
    };
    await keep(path.join(L.config, 'config.yaml'), 'config.yaml');
    await keep(path.join(L.config, 'state.json'), 'state.json');
    await keep(path.join(L.config, 'logs'), 'logs');
    // a merge batch's world is kept by the runner, with the record
    for (const u of world ? [] : units) {
      await keep(path.join(u.ghState, 'gh.json'), `gh/${u.repoId}/gh.json`);
      await keep(path.join(u.ghState, 'gh-calls.jsonl'), `gh/${u.repoId}/gh-calls.jsonl`);
    }
    await keep(path.join(L.root, 'app.out'), 'app.out');
    await keep(path.join(L.root, 'app.err'), 'app.err');
    await keep(path.join(L.issues, 'local'), 'story');
    try {
      const copy = await copyDb(L.db, path.join(L.inspect, 'lonca.db'));
      if (copy) {
        const v = await readLoncaView(copy);
        details.lonca = { runs: v.runs, costUsd: v.costUsd, costByStage: v.costByStage, models: v.models, events: v.events, leadEvents: v.leadEvents };
      }
    } catch (e) {
      details.loncaDbError = (e as Error).message;
    }

    const projectsDir = path.join(profile.dir, 'projects');
    const all = await attemptProjectDirs(projectsDir, allRoots);
    const owned = new Set<string>();
    const perTask = new Map<string, { usage: ModelUsage[]; turns: number | null; matched: ProjectMatch[]; sessions: string[]; oneHour: Record<string, number> }>();
    for (const u of units) {
      const { matched } = await attemptProjectDirs(projectsDir, u.roots);
      for (const m of matched) owned.add(m.name);
      const dest = path.join(path.resolve(u.t.attemptDir), 'transcripts', 'claude');
      await mkdir(dest, { recursive: true });
      await copyProjectDirs(matched, dest);
      const tu = await usageOfDir(dest);
      const turns = Object.values(tu.messages).reduce((s, x) => s + x, 0);
      perTask.set(u.t.issue.key, { usage: tu.usage, turns: turns || null, matched, sessions: tu.sessions, oneHour: tu.cacheCreate1h });
    }
    const shared = all.matched.filter((m) => !owned.has(m.name));
    await mkdir(L.claudeTranscripts, { recursive: true });
    await copyProjectDirs(shared, L.claudeTranscripts);
    const su = await usageOfDir(L.claudeTranscripts);
    const forget = { trustEntries: [] as string[], projectDirs: [] as string[], historyLines: 0, sessionFiles: [] as string[], refusedDirs: all.refused.map((r) => ({ name: r.name, cwds: r.cwds.slice(0, 5) })), errors: [] as string[] };
    const step = async (name: string, f: () => Promise<void>) => {
      try {
        await f();
      } catch (e) {
        forget.errors.push(`${name}: ${(e as Error).message}`);
      }
    };
    const sessions = [...su.sessions, ...[...perTask.values()].flatMap((p) => p.sessions)];
    await step('trust', async () => void (forget.trustEntries = await forgetTrust(profile.claudeJson, allRoots)));
    await step('projects', async () => void (forget.projectDirs = await forgetProjectDirs(projectsDir, all.matched)));
    await step('history', async () => void (forget.historyLines = await forgetHistory(path.join(profile.dir, 'history.jsonl'), allRoots)));
    await step('sessions', async () => void (forget.sessionFiles = await forgetSessions(profile.dir, sessions)));
    details.forget = forget;
    const allUsage = [...su.usage, ...[...perTask.values()].flatMap((p) => p.usage)];
    const expected = settingModels(input.models);
    details.unexpectedModels = [...new Set(allUsage.map((u) => u.model))].filter((m) => !expected.has(m));
    details.cacheCreate1h = oneHourOf(su.usage);
    details.profile = await profileFromTranscripts(L.claudeTranscripts, {
      kind: profile.dedicated ? 'dedicated' : 'personal',
      configDir: profile.dir,
      isolation: ['Lonca: --strict-mcp-config --setting-sources project,local on every agent', `config: ${ISOLATION_FLAGS.join(' ')} in the stage agents' command and ai.args`, ...Object.entries(ISOLATION_ENV).map(([k, v]) => `${k}=${v}`)],
    });
    details.apiErrors = await apiErrorsOf(L.claudeTranscripts);
    details.sharedTranscripts = { sessions: su.sessions.length, folders: shared.map((m) => m.name), costUsd: this.opts.prices ? costOf(su.usage, this.opts.prices, su.cacheCreate1h) : null };
    details.parallelism = parallelism;
    details.orchestratorDir = orchestratorDir;
    details.wallMs = Date.now() - started;
    const ghIntact = (await binFingerprint(L.bin)) === details.ghFingerprint;
    details.ghStubIntact = ghIntact;
    const own = [path.resolve(input.batchDir), path.resolve(input.root), ...allRoots, ...units.map((u) => path.resolve(u.t.remoteDir))];
    await writeScanManifest(path.join(path.resolve(input.batchDir), 'transcripts'), { own, harness: [...HARNESS_FILES, 'lonca/gh/'] }).catch(() => undefined);

    if (harness) {
      if (!(harness instanceof LoncaHarnessError)) harness = new LoncaHarnessError(harness.message);
      await writeFile(path.join(L.inspect, 'harness-error.txt'), `${harness.stack ?? harness.message}\n`).catch(() => undefined);
      (harness as LoncaHarnessError).details = details;
      throw harness;
    }
    if (endedBy === 'settled' && units.some((u) => !u.settled)) endedBy = 'tool-stopped';
    if (budgetCapped) details.budgetCap = budgetCapped;

    const tasks: Record<string, BatchTaskResult> = {};
    for (const u of units) {
      const branch = world ? prBranch(await prsOf(u)) : await findBranch(u.t);
      const pt = perTask.get(u.t.issue.key)!;
      await writeScanManifest(path.join(path.resolve(u.t.attemptDir), 'transcripts'), { own, harness: [] }).catch(() => undefined);
      const td: Record<string, unknown> = {
        story: u.key,
        repoId: u.repoId,
        stages: u.stages,
        lastView: u.lastView,
        replies: u.replies.length,
        ...(u.replyLog.length ? { replyLog: u.replyLog } : {}),
        ...(u.replyStop ? { replyStop: u.replyStop } : {}),
        ...(u.questionKind !== undefined ? { questionKind: u.questionKind } : {}),
        transcripts: { folders: pt.matched.map((m) => m.name) },
        cacheCreate1h: pt.oneHour,
        mayAsk: true,
        port: u.port || null,
      };
      const base = {
        branch: branch.name,
        where: branch.where,
        usage: pt.usage,
        turns: pt.turns,
        toolVersion,
        details: td,
        replies: u.replies,
        settledMs: u.settledMs,
        ...(u.personOnly ? { personOnly: true } : {}),
        ...(u.infra ? { infra: u.infra } : {}),
        ...(world ? { prMatch: prMatchOf(u) } : {}),
      };
      if (u.settled && u.claim) {
        tasks[u.t.issue.key] = { ...base, claim: u.claim, claimedDone: u.claimedDone, ...(u.question ? { question: u.question } : {}), ...(u.error ? { error: u.error } : {}) };
        continue;
      }
      // not settled when the batch ended
      if (endedBy === 'time-budget' || endedBy === 'money-cap') {
        td.endedBy = endedBy;
        td.claimBasis = `the batch's ${endedBy === 'time-budget' ? 'time budget' : 'money cap'} ended it: what is committed is graded`;
        tasks[u.t.issue.key] = branch.name ? { ...base, claim: 'done', claimedDone: false } : { ...base, claim: endedBy === 'time-budget' ? 'timeout' : 'gave-up', claimedDone: false, error: `the batch's budget ended with nothing committed for ${u.t.issue.key}` };
      } else if (endedBy === 'interrupted') {
        tasks[u.t.issue.key] = { ...base, claim: 'error', error: 'aborted', claimedDone: false };
      } else {
        tasks[u.t.issue.key] = { ...base, claim: 'gave-up', claimedDone: false, error: failure ?? 'Lonca stopped before the task settled' };
      }
    }
    return {
      tasks,
      sharedUsage: su.usage,
      peakParallelism: handedOff ? peak : null,
      parallelismNote: "from Lonca's task status: tasks with a stage agent or a lead at work (status active or consulting) at once, read at every poll",
      endedBy,
      endedMs,
      t0,
      toolVersion,
      details,
    };
  }
}

/** How a task's pull requests are known in a merge batch: Lonca names its branch and title with the story's key. */
function prMatchOf(u: Unit): PrMatch {
  return { key: u.key, title: u.t.issue.title };
}

/** A story's pull requests are known by its key leading Lonca's branch (`feature/MH-1-<slug>`) or its title (`MH-1: <title>`), else by its title. */
function matchOf(u: Unit): TaskMatch {
  return { task: u.t.issue.key, ...prMatchOf(u) };
}

/** In a merge batch, the task's branch is its pull request's head, on the world's remote. */
function prBranch(prs: WorldPr[]): { name: string | null; where: 'remote' | 'clone' } {
  return { name: deliveredPr(prs)?.head ?? null, where: 'remote' };
}

/** The task's branch: pushed to its remote, else a branch of its clone that differs from the base. */
async function findBranch(t: BatchTaskInput): Promise<{ name: string | null; where: 'remote' | 'clone' }> {
  const refs = async (dir: string) => (await gitTry(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter((b) => b && b !== 'main');
  for (const b of await refs(t.remoteDir)) return { name: b, where: 'remote' };
  for (const b of await refs(t.repoDir)) {
    if ((await gitTry(t.repoDir, ['diff', '--quiet', t.baseSha, b])).code === 1) return { name: b, where: 'clone' };
  }
  return { name: null, where: 'clone' };
}
