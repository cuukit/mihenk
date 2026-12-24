import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeScanManifest } from '../../grader/canary.js';
import { addUsage, costOf, oneHourOf } from '../../models/prices.js';
import { packageDir } from '../../models/settings.js';
import { deliveredPr, WORLD_SENTENCE } from '../../merge/world.js';
import { SimulatedPerson } from '../../person/person.js';
import { talk } from '../../person/talk.js';
import type { LookKind } from '../../person/rules.js';
import { exec, type ExecResult } from '../../util/exec.js';
import { copyReadable } from '../../util/fs.js';
import { gitTry } from '../../util/git.js';
import { toolStarted } from '../../util/private.js';
import { cleanEnv } from '../env.js';
import { binFingerprint } from '../gh-stub.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust } from '../lonca/forget.js';
import { claudeProfile, withRealpaths } from '../lonca/paths.js';
import { freePort } from '../lonca/proc.js';
import { attemptProjectDirs, transcriptCost, usageOfDir } from '../lonca/transcripts.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromInit } from '../profile.js';
import { sessionEndedByProvider } from '../provider.js';
import { renderRepoFacts, repoFacts } from '../repo-facts.js';
import { sandboxed, type SandboxReport } from '../sandbox.js';
import type { AttemptReply, BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, Claim, Fixture, ModelUsage, PersonAct } from '../types.js';
import { ClaudeCodeAdapter, committedBranchIn, copySessionTranscripts, hasWorkIn, MEMORY_FILE, memoryFileProblem, PERSON_TRANSCRIPTS, vibeRefusal, writeMemoryFile, type ClaudeCodeOptions } from './adapter.js';
import { ASK_RULE, asksQuestion, callUsage, providerFailure, StreamParser, stoppedForPerson, type StreamSummary } from './stream.js';

/** The prompt of a merge batch: prompts/claude-code/merge-batch.md, whose `{{tasks}}` this fills. */
export const MERGE_BATCH_PROMPT = 'merge-batch';

/**
 * One issue of a merge batch: its branch, then the issue as every arm gets
 * it, the world's sentence at its top (docs/merge-batch.md). Nothing about
 * order, waiting, rebasing or merging.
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
 * The headline baseline of a merge batch (docs/merge-batch.md): ONE stock
 * Claude Code session, ONE `claude -p` call, in one clone that carries the
 * repository facts in its CLAUDE.local.md as for the per-task arm, given every
 * issue at once. Whatever parallelism there is, stock Claude Code chose it.
 * When the session stops with tasks undelivered that is the result: it is
 * resumed only for the standing reply, when the clone has not changed and the
 * final message asks the person.
 *
 * `vibe` (docs/vibe-coding.md, "A batch"): the same one session in the same
 * one clone, with a person beside it. They give it the issues one at a time,
 * in the list's order, each with the words a per-task session gets it with,
 * look after each, and look once more at the app on the final `main`.
 */
export class ClaudeCodeBatchAdapter implements BatchAdapter {
  readonly id = 'claude-code';
  readonly arm: string;
  readonly refuses?: (fixture: Fixture) => string | null;
  private readonly single: ClaudeCodeAdapter;

  constructor(private readonly opts: Omit<ClaudeCodeOptions, 'variant' | 'reviewRounds'> & { vibe?: boolean } = {}) {
    this.single = new ClaudeCodeAdapter({ ...opts, variant: 'stock' });
    this.arm = opts.vibe ? 'claude-code/vibe' : 'claude-code';
    if (opts.vibe) this.refuses = vibeRefusal;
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
      const refused = this.refuses?.(t.fixture);
      if (refused) return refused;
      const p = await memoryFileProblem(t.repoDir);
      if (p) return `${t.issue.key}: ${p}`;
      if (path.resolve(t.repoDir) !== path.resolve(input.tasks[0]!.repoDir)) return `${t.issue.key}: a merge batch's session has one clone for every issue`;
    }
    return null;
  }

  async runBatch(input: BatchInput): Promise<BatchResult> {
    const release = toolStarted();
    const beside: { person?: SimulatedPerson } = {};
    try {
      return await this.runOnce(input, beside);
    } finally {
      await beside.person?.close();
      release();
    }
  }

  private async runOnce(input: BatchInput, beside: { person?: SimulatedPerson }): Promise<BatchResult> {
    const toolVersion = (await this.versions()).claude!;
    const started = Date.now();
    let deadline = started + input.budget.minutes * 60_000;
    // the time the person takes is not the tool's: every time this returns, and the budget, stand still meanwhile
    let heldMs = 0;
    const toolNow = () => Date.now() - started - heldMs;
    const pauseClock = () => {
      const at = Date.now();
      const resume = input.pauseClock?.();
      return () => {
        deadline += Date.now() - at;
        heldMs += Date.now() - at;
        resume?.();
      };
    };
    const sessionId = randomUUID();
    const transcripts = path.join(input.batchDir, 'transcripts');
    await mkdir(transcripts, { recursive: true });
    const world = input.world;
    const ghBin = world.ghBin;
    const ghPrint = await binFingerprint(ghBin);
    const { model, effort } = input.models.default;
    const profile = claudeProfile();
    const keys = input.tasks.map((t) => t.issue.key);
    // one repository: its facts once, in the clone's own memory file, as the per-task arm has them; the session starts there
    const first = input.tasks[0]!;
    const cwd = first.repoDir;
    const port = first.fixture.run ? (first.port ?? (await freePort(new Set()))) : null;
    const memory = renderRepoFacts(repoFacts(first.fixture, port));
    // every folder of the batch is the session's own: the workspace, each task's remote and adapter folder, the batch's own
    const own = [input.batchDir, input.root, ...input.tasks.flatMap((t) => [t.attemptDir, t.remoteDir])].map((p) => path.resolve(p));
    // before anything is written to the clone: the copy the person keeps is the app as it was
    if (this.opts.vibe) {
      beside.person = await SimulatedPerson.create({
        fixture: first.fixture,
        repoDir: cwd,
        ...(port !== null ? { port } : {}),
        ...(input.isolation ? { isolation: input.isolation } : {}),
        hidden: own,
        bin: this.opts.personBin ?? this.bin(),
        ...(this.opts.env ? { env: this.opts.env } : {}),
        signal: input.signal,
        pauseClock,
      });
    }
    const person = beside.person ?? null;
    await writeMemoryFile(cwd, memory);
    const template = await readMergeBatchTemplate(this.opts.promptsDir);
    const promptOf = (tasks: readonly BatchTaskInput[]) => mergeBatchPrompt(template, tasks.map((x) => ({ branch: world.branchOf(x.issue.key), title: x.issue.title, markdown: x.issue.markdown })));
    const prompt = promptOf(person ? [first] : input.tasks);
    const ownRoots = withRealpaths(own);
    let usage: ModelUsage[] = [];
    let turns = 0;
    let rounds = 0;
    let firstInit: StreamSummary | null = null;
    let sessionSoFar: { usage: ModelUsage[]; costUsd: number | null } | null = null;
    let sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };
    const roundLog: { round: number; stage: string; costUsd: number | null; claim: Claim | 'ok' }[] = [];
    const acts: PersonAct[] = [];
    let stoppedAt = 0;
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
      stoppedAt = Date.now();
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
    const anyWork = () => hasWorkIn(cwd, first.baseSha);

    const handOver = (tasks: readonly BatchTaskInput[]) => void acts.push({ kind: 'handover', at: Date.now(), issues: tasks.map((x) => x.issue.key) });
    handOver(person ? [first] : input.tasks);
    let last = await call(prompt, 'implement');
    let mainFail = failure(last) as ReturnType<typeof failure>;
    roundLog.push({ round: 1, stage: 'implement', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok' });

    // The standing reply, as for the per-task arm, only when the clone has not changed and the final message asks the person.
    // A merge batch holds no trap, so every task has the same reply rule; the session is one, so is its count.
    const rule = first.replies;
    const replies: AttemptReply[] = [];
    let replyStop: string | null = rule ? null : 'no replies in this batch';
    while (!person && !mainFail && rule) {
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
      acts.push({ kind: 'answer', at: Date.now() });
      last = await call(rule.text, 'reply');
      mainFail = failure(last);
      roundLog.push({ round: rounds, stage: 'reply', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok' });
    }

    // Vibe coding: each issue in its turn, a look after every stop, then the whole app on the final main (docs/vibe-coding.md, "A batch").
    type Fail = ReturnType<typeof failure>;
    const talks = new Map<string, { replies: AttemptReply[]; settledMs: number; lastText: string; fail: Fail }>();
    let personFailed = null as string | null;
    /** The budget that ended the batch between two turns, if one did. */
    let cut = null as Fail;
    if (person) {
      const overBudget = async (): Promise<Fail> => {
        if (deadline - Date.now() < 1_000) return { claim: 'timeout' };
        const used = input.budget.usd !== undefined ? await spent() : null;
        return used !== null && used >= input.budget.usd! ? { claim: 'done', endedBy: 'budget-cap', error: `the $${input.budget.usd} cap was reached` } : null;
      };
      // a turn that broke off is the end of its issue, not of the day: the person goes on to the next one, unless nothing can go on
      const goesOn = (f: Fail) => !!f && (f.claim === 'error' || f.claim === 'gave-up') && !input.signal.aborted;
      const discuss = async (kind: LookKind, about: string, tasks: readonly BatchTaskInput[], into: AttemptReply[]): Promise<Fail> => {
        let fail = null as Fail;
        const t = await talk(person, {
          kind,
          about,
          // their request is the issue they wrote; the sentence on how pull requests are merged is the world's
          issues: tasks.map((x) => ({ title: x.issue.title, markdown: x.issue.markdown.replace(WORLD_SENTENCE, '').trim() })),
          now: (dest) => this.appToLookAt(input, person, kind === 'main' ? null : tasks[0]!, dest),
          reply: () => textOf(last),
          halt: async () => {
            input.onProgress(kind === 'main' ? null : about, { stage: 'person looks', round: rounds });
            cut = await overBudget();
            return cut ? (cut.error ?? 'the time budget ran out') : null;
          },
          send: async (message, question) => {
            into.push({ question, answer: message });
            last = await call(message, 'message');
            fail = failure(last);
            roundLog.push({ round: rounds, stage: 'message', costUsd: last.costUsd, claim: fail?.claim ?? 'ok' });
            return fail ? `the turn after message ${into.length} ended with ${fail.endedBy ?? fail.claim}` : null;
          },
        });
        personFailed = t.failed ?? null;
        return fail;
      };
      for (const [i, t] of input.tasks.entries()) {
        const key = t.issue.key;
        if (i > 0) {
          cut ??= await overBudget();
          if (cut || personFailed || (mainFail && !goesOn(mainFail))) break;
          handOver([t]);
          last = await call(promptOf([t]), 'implement');
          mainFail = failure(last);
          roundLog.push({ round: rounds, stage: 'implement', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok' });
        }
        const said: AttemptReply[] = [];
        if (mainFail) person.end(key, `the first turn on it ended with ${mainFail.endedBy ?? mainFail.claim}`);
        else mainFail = await discuss('issue', key, [t], said);
        talks.set(key, { replies: said, settledMs: toolNow(), lastText: textOf(last), fail: mainFail });
      }
      if (!cut && !personFailed && (!mainFail || goesOn(mainFail))) {
        mainFail = await discuss('main', 'main', input.tasks, replies);
        // what they wrote about the whole app may be about any issue: none was settled before it
        if (replies.length) for (const t of talks.values()) t.settledMs = toolNow();
      }
      if (goesOn(mainFail)) mainFail = null;
      mainFail ??= cut;
    }
    const endMs = toolNow();

    const copied = await copySessionTranscripts(profile.dir, sessionId, transcripts);
    mainFail = (await sessionEndedByProvider(mainFail, path.join(transcripts, 'session'))) ?? mainFail;
    const ghIntact = (await binFingerprint(ghBin)) === ghPrint;
    const forget = await this.forget(profile, own, sessionId);
    const fromTranscripts = copied.length ? await usageOfDir(path.join(transcripts, 'session')) : null;
    const counted = fromTranscripts && fromTranscripts.usage.length ? fromTranscripts.usage : usage;
    const finalText = textOf(last);
    // the agent runs no more: what the person was told and saw may lie beside its own transcripts now
    await person?.keepTranscripts(path.join(transcripts, PERSON_TRANSCRIPTS));
    await writeScanManifest(transcripts, { own, harness: person ? [PERSON_TRANSCRIPTS] : [] });

    const endedBy: BatchEnd = personFailed ? 'error' : mainFail?.claim === 'timeout'
      ? 'time-budget'
      : mainFail?.endedBy === 'budget-cap'
        ? 'money-cap'
        : mainFail?.error === 'aborted'
          ? 'interrupted'
          : mainFail
            ? 'error'
            : 'tool-stopped';
    const tasks: Record<string, BatchTaskResult> = {};
    // "I made no changes" speaks for a task only when it is true of all of them; a question is put whatever else was done
    const untouched = !(await anyWork());
    for (const t of input.tasks) {
      const key = t.issue.key;
      const foreign = keys.filter((k) => k !== key).map(world.branchOf);
      // only a pull request delivers: what is left in the work tree is not committed for the tool
      const found = await committedBranchIn(t.repoDir, t.baseSha, world.branchOf(key), foreign);
      const details: Record<string, unknown> = { memoryFile: MEMORY_FILE, repoFacts: memory, port, branchAsked: world.branchOf(key), batchSession: sessionId, mayAsk: true, askRule: ASK_RULE, usageShared: 'one session for the whole batch: its usage is the batch\'s, not this task\'s' };
      const talked = talks.get(key);
      const base = { branch: found, where: 'clone' as const, usage: [] as ModelUsage[], turns: null, toolVersion, details, replies: talked?.replies ?? ([] as AttemptReply[]) };
      const lastWords = talked?.lastText ?? finalText;
      const settled = talked?.settledMs ?? endMs;
      // an issue whose talk was over before the session broke off stands as it was left; a provider failure is the whole batch's
      const fail = talked && mainFail?.claim !== 'provider-error' ? talked.fail : mainFail;
      const budgetEnd = fail?.claim === 'timeout' ? 'time budget' : fail?.endedBy === 'budget-cap' ? 'money cap' : null;
      let r: BatchTaskResult;
      if (personFailed) {
        details.claimBasis = "the simulated person's own call failed: Mihenk's failure, not the tool's";
        r = { ...base, claim: 'error', error: personFailed, infra: personFailed, claimedDone: false, settledMs: null };
      } else if (budgetEnd) {
        // the budget ended the session: what is committed is graded; the tool did not say it was done
        details.claimBasis = `the batch's ${budgetEnd} ended the session: what is committed is graded`;
        r = found ? { ...base, claim: 'done', claimedDone: false, settledMs: null } : { ...base, claim: fail!.claim === 'timeout' ? 'timeout' : 'gave-up', error: `the batch's budget ended the session with nothing committed in ${key}`, claimedDone: false, settledMs: null };
      } else if (fail) {
        details.claimBasis = `the session ended with ${fail.claim}`;
        r = { ...base, claim: fail.claim, ...(fail.error ? { error: fail.error } : {}), claimedDone: false, settledMs: settled };
      } else if (found) {
        details.claimBasis = 'work on a branch in this repository: graded';
        r = { ...base, claim: 'done', claimedDone: true, settledMs: settled };
      } else if (untouched ? stoppedForPerson(lastWords) : asksQuestion(lastWords)) {
        details.claimBasis = `nothing changed in this repository and the session's final message puts a question to the person${untouched ? ' or says the work was not begun' : ''}${person ? ` after ${base.replies.length} message${base.replies.length === 1 ? '' : 's'} from the person` : replies.length ? ` after ${replies.length} standing repl${replies.length === 1 ? 'y' : 'ies'}` : ''}`;
        r = { ...base, claim: 'asked', question: lastWords.trim(), claimedDone: false, settledMs: settled };
        acts.push({ kind: 'question', at: stoppedAt });
      } else {
        details.claimBasis = 'the session stopped with nothing delivered in this repository';
        r = { ...base, claim: 'gave-up', error: 'the session stopped with nothing delivered in this repository', claimedDone: false, settledMs: settled };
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
      endedBy,
      endedMs: endMs,
      t0: started,
      toolVersion,
      sharedReplies: replies,
      ...(person ? { person: person.report() } : {}),
      acts: [...acts, ...(person?.acts ?? [])],
      details: {
        sessionId,
        rounds,
        roundLog,
        turns,
        replies: replies.length,
        ...(replyStop && !person ? { replyStop } : {}),
        ...(mainFail ? { sessionEnd: { claim: mainFail.claim, ...(mainFail.error ? { error: mainFail.error } : {}) } } : {}),
        finalMessage: finalText.trim().slice(0, 4000),
        prompt: { file: `prompts/claude-code/${MERGE_BATCH_PROMPT}.md`, chars: prompt.length, ...(person ? { issuesAtATime: 1 } : {}) },
        budgetUsd: input.budget.usd ?? null,
        spentUsd: this.opts.prices ? costOf(counted, this.opts.prices) : null,
        cliUsage: usage,
        usageSource: fromTranscripts && fromTranscripts.usage.length ? "transcripts: the session's assistant messages, subagents included" : 'Claude Code modelUsage (no session transcript was found)',
        cacheCreate1h: oneHourOf(counted),
        sessionTranscripts: copied.length,
        forget,
        profile: evidence,
        sandbox,
        gh: { bin: path.join(ghBin, 'gh'), world: true, intact: ghIntact },
        wallMs: toolNow(),
      },
    };
  }

  /**
   * The app the person looks at: what was delivered, not which branch the
   * session happens to have checked out. For an issue its pull request (on
   * `main` once merged, else its branch), or the session's work tree where it
   * opened none, or left one open and deleted its branch; for the whole app
   * (`task` null) `main`.
   */
  private async appToLookAt(input: BatchInput, person: SimulatedPerson, task: BatchTaskInput | null, dest: string): Promise<void> {
    let ref = 'main';
    if (task) {
      const matches = input.tasks.map((t) => ({ task: t.issue.key, heads: [input.world.branchOf(t.issue.key)], title: t.issue.title }));
      const pr = deliveredPr((await input.world.prs(matches)).get(task.issue.key) ?? []);
      const there = async (branch: string) => (await gitTry(input.world.remoteDir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`])).code === 0;
      if (!pr || pr.state === 'CLOSED' || (pr.state === 'OPEN' && !(await there(pr.head)))) return void (await copyReadable(task.repoDir, dest));
      if (pr.state === 'OPEN') ref = pr.head;
    }
    // over an untouched copy: what was delivered, with nothing the session left lying in its own clone
    await person.copyBase(dest);
    for (const s of [['fetch', '-q', input.world.remoteDir, `+refs/heads/${ref}`], ['checkout', '-q', '-f', '--detach', 'FETCH_HEAD']]) {
      const r = await gitTry(dest, s);
      if (r.code !== 0) throw new Error(`the app at ${ref} could not be put together for the person (git ${s[0]}): ${r.stderr.trim()}`);
    }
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

