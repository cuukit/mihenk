import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeScanManifest } from '../../grader/canary.js';
import { addUsage, costOf, oneHourOf } from '../../models/prices.js';
import { packageDir } from '../../models/settings.js';
import { exec, type ExecResult } from '../../util/exec.js';
import { toolStarted } from '../../util/private.js';
import { batchBranch } from '../batch-branches.js';
import { cleanEnv } from '../env.js';
import { binFingerprint, GH_STUB_LOG, installGhStub } from '../gh-stub.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust } from '../lonca/forget.js';
import { claudeProfile, withRealpaths } from '../lonca/paths.js';
import { freePort } from '../lonca/proc.js';
import { attemptProjectDirs, transcriptCost, usageOfDir } from '../lonca/transcripts.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromInit } from '../profile.js';
import { renderRepoFacts, repoFacts } from '../repo-facts.js';
import { sandboxed, type SandboxReport } from '../sandbox.js';
import type { AttemptReply, BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, Claim, ModelUsage } from '../types.js';
import { ClaudeCodeAdapter, commitLeftoversIn, committedBranchIn, copySessionTranscripts, hasWorkIn, MEMORY_FILE, memoryFileProblem, writeMemoryFile, type ClaudeCodeOptions } from './adapter.js';
import { ASK_RULE, asksQuestion, callUsage, providerFailure, StreamParser, stoppedForPerson, type StreamSummary } from './stream.js';

/** The prompt of a one-session batch: prompts/claude-code/batch.md, whose `{{tasks}}` this fills. */
export const BATCH_PROMPT = 'batch';

/**
 * One task's part of the batch prompt: its folder, its branch, then the
 * issue exactly as the per-task stock arm gets it (`# title` and the text).
 * Nothing else: no order, no process, no word about working in parallel.
 */
export function batchTaskBlock(folder: string, branch: string, title: string, issue: string): string {
  return ['---', '', `Folder: \`${folder}\``, `Branch: \`${branch}\``, '', `# ${title}`, '', issue.trim()].join('\n');
}

export function batchPrompt(template: string, root: string, tasks: readonly Pick<BatchTaskInput, 'repoDir' | 'issue'>[]): string {
  const blocks = tasks.map((t) => batchTaskBlock(path.relative(root, t.repoDir), batchBranch(t.issue.key), t.issue.title, t.issue.markdown));
  return template.replace('{{tasks}}', blocks.join('\n\n'));
}

/** The prompt of a merge batch: prompts/claude-code/merge-batch.md, whose `{{tasks}}` this fills. */
export const MERGE_BATCH_PROMPT = 'merge-batch';

/**
 * One issue of a merge batch: its branch, then the issue as every arm gets
 * it, the world's sentence at its top (docs/merge-batch.md). One repository,
 * so no folder; nothing about order, waiting, rebasing or merging.
 */
export function mergeTaskBlock(branch: string, title: string, issue: string): string {
  return ['---', '', `Branch: \`${branch}\``, '', `# ${title}`, '', issue.trim()].join('\n');
}

export function mergeBatchPrompt(template: string, tasks: readonly { branch: string; title: string; markdown: string }[]): string {
  return template.replace('{{tasks}}', tasks.map((t) => mergeTaskBlock(t.branch, t.title, t.markdown)).join('\n\n'));
}

/** The merge batch's template, as the one-session arm and the fanout reference read it. */
export async function readMergeBatchTemplate(promptsDir?: string): Promise<string> {
  return readFile(path.join(promptsDir ?? path.join(packageDir(), 'prompts', 'claude-code'), `${MERGE_BATCH_PROMPT}.md`), 'utf8');
}

type CallOutcome = { exec: ExecResult; summary: StreamSummary; costUsd: number | null };

/**
 * The headline baseline of a batch (docs/batch.md): ONE stock Claude Code
 * session, ONE `claude -p` call, in a folder that holds every clone of the
 * batch, given every issue at once. Each clone carries its repository facts
 * in its own CLAUDE.local.md, as for the per-task arm. Whatever parallelism
 * there is, stock Claude Code chose it. When the session stops with tasks
 * undelivered that is the result: it is resumed only for the standing reply,
 * when no clone has changed and the final message asks the person.
 */
/** One clone's repository facts, as the root memory file holds them. */
export type BatchFactsSection = { folder: string; facts: string };

/** The one line above the sections: what they are, and nothing about how to work. */
export const BATCH_FACTS_LEAD = 'The repository facts below are per folder: each section is the folder it is named after.';

/**
 * The batch workspace's memory file: each clone's facts, byte for byte what
 * its own file says, under a heading that is only the folder's name, in batch order.
 */
export function batchRootMemory(sections: readonly BatchFactsSection[]): string {
  return `${BATCH_FACTS_LEAD}\n\n${sections.map((s) => `## ${s.folder}\n\n${s.facts}`).join('\n')}`;
}

export class ClaudeCodeBatchAdapter implements BatchAdapter {
  readonly id = 'claude-code';
  readonly arm = 'claude-code';
  private readonly single: ClaudeCodeAdapter;

  constructor(private readonly opts: Omit<ClaudeCodeOptions, 'variant' | 'reviewRounds'> = {}) {
    this.single = new ClaudeCodeAdapter({ ...opts, variant: 'stock' });
  }

  private bin(): string {
    return this.opts.bin ?? 'claude';
  }

  private env(cwd: string, ghBin: string): NodeJS.ProcessEnv {
    const profile = claudeProfile();
    const env = cleanEnv(cwd, {
      claudeAuth: true,
      extra: { ...ISOLATION_ENV, ...(profile.configDir ? { CLAUDE_CONFIG_DIR: profile.configDir } : {}), ...(this.opts.env ?? {}) },
    });
    env.PATH = `${ghBin}:${env.PATH ?? ''}`;
    return env;
  }

  versions(): Promise<Record<string, string>> {
    return this.single.versions();
  }

  claudeProfileKind(): 'dedicated' | 'personal' {
    return this.single.claudeProfileKind();
  }

  async preflight(input: BatchInput): Promise<string | null> {
    const v = (await this.versions()).claude!;
    if (v.startsWith('unknown')) return `\`${this.bin()} --version\` does not run: ${v}`;
    for (const t of input.tasks) {
      const p = await memoryFileProblem(t.repoDir);
      if (p) return `${t.issue.key}: ${p}`;
      if (input.world) {
        // a merge batch's one session works in its one clone
        if (path.resolve(t.repoDir) !== path.resolve(input.tasks[0]!.repoDir)) return `${t.issue.key}: a merge batch's session has one clone for every issue`;
      } else if (path.dirname(path.resolve(t.repoDir)) !== path.resolve(input.root)) return `${t.issue.key}: the clone is not a folder of the batch workspace`;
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
    const toolVersion = (await this.versions()).claude!;
    const started = Date.now();
    const deadline = started + input.budget.minutes * 60_000;
    const sessionId = randomUUID();
    const transcripts = path.join(input.batchDir, 'transcripts');
    await mkdir(transcripts, { recursive: true });
    const world = input.world;
    // a merge batch's gh is the world's (docs/merge-batch.md); a batch's is the stub every Claude Code arm has
    const ghBin = world ? world.ghBin : await installGhStub(path.join(path.resolve(input.batchDir), 'claude-code', 'bin'), path.join(transcripts, GH_STUB_LOG));
    const ghPrint = await binFingerprint(ghBin);
    const { model, effort } = input.models.default;
    const profile = claudeProfile();
    const keys = input.tasks.map((t) => t.issue.key);
    const perTask: Record<string, Record<string, unknown>> = {};
    const ports = new Set<number>();
    const sections: BatchFactsSection[] = [];
    let rootMemory: string | null = null;
    let prompt: string;
    let cwd = input.root;
    if (world) {
      // one repository: its facts once, in the clone's own memory file, as the per-task arm has them; the session starts there
      const t = input.tasks[0]!;
      cwd = t.repoDir;
      const port = t.fixture.run ? (t.port ?? (await freePort(ports))) : null;
      const memory = renderRepoFacts(repoFacts(t.fixture, port));
      await writeMemoryFile(t.repoDir, memory);
      for (const x of input.tasks) perTask[x.issue.key] = { memoryFile: MEMORY_FILE, repoFacts: memory, port, branchAsked: world.branchOf(x.issue.key) };
      prompt = mergeBatchPrompt(await readMergeBatchTemplate(this.opts.promptsDir), input.tasks.map((x) => ({ branch: world.branchOf(x.issue.key), title: x.issue.title, markdown: x.issue.markdown })));
    } else {
      for (const t of input.tasks) {
        const port = t.fixture.run ? (t.port ?? (await freePort(ports))) : null;
        if (port !== null) ports.add(port);
        const memory = renderRepoFacts(repoFacts(t.fixture, port));
        await writeMemoryFile(t.repoDir, memory);
        perTask[t.issue.key] = { memoryFile: MEMORY_FILE, repoFacts: memory, port, branchAsked: batchBranch(t.issue.key) };
        sections.push({ folder: path.relative(input.root, t.repoDir), facts: memory });
      }
      // the session starts in the batch workspace, where Claude Code loads its memory file for certain;
      // a clone's own file below it may or may not be read, and Lonca has every repository's commands
      // in its config for certain (docs/batch.md "Equal facts"). The workspace is no repository, so
      // this file is in no task's branch or diff.
      rootMemory = batchRootMemory(sections);
      await writeFile(path.join(input.root, MEMORY_FILE), rootMemory);
      const template = await readFile(path.join(this.opts.promptsDir ?? path.join(packageDir(), 'prompts', 'claude-code'), `${BATCH_PROMPT}.md`), 'utf8');
      prompt = batchPrompt(template, input.root, input.tasks);
    }

    // every folder of the batch is the session's own: the workspace, each task's remote and adapter folder, the batch's own
    const own = [input.batchDir, input.root, ...input.tasks.flatMap((t) => [t.attemptDir, t.remoteDir])].map((p) => path.resolve(p));
    const ownRoots = withRealpaths(own);
    let usage: ModelUsage[] = [];
    let turns = 0;
    let rounds = 0;
    let firstInit: StreamSummary | null = null;
    let sessionSoFar: { usage: ModelUsage[]; costUsd: number | null } | null = null;
    let sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };
    const roundLog: { round: number; stage: string; costUsd: number | null; claim: Claim | 'ok' }[] = [];
    const spent = async (): Promise<number | null> => {
      if (!this.opts.prices) return null;
      const fromTranscripts = await transcriptCost(path.join(profile.dir, 'projects'), ownRoots, this.opts.prices).catch(() => null);
      return fromTranscripts ?? costOf(usage, this.opts.prices);
    };

    const call = async (text: string, stage: string): Promise<CallOutcome> => {
      rounds++;
      const before = await spent();
      const parser = new StreamParser();
      const out = createWriteStream(path.join(transcripts, `round-${rounds}.stream.jsonl`));
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-hook-events',
        '--model', model,
        '--effort', effort,
        '--permission-mode', 'bypassPermissions',
        ...ISOLATION_FLAGS,
        ...(rounds === 1 ? ['--session-id', sessionId] : ['--resume', sessionId]),
      ];
      if (input.budget.usd !== undefined) args.push('--max-budget-usd', String(Math.max(0.01, input.budget.usd - (before ?? 0)).toFixed(2)));
      input.onProgress(null, { stage, round: rounds });
      let toolsSeen = 0;
      const wrapped = await sandboxed([this.bin(), ...args], input.isolation, own);
      sandbox = wrapped.report;
      const r = await exec(wrapped.argv, {
        cwd,
        env: this.env(cwd, ghBin),
        input: text,
        signal: input.signal,
        timeoutMs: Math.max(1_000, deadline - Date.now()),
        track: true,
        onStdoutLine: (line) => {
          out.write(`${line}\n`);
          parser.push(line);
          if (parser.tools.length > toolsSeen) {
            toolsSeen = parser.tools.length;
            input.onProgress(null, { stage, round: rounds, note: parser.tools[toolsSeen - 1] });
          }
        },
      });
      await new Promise<void>((res) => out.end(res));
      const summary = parser.summary();
      if (rounds === 1) firstInit = summary;
      const own_ = callUsage(summary, sessionSoFar);
      if (summary.usageFrom === 'result') sessionSoFar = { usage: summary.usage, costUsd: summary.result?.reportedCostUsd ?? null };
      usage = addUsage(usage, own_.usage);
      turns += summary.turns ?? 0;
      const after = await spent();
      return { exec: r, summary, costUsd: after !== null && before !== null ? after - before : null };
    };

    const failure = (c: CallOutcome): { claim: Claim; error?: string; endedBy?: 'budget-cap' } | null => {
      const { exec: r, summary: s } = c;
      if (r.timedOut) return { claim: 'timeout' };
      if (r.aborted) return { claim: 'error', error: 'aborted' };
      if (r.spawnError) return { claim: 'error', error: `could not start claude: ${r.spawnError}` };
      const provider = providerFailure(s);
      if (provider) return { claim: 'provider-error', error: `Claude Code reported an API error: ${provider}` };
      const sub = s.result?.subtype ?? '';
      if (/budget/i.test(sub)) return { claim: 'done', error: sub, endedBy: 'budget-cap' };
      if (/max_turns/i.test(sub)) return { claim: 'gave-up', error: sub };
      if (r.code !== 0 || !s.result || s.result.isError) {
        const msg = [s.result?.text, r.stderr.trim().split('\n').slice(-5).join('\n')].filter(Boolean).join('\n');
        return { claim: 'error', error: msg || `claude exited ${r.code ?? r.signal}` };
      }
      return null;
    };
    const textOf = (c: CallOutcome) => (c.summary.result?.text || c.summary.lastAssistantText) ?? '';
    const anyWork = async () => {
      for (const t of input.tasks) if (await hasWorkIn(t.repoDir, t.baseSha)) return true;
      return false;
    };

    let last = await call(prompt, 'implement');
    let mainFail = failure(last);
    roundLog.push({ round: 1, stage: 'implement', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok' });

    // The standing reply, as for the per-task arm, only when no clone changed and the final message asks the person.
    // Traps never enter a batch, so every task has the same reply rule; the session is one, so is its count.
    const rule = input.tasks[0]?.replies ?? null;
    const replies: AttemptReply[] = [];
    let replyStop: string | null = rule ? null : 'no replies in this batch';
    while (!mainFail && rule) {
      const text = textOf(last);
      if ((await anyWork()) || !stoppedForPerson(text)) break;
      if (replies.length >= rule.limit) {
        replyStop = `the reply limit (${rule.limit}) was reached`;
        break;
      }
      if (deadline - Date.now() < 1_000) {
        replyStop = 'the time budget ran out before a reply';
        break;
      }
      if (input.budget.usd !== undefined) {
        const used = await spent();
        if (used !== null && used >= input.budget.usd) {
          replyStop = `the $${input.budget.usd} cap was reached before a reply`;
          break;
        }
      }
      replies.push({ question: text.trim(), answer: rule.text });
      last = await call(rule.text, 'reply');
      mainFail = failure(last);
      roundLog.push({ round: rounds, stage: 'reply', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok' });
    }
    const endMs = Date.now() - started;

    const copied = await copySessionTranscripts(profile.dir, sessionId, transcripts);
    const ghIntact = (await binFingerprint(ghBin)) === ghPrint;
    const forget = await this.forget(profile, own, sessionId);
    const fromTranscripts = copied.length ? await usageOfDir(path.join(transcripts, 'session')) : null;
    const counted = fromTranscripts && fromTranscripts.usage.length ? fromTranscripts.usage : usage;
    const finalText = textOf(last);
    await writeScanManifest(transcripts, { own, harness: [GH_STUB_LOG], ...(ghIntact && !world ? { ghStub: { log: GH_STUB_LOG } } : {}) });

    const endedBy: BatchEnd = mainFail?.claim === 'timeout'
      ? 'time-budget'
      : mainFail?.endedBy === 'budget-cap'
        ? 'money-cap'
        : mainFail?.error === 'aborted'
          ? 'interrupted'
          : mainFail
            ? 'error'
            : 'tool-stopped';
    const budgetEnd = endedBy === 'time-budget' || endedBy === 'money-cap';
    const tasks: Record<string, BatchTaskResult> = {};
    // "I made no changes" speaks for a task only when it is true of all of them; a question is put whatever else was done
    const untouched = !(await anyWork());
    for (const t of input.tasks) {
      const key = t.issue.key;
      const branchOf = world ? world.branchOf : batchBranch;
      const foreign = keys.filter((k) => k !== key).map(branchOf);
      // in a merge batch only a pull request delivers: what is left in the work tree is not committed for the tool
      const auto = world ? null : await commitLeftoversIn(t.repoDir);
      const found = (await committedBranchIn(t.repoDir, t.baseSha, branchOf(key), foreign)) ?? (auto && !foreign.includes(auto) ? auto : null);
      const details: Record<string, unknown> = { ...perTask[key], batchSession: sessionId, autoCommitted: auto, mayAsk: true, askRule: ASK_RULE, usageShared: 'one session for the whole batch: its usage is the batch\'s, not this task\'s' };
      const base = { branch: found, where: 'clone' as const, usage: [] as ModelUsage[], turns: null, toolVersion, details, replies: [] as AttemptReply[] };
      let r: BatchTaskResult;
      if (budgetEnd) {
        // the budget ended the session: what is committed is graded; the tool did not say it was done
        details.claimBasis = `the batch's ${endedBy === 'time-budget' ? 'time budget' : 'money cap'} ended the session: what is committed is graded`;
        r = found ? { ...base, claim: 'done', claimedDone: false, settledMs: null } : { ...base, claim: endedBy === 'time-budget' ? 'timeout' : 'gave-up', error: `the batch's budget ended the session with nothing committed in ${key}`, claimedDone: false, settledMs: null };
      } else if (mainFail) {
        details.claimBasis = `the session ended with ${mainFail.claim}`;
        r = { ...base, claim: mainFail.claim, ...(mainFail.error ? { error: mainFail.error } : {}), claimedDone: false, settledMs: endMs };
      } else if (found) {
        details.claimBasis = 'work on a branch in this repository: graded';
        r = { ...base, claim: 'done', claimedDone: true, settledMs: endMs };
      } else if (untouched ? stoppedForPerson(finalText) : asksQuestion(finalText)) {
        details.claimBasis = `nothing changed in this repository and the session's final message puts a question to the person${untouched ? ' or says the work was not begun' : ''}${replies.length ? ` after ${replies.length} standing repl${replies.length === 1 ? 'y' : 'ies'}` : ''}`;
        r = { ...base, claim: 'asked', question: finalText.trim(), claimedDone: false, settledMs: endMs };
      } else {
        details.claimBasis = 'the session stopped with nothing delivered in this repository';
        r = { ...base, claim: 'gave-up', error: 'the session stopped with nothing delivered in this repository', claimedDone: false, settledMs: endMs };
      }
      tasks[key] = r;
    }

    const evidence = profileFromInit((firstInit as StreamSummary | null)?.init ?? null, (firstInit as StreamSummary | null)?.hooksStarted ?? [], {
      kind: profile.dedicated ? 'dedicated' : 'personal',
      configDir: profile.dir,
      isolation: [...ISOLATION_FLAGS, ...Object.entries(ISOLATION_ENV).map(([k, v]) => `${k}=${v}`)],
    });
    return {
      tasks,
      sharedUsage: counted,
      peakParallelism: null,
      parallelismNote: 'not measurable: one session, whatever it ran at once inside itself',
      endedBy,
      endedMs: endMs,
      t0: started,
      toolVersion,
      sharedReplies: replies,
      details: {
        ...(rootMemory !== null ? { rootMemory: { file: MEMORY_FILE, text: rootMemory } } : {}),
        sessionId,
        rounds,
        roundLog,
        turns,
        replies: replies.length,
        ...(replyStop ? { replyStop } : {}),
        ...(mainFail ? { sessionEnd: { claim: mainFail.claim, ...(mainFail.error ? { error: mainFail.error } : {}) } } : {}),
        finalMessage: finalText.trim().slice(0, 4000),
        prompt: { file: `prompts/claude-code/${world ? MERGE_BATCH_PROMPT : BATCH_PROMPT}.md`, chars: prompt.length },
        budgetUsd: input.budget.usd ?? null,
        spentUsd: this.opts.prices ? costOf(counted, this.opts.prices) : null,
        cliUsage: usage,
        usageSource: fromTranscripts && fromTranscripts.usage.length ? "transcripts: the session's assistant messages, subagents included" : 'Claude Code modelUsage (no session transcript was found)',
        cacheCreate1h: oneHourOf(counted),
        sessionTranscripts: copied.length,
        forget,
        profile: evidence,
        sandbox,
        ...(world ? { gh: { bin: path.join(ghBin, 'gh'), world: true, intact: ghIntact } } : { ghStub: { bin: path.join(ghBin, 'gh'), log: `transcripts/${GH_STUB_LOG}`, intact: ghIntact } }),
        wallMs: Date.now() - started,
      },
    };
  }

  /** What the session left in the Claude profile, as the per-task arm forgets it: only what lies below the batch's folders or carries its session id. */
  private async forget(profile: ReturnType<typeof claudeProfile>, own: string[], sessionId: string) {
    const roots = withRealpaths(own);
    const projectsDir = path.join(profile.dir, 'projects');
    const out = { projectDirs: [] as string[], trustEntries: [] as string[], historyLines: 0, sessionFiles: [] as string[], refusedDirs: [] as string[], errors: [] as string[] };
    const step = async (name: string, f: () => Promise<void>) => {
      try {
        await f();
      } catch (e) {
        out.errors.push(`${name}: ${(e as Error).message}`);
      }
    };
    await step('projects', async () => {
      const { matched, refused } = await attemptProjectDirs(projectsDir, roots);
      out.refusedDirs = refused.map((r) => r.name);
      out.projectDirs = await forgetProjectDirs(projectsDir, matched);
    });
    await step('trust', async () => void (out.trustEntries = await forgetTrust(profile.claudeJson, roots)));
    await step('history', async () => void (out.historyLines = await forgetHistory(path.join(profile.dir, 'history.jsonl'), roots)));
    await step('sessions', async () => void (out.sessionFiles = await forgetSessions(profile.dir, [sessionId])));
    return out;
  }
}

