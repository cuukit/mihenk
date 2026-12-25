import { appendFile, chmod, cp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeScanManifest } from '../../grader/canary.js';
import { costOf, oneHourOf } from '../../models/prices.js';
import { exists } from '../../util/fs.js';
import { toolStarted } from '../../util/private.js';
import { FIXED_ENV } from '../env.js';
import { binFingerprint } from '../gh-stub.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromTranscripts } from '../profile.js';
import { endedByProvider, modelCallsIn } from '../provider.js';
import type { SandboxReport } from '../sandbox.js';
import { deliveredPr, WORLD_SENTENCE, writeWorldGh, type PrMatch, type TaskMatch } from '../../merge/world.js';
import type { AttemptReply, BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, Claim, MergeWorld, ModelUsage, PersonAct } from '../types.js';
import {
  CARD_TRANSCRIPTS,
  gapsNamedBy,
  ghGaps,
  HARNESS_FILES,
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
import { heldOverNothing, readTaskView, verdictOf, type TaskView } from './claim.js';
import { batchPorts, instantiate, LOCAL_PREFIX, LONCA_BATCH_CONCURRENCY, mergeConfigTemplate, QUERY_LABEL, settingsFile, shellQuote, storyFile } from './config.js';
import { copyDb, readLoncaView, storiesById } from './db.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust, trustFolder } from './forget.js';
import type { Operator } from './mcp.js';
import { claudeProfile, loncaPath, which, withRealpaths } from './paths.js';
import { installShim } from './install.js';
import { loncaManager } from './preflight.js';
import { freePort, freePortRange, orchestratorDirFor, type StopReport } from './proc.js';
import { leftOpen, movedIn, seeStop, type StopSeen } from './stop.js';
import { answerAtCard, type Answered } from './window.js';
import { apiErrorsOf, attemptProjectDirs, copyProjectDirs, transcriptCost, usageOfDir, type ProjectMatch } from './transcripts.js';
import { nothingChanged, storyIn } from './work.js';

/** Statuses in which a task is in progress: a stage agent or a lead works on it (queued and waiting ones are not). */
const IN_PROGRESS = new Set(['active', 'consulting']);

/** One task of the batch as Lonca holds it. */
type Unit = {
  t: BatchTaskInput;
  key: string;
  settled: boolean;
  settledMs: number | null;
  claim: Claim | null;
  claimedDone: boolean;
  question?: string;
  error?: string;
  questionKind?: string | null;
  personOnly?: boolean;
  infra?: string;
  /** The stop it is in; kept once it is settled on one. */
  stopSeen: StopSeen | null;
  /** How long Mihenk waited on this task's cards. */
  heldMs: number;
  lastView: TaskView | null;
  stages: { at: number; stage: string | null; status: string | null; round: number | null }[];
  replies: AttemptReply[];
  replyLog: Record<string, unknown>[];
  replyStop?: string;
  /** When the world merged its pull request (epoch ms). */
  mergedAt?: number;
  /** The stop the person could not end (its key, stop.ts): it holds. */
  leftAt?: string;
};

/**
 * Lonca on a merge batch (docs/merge-batch.md): ONE app, ONE throwaway
 * profile, one workspace that holds the one clone, one local story per task,
 * and every hand_off issued back to back once the app is up (its start is
 * Lonca's time, as in a single attempt). From then on Mihenk only follows: Lonca's own load control and defaults decide how many tasks run at
 * once (the config writes no concurrency). A task settles when its pull
 * request is merged, ends on a question past the reply rule, or stops; a
 * question on one task never stops the others.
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
    // N issues of ONE repository: one entry in the config, every story handed off to it
    const { fixture } = input.tasks[0]!;
    const template = mergeConfigTemplate(input.name, fixture, input.models);
    const repoDir = path.resolve(input.tasks[0]!.repoDir);
    const worktrees = path.join(path.dirname(repoDir), 'worktrees', path.basename(repoDir));
    const taken = new Set<number>();
    // one port is the runner's (the same for every arm); a pool is found here, since only Lonca runs an app per task
    const ports = batchPorts(fixture);
    const port = fixture.run ? (ports > 1 ? await freePortRange(ports, taken) : (input.tasks[0]!.port ?? (await freePortRange(1, taken)))) : 0;
    if (port) for (let p = port; p < port + ports; p++) taken.add(p);
    const units: Unit[] = input.tasks.map((t, i) => ({
      t,
      key: `${LOCAL_PREFIX}-${i + 1}`,
      settled: false,
      settledMs: null,
      claim: null,
      claimedDone: false,
      stopSeen: null,
      heldMs: 0,
      lastView: null,
      stages: [],
      replies: [],
      replyLog: [],
    }));
    const allRoots = withRealpaths([path.resolve(input.batchDir), path.resolve(input.root), repoDir, worktrees, ...units.map((u) => path.resolve(u.t.attemptDir)), orchestratorDir]);
    const pinned = input.models.default.model;
    const details: Record<string, unknown> = {
      leads,
      autonomy: leads ? 'autopilot' : 'assistant',
      claudeProfile: profile.dedicated ? 'dedicated' : 'own',
      pinnedNonStageModel: pinned,
      // the config leaves `concurrency` out: Lonca's own default decides what runs at once
      concurrency: { written: null, ...LONCA_BATCH_CONCURRENCY },
      tasks: Object.fromEntries(units.map((u) => [u.t.issue.key, { story: u.key, repoId: template.repoId }])),
      usageSource: 'transcripts: one repository for every task, so every run is the batch\'s',
      merge: { repository: template.repoId, settle: 'a task settles when its pull request is merged, or on a stop past the reply rule' },
    };
    const followLog = async (kind: string, data: unknown) => {
      await appendFile(L.followLog, `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`).catch(() => undefined);
    };

    // 1. The profile: the config with the repository, one story per task, the world's gh.
    for (const d of [L.config, path.join(L.config, 'state'), L.bin, L.zdot, L.e2eTmp, L.inspect, ...units.map((u) => path.join(L.issues, 'local', u.key))]) await mkdir(d, { recursive: true });
    const configText = instantiate(template, { issuesRoot: L.issues, repoPath: repoDir, portStart: port });
    await writeFile(path.join(L.config, 'config.yaml'), configText);
    await writeFile(path.join(L.inspect, 'config.frozen.yaml'), template.text);
    details.config = { hash: template.hash, install: template.install, frozen: 'transcripts/lonca/config.frozen.yaml' };
    await writeFile(path.join(L.config, 'state.json'), JSON.stringify(settingsFile(leads, LONCA_BATCH_CONCURRENCY.loadControl)));
    await writeFile(path.join(L.config, 'state', 'config-agent.json'), JSON.stringify({ v: 1, configuredFor: versions.lonca }));
    for (const u of units) await writeFile(path.join(L.issues, 'local', u.key, `${u.key}.md`), storyFile(u.t.issue, { key: u.key, e2e: !!fixture.browser }));
    // every call reaches the world's state, wherever it is made
    await writeWorldGh(L.bin, world);
    // every story at once: one pull request is never two stories' (world.ts, assignPrs)
    const prsOf = async (u: Unit) => (await world.prs(units.map(matchOf))).get(u.t.issue.key) ?? [];
    const mergedPr = async (u: Unit) => (await prsOf(u)).find((p) => p.state === 'MERGED') ?? null;
    // Lonca's setup install becomes the fixture's install as Mihenk runs it for every arm (docs/fairness.md, "Install")
    const manager = loncaManager(repoDir);
    const realManager = manager ? which(manager, loncaPath(null)) : null;
    if (manager && realManager) {
      const shim = installShim({ manager, real: realManager, fixture, worktrees: [worktrees] });
      await writeFile(path.join(L.bin, manager), shim.script);
      await chmod(path.join(L.bin, manager), 0o755);
      details.install = { manager, commands: shim.commands, env: Object.keys(shim.env).sort() };
    }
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
    let endedBy: BatchEnd = 'settled';
    let budgetCapped: string | null = null;
    let failure: string | null = null;
    let unreadable = 0;
    let unreadableSince = 0;
    let pid: number | null = null;
    const parallelism: { at: number; running: number }[] = [];
    const acts: PersonAct[] = [];
    let op: Operator | null = null;
    let renderer: Awaited<ReturnType<LoncaHarness['connectRenderer']>> | null = null;
    const appBinary = await this.single.appBinary();
    const cardStop = new AbortController();
    const cardSignal = AbortSignal.any([input.signal, cardStop.signal]);
    const person = await this.single.cardPerson(fixture, { hidden: [input.batchDir, input.root, repoDir, ...units.flatMap((u) => [u.t.attemptDir, u.t.remoteDir])], signal: cardSignal, ...(input.isolation ? { isolation: input.isolation } : {}) });
    // One person answers one card at a time, and Mihenk goes on following the others meanwhile.
    type Answering = { u: Unit; stop: StopSeen; over: { r: Answered; at: number } | null; writing: Promise<void> };
    let answering: Answering | null = null;
    /** What came of the card the person had in hand, once it has come. */
    const takeAnswer = () => {
      if (!answering?.over) return;
      const { u, stop, over: { r, at } } = answering;
      answering = null;
      u.replyLog.push(r.log);
      if (r.replied) {
        acts.push({ kind: 'answer', at });
        // merged while they wrote: it waited no longer than that, and the wait is taken out of its time all the same
        const held = Math.max(0, Math.min(at, u.mergedAt ?? at) - stop.since);
        u.heldMs += held;
        if (u.settledMs !== null) u.settledMs -= held;
      }
      if (r.replied || r.moved) {
        if (!u.settled) u.stopSeen = null;
        return;
      }
      u.replyStop = r.why;
      u.leftAt = stop.key;
      if (r.personOnly) u.personOnly = true;
    };
    const since = () => Date.now() - started;
    const settle = (u: Unit, how: Partial<Unit>) => {
      const now = Date.now();
      // the wait that made a card final was Mihenk's, and this one task's: the others went on
      if (u.stopSeen?.card) u.heldMs += now - u.stopSeen.since;
      Object.assign(u, { settled: true, settledMs: now - started - u.heldMs, ...how });
    };

    try {
      details.trusted = await trustFolder(profile.claudeJson, repoDir);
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

      // 2. Every hand_off back to back; then Mihenk only follows.
      const first = await op.call('wait_for_events', { timeoutSeconds: 0 });
      let cursor = (first.data as { next?: string } | null)?.next;
      await followLog('workspaces', (await op.call('list_workspaces')).data);
      const handedAt = Date.now();
      details.launchMs = handedAt - started;
      // Lonca takes ten writes a minute from a connected assistant: a larger batch waits
      // out the window inside the hand-over, on Lonca's time.
      const writeWaits = { count: 0, ms: 0 };
      // one go, however many calls: the issues in it are the ones Lonca took
      const given: string[] = [];
      acts.push({ kind: 'handover', at: handedAt, issues: given });
      for (const u of units) {
        const handed = await writeCall(op, 'hand_off', { issueKey: u.key, queryLabel: QUERY_LABEL, source: 'local', repoId: template.repoId }, writeWaits, this.opts.writeLimitWaitMs, input.signal);
        await followLog('hand_off', { task: u.t.issue.key, ...handed });
        if (handed.isError) throw new LoncaHarnessError(`hand_off of ${u.t.issue.key} (${u.key}) refused: ${handed.text.slice(0, 1000)}`);
        handedOff++;
        given.push(u.t.issue.key);
      }
      details.handOffMs = Date.now() - handedAt;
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
        takeAnswer();
        let unreadableNow = false;
        for (const u of open) {
          // a task is done when the world merged its pull request, whatever Lonca has seen of it yet
          const merged = await mergedPr(u);
          if (merged) {
            u.stopSeen = null;
            const when = Date.parse(merged.mergedAt ?? '');
            settle(u, { claim: 'done', claimedDone: true, ...(when ? { mergedAt: when } : {}) });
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
          // an open pull request is not delivery: a stop in watch goes through the same reply rule as a stop anywhere else
          const verdict = await heldOverNothing(verdictOf(view, { openPrIsDone: false }), () => nothingChanged(repoDir, u.t.baseSha, u.key));
          if (verdict.kind === 'done') {
            u.stopSeen = null;
            settle(u, { claim: 'done', claimedDone: true });
            continue;
          }
          if (verdict.kind !== 'stopped') {
            u.stopSeen = null;
            continue;
          }
          // its card is in the person's hands: no stop is final before what they answered is known
          if (answering?.u === u) continue;
          // The leads may still take the stop up; only a stop that holds is final.
          u.stopSeen = seeStop(u.stopSeen, view, verdict, movedIn(fresh, u.key));
          if (Date.now() - u.stopSeen.since < settleMs) continue;
          if (verdict.claim === 'asked' && u.t.replies) {
            if (person) {
              if (u.leftAt !== u.stopSeen.key) {
                if (answering) continue;
                const issue = { ...u.t.issue, markdown: u.t.issue.markdown.replace(WORLD_SENTENCE, '').trim() };
                const a: Answering = { u, stop: u.stopSeen, over: null, writing: Promise.resolve() };
                a.writing = answerAtCard({ window: renderer, person, signal: cardSignal, followLog }, { story: u.key, issue, replies: u.replies, question: verdict.question ?? '', questionKind: verdict.questionKind })
                  .catch((e: Error): Answered => ({ replied: false, why: `Mihenk could not put the question to the person: ${e.message}`, log: { question: verdict.question ?? '', answered: false, why: e.message } }))
                  .then((r) => void (a.over = { r, at: Date.now() }));
                answering = a;
                continue;
              }
            } else {
              const r = await replyOnCard(op, u.key, u.t.replies, u.replies, verdict.question ?? '', verdict.questionKind, followLog);
              u.replyLog.push(r.log);
              if (r.replied) {
                const now = Date.now();
                acts.push({ kind: 'answer', at: now });
                u.heldMs += now - u.stopSeen.since;
                u.stopSeen = null;
                continue;
              }
              u.replyStop = r.why;
              // a question Lonca keeps for the person settles this task only: the others go on
              if (r.personOnly) u.personOnly = true;
            }
          }
          settle(u, { claim: verdict.claim, questionKind: verdict.questionKind, ...(verdict.question ? { question: verdict.question } : {}), ...(verdict.error ? { error: verdict.error } : {}) });
          if (verdict.harnessIfGhGap) {
            const gaps = await ghGaps(world.stateDir);
            const named = gapsNamedBy(gaps, [verdict.question, verdict.error, view.question?.text].filter((x): x is string => !!x).join('\n'));
            if (named.length) u.infra = `Lonca stopped (${verdict.questionKind}) on a call Mihenk's stand-in gh had no fake for: ${named.slice(0, 3).join('; ')}`;
          }
        }
        // in progress: a stage agent or a lead at work on the task; what Lonca chose to run at once, kept in the record
        const running = units.filter((u) => !u.settled && u.lastView?.status && IN_PROGRESS.has(u.lastView.status)).length;
        if (!parallelism.length || parallelism[parallelism.length - 1]!.running !== running) parallelism.push({ at: since(), running });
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
      } else {
        // the preflight passed: an app that would not launch, connect, make its client or take every issue is Lonca's failure, as in a single attempt
        endedBy = 'error';
        failure = `before every hand-off was made, Lonca failed: ${err.message.split('\n')[0]}`;
        details.failureBeforeHandOff = err.stack ?? err.message;
      }
    } finally {
      // the end came while they wrote: an answer not given by now is given to nobody
      cardStop.abort();
      await (answering as Answering | null)?.writing;
      takeAnswer();
      for (const u of units) acts.push(...leftOpen(u.stopSeen));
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
    const left = (await person?.finish(path.join(path.resolve(input.batchDir), 'transcripts', CARD_TRANSCRIPTS))) ?? [];
    if (left.length) details.personProblems = left;

    // 3. After the app stopped: what Lonca kept, each task's branch and transcripts, the profile cleaned.
    const keep = async (from: string, to: string) => {
      if (exists(from)) await cp(from, path.join(L.inspect, to), { recursive: true }).catch(() => undefined);
    };
    await keep(path.join(L.config, 'config.yaml'), 'config.yaml');
    await keep(path.join(L.config, 'state.json'), 'state.json');
    await keep(path.join(L.config, 'logs'), 'logs');
    // the world is kept by the runner, with the record
    await keep(path.join(L.root, 'app.out'), 'app.out');
    await keep(path.join(L.root, 'app.err'), 'app.err');
    await keep(path.join(L.issues, 'local'), 'story');
    let stories = new Map<string, string>();
    try {
      const copy = await copyDb(L.db, path.join(L.inspect, 'lonca.db'));
      if (copy) {
        stories = await storiesById(copy);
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
      // the clone and its worktrees are every task's: only a run in the task's own folder is one task's
      const { matched } = await attemptProjectDirs(projectsDir, withRealpaths([path.resolve(u.t.attemptDir)]));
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
    // which calls could have served a task: its own sessions' and its lead's, and the workspace lead's, who takes up any
    const calls = await Promise.all(all.matched.map(async (m) => ({ serves: servedBy(m, stories), made: await modelCallsIn([m.dir]) })));
    const providerOf = (u: Unit) =>
      endedByProvider(
        calls
          // a session nobody can place may have served the task: an answer it got counts, a failure of its is not known to be this task's
          .flatMap(({ serves, made }) => (serves === u.key || serves === 'any' ? made : serves === null ? made.filter((c) => !c.failed) : []))
          .sort((a, b) => a.at - b.at),
        u.stopSeen?.first,
      );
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
    await writeScanManifest(path.join(path.resolve(input.batchDir), 'transcripts'), { own, harness: HARNESS_FILES }).catch(() => undefined);

    if (harness) {
      if (!(harness instanceof LoncaHarnessError)) harness = new LoncaHarnessError(harness.message);
      await writeFile(path.join(L.inspect, 'harness-error.txt'), `${harness.stack ?? harness.message}\n`).catch(() => undefined);
      (harness as LoncaHarnessError).details = details;
      if (person?.asked) (harness as LoncaHarnessError).person = person.report();
      throw harness;
    }
    if (endedBy === 'settled' && units.some((u) => !u.settled)) endedBy = 'tool-stopped';
    if (budgetCapped) details.budgetCap = budgetCapped;

    const tasks: Record<string, BatchTaskResult> = {};
    for (const u of units) {
      // the task's branch is its pull request's head, on the world's remote
      const branch = deliveredPr(await prsOf(u))?.head ?? null;
      const pt = perTask.get(u.t.issue.key)!;
      await writeScanManifest(path.join(path.resolve(u.t.attemptDir), 'transcripts'), { own, harness: [] }).catch(() => undefined);
      const td: Record<string, unknown> = {
        story: u.key,
        repoId: template.repoId,
        stages: u.stages,
        lastView: u.lastView,
        replies: u.replies.length,
        ...(u.replyLog.length ? { replyLog: u.replyLog } : {}),
        ...(u.replyStop ? { replyStop: u.replyStop } : {}),
        ...(u.questionKind !== undefined ? { questionKind: u.questionKind } : {}),
        ...(u.heldMs ? { heldMs: u.heldMs } : {}),
        transcripts: { folders: pt.matched.map((m) => m.name) },
        cacheCreate1h: pt.oneHour,
        mayAsk: true,
        port: port || null,
      };
      const base = {
        branch,
        where: 'remote' as const,
        usage: pt.usage,
        turns: pt.turns,
        toolVersion,
        details: td,
        replies: u.replies,
        settledMs: u.settledMs,
        heldMs: u.heldMs,
        ...(u.personOnly ? { personOnly: true } : {}),
        ...(u.infra ? { infra: u.infra } : {}),
        prMatch: prMatchOf(u),
      };
      const provider = u.claim === 'done' || endedBy === 'interrupted' || (await mergedPr(u)) ? null : providerOf(u);
      if (provider) {
        td.stoppedAs = { claim: u.claim, ...(u.error ? { error: u.error } : {}), ...(u.question ? { question: u.question } : {}) };
        tasks[u.t.issue.key] = { ...base, claim: 'provider-error', claimedDone: false, error: `Lonca's last model call before the task stopped failed at the provider: ${provider}` };
        continue;
      }
      if (u.settled && u.claim) {
        tasks[u.t.issue.key] = { ...base, claim: u.claim, claimedDone: u.claimedDone, ...(u.question ? { question: u.question } : {}), ...(u.error ? { error: u.error } : {}) };
        continue;
      }
      // not settled when the batch ended
      if (endedBy === 'time-budget' || endedBy === 'money-cap') {
        td.endedBy = endedBy;
        td.claimBasis = `the batch's ${endedBy === 'time-budget' ? 'time budget' : 'money cap'} ended it: what is committed is graded`;
        tasks[u.t.issue.key] = branch ? { ...base, claim: 'done', claimedDone: false } : { ...base, claim: endedBy === 'time-budget' ? 'timeout' : 'gave-up', claimedDone: false, error: `the batch's budget ended with nothing committed for ${u.t.issue.key}` };
      } else if (endedBy === 'interrupted') {
        tasks[u.t.issue.key] = { ...base, claim: 'error', error: 'aborted', claimedDone: false };
      } else {
        tasks[u.t.issue.key] = { ...base, claim: 'gave-up', claimedDone: false, error: failure ?? 'Lonca stopped before the task settled' };
      }
    }
    return {
      tasks,
      sharedUsage: su.usage,
      endedBy,
      endedMs,
      t0: started,
      toolVersion,
      acts,
      ...(person?.asked ? { person: person.report() } : {}),
      details,
    };
  }
}

/**
 * Whom a session served, by the folder it ran in: a story (its worktree, its
 * story folder, or its task lead's `leads/lead-<task id>`), `any` for the
 * workspace lead's (`leads/ws-<workspace id>`), who takes up every task's
 * questions, and null for a session nobody can place. The two names are
 * Lonca's `targetKey` (its src/main/orchestrator/lead/machine/rules.ts).
 */
export function servedBy(m: Pick<ProjectMatch, 'cwds'>, stories: ReadonlyMap<string, string>): string | null {
  for (const cwd of m.cwds) {
    const lead = /\/lonca-orchestrator-[^/]+\/leads\/(?:(ws)-|lead-)([^/]+)(?:\/|$)/.exec(cwd);
    if (lead) return lead[1] ? 'any' : (stories.get(lead[2]!) ?? null);
    const story = storyIn(cwd);
    if (story) return story;
  }
  return null;
}

/** How a task's pull requests are known: Lonca names its branch and title with the story's key. */
function prMatchOf(u: Unit): PrMatch {
  return { key: u.key, title: u.t.issue.title };
}

/** A story's pull requests are known by its key leading Lonca's branch (`feature/MH-1-<slug>`) or its title (`MH-1: <title>`), else by its title. */
function matchOf(u: Unit): TaskMatch {
  return { task: u.t.issue.key, ...prMatchOf(u) };
}
