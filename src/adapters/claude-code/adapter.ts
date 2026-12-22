import { BUILD_NOTE, GATE_RED_NOTE, renderRepoFacts, repoFacts, shellQuote } from '../repo-facts.js';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeScanManifest } from '../../grader/canary.js';
import { costOf, addUsage, oneHourOf, type PriceTable } from '../../models/prices.js';
import { packageDir } from '../../models/settings.js';
import { exec, type ExecResult } from '../../util/exec.js';
import { exists, isDir } from '../../util/fs.js';
import { gitTry } from '../../util/git.js';
import { toolStarted } from '../../util/private.js';
import { cleanEnv } from '../env.js';
import { binFingerprint, GH_STUB_LOG, installGhStub } from '../gh-stub.js';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust } from '../lonca/forget.js';
import { claudeProfile, withRealpaths, type ClaudeProfile } from '../lonca/paths.js';
import { freePort } from '../lonca/proc.js';
import { attemptProjectDirs, transcriptCost, usageOfDir } from '../lonca/transcripts.js';
import { ISOLATION_ENV, ISOLATION_FLAGS, profileFromInit, type ProfileEvidence } from '../profile.js';
import { sandboxed, type SandboxReport } from '../sandbox.js';
import type { Adapter, AttemptInput, AttemptReply, AttemptResult, Claim, ModelUsage } from '../types.js';
import { ASK_RULE, callUsage, endsWithQuestion, providerFailure, StreamParser, stoppedForPerson, type StreamSummary } from './stream.js';

export type ClaudeCodeOptions = {
  /** `stock`: the issue alone (the headline baseline); `prompted`: the reference arm's process prompt and review rounds. */
  variant: 'stock' | 'prompted';
  /** Self-review rounds after the first call (prompted, without a money cap). Default 2. */
  reviewRounds?: number;
  bin?: string;
  promptsDir?: string;
  prices?: PriceTable;
  /** Extra variables for the claude process (tests point a fake binary with them). */
  env?: Record<string, string>;
};

const CLEAN = /REVIEW:\s*CLEAN\s*$/;
/**
 * The memory file the repository's facts are written to: Claude Code loads it
 * under `--setting-sources project,local` (checked against Claude Code 2.1.333,
 * docs/protocol.md). It is listed in .git/info/exclude, so it never enters a
 * diff, the leftover commit or the grade.
 */
export const MEMORY_FILE = 'CLAUDE.local.md';
/** A review round starts only with at least this share of the time budget left. */
export const REVIEW_MIN_TIME_SHARE = 0.2;
/** With a money cap there is no fixed round count; this is the safety cap. */
export const REVIEW_SAFETY_CAP = 12;

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

/** Copy a session's transcript (and its subagents' folder) from Claude Code's store. */
export async function copySessionTranscripts(profileDir: string, sessionId: string, dest: string): Promise<string[]> {
  const projects = path.join(profileDir, 'projects');
  const copied: string[] = [];
  if (!(await isDir(projects))) return copied;
  for (const p of await readdir(projects)) {
    const file = path.join(projects, p, `${sessionId}.jsonl`);
    if (exists(file)) {
      await mkdir(path.join(dest, 'session'), { recursive: true });
      await cp(file, path.join(dest, 'session', `session-${sessionId}.jsonl`));
      copied.push(file);
      const sub = path.join(projects, p, sessionId);
      if (await isDir(sub)) await cp(sub, path.join(dest, 'session', `session-${sessionId}`), { recursive: true });
    }
  }
  return copied;
}

type CallOutcome = { exec: ExecResult; summary: StreamSummary; costUsd: number | null };

/**
 * Claude Code, headless. Both arms get the repository's facts in a memory file
 * (MEMORY_FILE) and the standing reply to a question on an ordinary task, by
 * resuming the same session (docs/protocol.md). `stock`, the headline
 * baseline, is one call with the issue alone. `prompted`, the reference, is a
 * hand-written process prompt that names the commands, a branch and a commit,
 * then the same session is resumed to review its own diff against the
 * criteria. Both run on the person's Claude login with their own setup kept
 * out (see adapters/profile.ts) and an allow-listed environment.
 * docs/fairness.md has the full comparison with Lonca's arm.
 */
export class ClaudeCodeAdapter implements Adapter {
  readonly id = 'claude-code';
  readonly arm: string;
  private version: Promise<string> | null = null;

  readonly budgetMatching?: { unmatched: string };

  constructor(private readonly opts: ClaudeCodeOptions) {
    this.arm = opts.variant === 'stock' ? 'claude-code' : `claude-code/${opts.variant}`;
    // the prompted arm's review loop runs up to a money cap when it has one (docs/fairness.md)
    if (opts.variant === 'prompted') {
      const n = opts.reviewRounds ?? 2;
      this.budgetMatching = { unmatched: `fixed ${n} review round${n === 1 ? '' : 's'}` };
    }
  }

  private bin(): string {
    return this.opts.bin ?? 'claude';
  }

  /** `ghBin`: the folder of the attempt's stand-in gh, put first on PATH (gh-stub.ts). */
  private env(cwd: string, ghBin?: string): NodeJS.ProcessEnv {
    const profile = claudeProfile();
    const env = cleanEnv(cwd, {
      claudeAuth: true,
      extra: { ...ISOLATION_ENV, ...(profile.configDir ? { CLAUDE_CONFIG_DIR: profile.configDir } : {}), ...(this.opts.env ?? {}) },
    });
    if (ghBin) env.PATH = `${ghBin}:${env.PATH ?? ''}`;
    return env;
  }

  async versions(): Promise<Record<string, string>> {
    this.version ??= exec([this.bin(), '--version'], { cwd: os.tmpdir(), env: this.env(os.tmpdir()), timeoutMs: 30_000 }).then((r) =>
      r.code === 0 ? r.stdout.trim() : `unknown (${r.spawnError ?? r.stderr.trim()})`,
    );
    return { claude: await this.version };
  }

  private async prompt(name: string): Promise<string> {
    const dir = this.opts.promptsDir ?? path.join(packageDir(), 'prompts', 'claude-code');
    return readFile(path.join(dir, `${name}.md`), 'utf8');
  }

  claudeProfileKind(): 'dedicated' | 'personal' {
    return claudeProfile().dedicated ? 'dedicated' : 'personal';
  }

  async preflight(input: AttemptInput): Promise<string | null> {
    const v = (await this.versions()).claude!;
    if (v.startsWith('unknown')) return `\`${this.bin()} --version\` does not run: ${v}`;
    return memoryFileProblem(input.repoDir);
  }

  /** The repository's facts as the memory file, kept out of git's view of the work. */
  private async writeMemory(input: AttemptInput, text: string): Promise<void> {
    await writeMemoryFile(input.repoDir, text);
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
    const toolVersion = (await this.versions()).claude!;
    const started = Date.now();
    const budgetMs = input.budget.minutes * 60_000;
    const deadline = started + budgetMs;
    const sessionId = randomUUID();
    const transcripts = path.join(input.attemptDir, 'transcripts');
    await mkdir(transcripts, { recursive: true });
    // the person's own gh never runs: the same stand-in place Lonca's arm has (docs/isolation.md)
    // a merge batch's gh is its world's (docs/merge-batch.md)
    const ghBin = input.world ? input.world.ghBin : await installGhStub(path.join(path.resolve(input.attemptDir), 'claude-code', 'bin'), path.join(transcripts, GH_STUB_LOG));
    const ghPrint = await binFingerprint(ghBin);
    const branch = `mihenk/${input.issue.key}`;
    const { model, effort } = input.models.default;
    const profile = claudeProfile();
    const port = input.fixture.run ? (input.port ?? (await freePort())) : null;
    const memory = renderRepoFacts(repoFacts(input.fixture, port));
    await this.writeMemory(input, memory);
    const run = input.fixture.run
      ? `Where a criterion is about what the app shows or answers, start it and check: \`PORT=${port} ${shellQuote(input.fixture.run.command)}\` (port ${port} is yours; stop the app when you are done).`
      : 'There is no app to start: the tests are the check.';
    const vars = {
      title: input.issue.title,
      issue: input.issue.markdown.trim(),
      key: input.issue.key,
      branch,
      // Shell lines the model can paste: a joined `sh -c "<line>"` would run only its first word.
      test: shellQuote(input.fixture.test),
      buildNote: input.fixture.build?.length ? `\n   ${BUILD_NOTE}\n\n   \`\`\`\n${input.fixture.build.map((b) => `   ${shellQuote(b)}`).join('\n')}\n   \`\`\`\n` : '',
      gate: input.fixture.gate.map((g) => `   ${shellQuote(g)}`).join('\n'),
      gateNote: input.fixture.gateRedAtBase ? `\n   ${GATE_RED_NOTE}\n` : '',
      run,
    };

    let usage: ModelUsage[] = [];
    let turns = 0;
    let rounds = 0;
    let reportedCost = 0;
    let firstInit: StreamSummary | null = null;
    // The session's figures as the last result reported them: a resumed call's result covers the whole session.
    let sessionSoFar: { usage: ModelUsage[]; costUsd: number | null } | null = null;
    let cumulativeResults = false;
    let sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };
    const roundLog: { round: number; stage: string; costUsd: number | null; claim: Claim | 'ok'; clean: boolean | null }[] = [];
    // the in-run figure follows the final cost's rules (the session's transcripts, the long-context rate); the CLI's figure stands in until a transcript exists
    const ownRoots = withRealpaths([input.attemptDir, input.repoDir, input.remoteDir]);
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
      if (input.budget.usd !== undefined) {
        args.push('--max-budget-usd', String(Math.max(0.01, input.budget.usd - (before ?? 0)).toFixed(2)));
      }
      input.onProgress({ stage, round: rounds });
      let toolsSeen = 0;
      const wrapped = await sandboxed([this.bin(), ...args], input.isolation, [input.attemptDir, input.repoDir, input.remoteDir]);
      sandbox = wrapped.report;
      const r = await exec(wrapped.argv, {
        cwd: input.repoDir,
        env: this.env(input.repoDir, ghBin),
        input: text,
        signal: input.signal,
        timeoutMs: Math.max(1_000, deadline - Date.now()),
        track: true,
        onStdoutLine: (line) => {
          out.write(`${line}\n`);
          parser.push(line);
          if (parser.tools.length > toolsSeen) {
            toolsSeen = parser.tools.length;
            input.onProgress({ stage, round: rounds, note: parser.tools[toolsSeen - 1] });
          }
        },
      });
      await new Promise<void>((res) => out.end(res));
      const summary = parser.summary();
      if (rounds === 1) firstInit = summary;
      const own = callUsage(summary, sessionSoFar);
      if (own.cumulative) cumulativeResults = true;
      if (summary.usageFrom === 'result') sessionSoFar = { usage: summary.usage, costUsd: summary.result?.reportedCostUsd ?? null };
      usage = addUsage(usage, own.usage);
      turns += summary.turns ?? 0;
      reportedCost += own.reportedCostUsd ?? 0;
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
      // the money cap ended the call: what is committed is graded (below), as for any arm the cap ends
      if (/budget/i.test(sub)) return { claim: 'done', error: sub, endedBy: 'budget-cap' };
      if (/max_turns/i.test(sub)) return { claim: 'gave-up', error: sub };
      if (r.code !== 0 || !s.result || s.result.isError) {
        const msg = [s.result?.text, r.stderr.trim().split('\n').slice(-5).join('\n')].filter(Boolean).join('\n');
        return { claim: 'error', error: msg || `claude exited ${r.code ?? r.signal}` };
      }
      return null;
    };

    const textOf = (c: CallOutcome) => (c.summary.result?.text || c.summary.lastAssistantText) ?? '';
    const first = await call(input.world ? input.world.prompt : fill(await this.prompt(this.opts.variant), vars), 'implement');
    let last = first;
    // the implement call and the calls that carry a standing reply: a failure of any of them is the attempt's claim
    let mainFail = failure(first);
    let mainFailRound = 1;
    roundLog.push({ round: 1, stage: 'implement', costUsd: first.costUsd, claim: mainFail?.claim ?? 'ok', clean: null });

    // A question on an ordinary task gets the standing reply in the same session, up to the limit (docs/protocol.md, rule 3).
    const replies: AttemptReply[] = [];
    let replyStop: string | null = input.replies ? null : 'no replies on this task (a trap: the first question ends the attempt)';
    while (!mainFail && input.replies) {
      const text = textOf(last);
      if ((await this.hasWork(input)) || !stoppedForPerson(text)) break;
      if (replies.length >= input.replies.limit) {
        replyStop = `the reply limit (${input.replies.limit}) was reached`;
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
      replies.push({ question: text.trim(), answer: input.replies.text });
      last = await call(input.replies.text, 'reply');
      mainFail = failure(last);
      if (mainFail) mainFailRound = rounds;
      roundLog.push({ round: rounds, stage: 'reply', costUsd: last.costUsd, claim: mainFail?.claim ?? 'ok', clean: null });
    }

    let reviewClean: boolean | null = null;
    let reviewInterrupted: { round: number; claim: Claim; error?: string } | null = null;
    let reviewStop = 'not the prompted arm';

    if (!mainFail && this.opts.variant === 'prompted') {
      const reviewText = fill(await this.prompt('prompted-review'), vars);
      const capped = input.budget.usd !== undefined;
      const max = capped ? REVIEW_SAFETY_CAP : (this.opts.reviewRounds ?? 2);
      reviewStop = `${max} review round${max === 1 ? '' : 's'} done`;
      for (let i = 0; i < max; i++) {
        if (!(await this.hasWork(input))) {
          reviewStop = 'no work to review';
          break;
        }
        if (deadline - Date.now() < budgetMs * REVIEW_MIN_TIME_SHARE) {
          reviewStop = `less than ${REVIEW_MIN_TIME_SHARE * 100}% of the time budget left`;
          break;
        }
        const used = await spent();
        if (capped && used !== null) {
          const reviews = roundLog.filter((x) => x.stage === 'review' && x.costUsd !== null).map((x) => x.costUsd!);
          // the next round is estimated by the dearest review so far, else half the first round
          const next = reviews.length ? Math.max(...reviews) : (first.costUsd ?? 0) / 2;
          if (used + next > input.budget.usd!) {
            reviewStop = `the next round (about $${next.toFixed(3)}) would pass the $${input.budget.usd} cap at $${used.toFixed(3)}`;
            break;
          }
        }
        last = await call(reviewText, 'review');
        const fail = failure(last);
        if (fail) {
          // The work was finished and committed before the review: a review that fails does not take it back.
          reviewInterrupted = { round: rounds, claim: fail.claim, ...(fail.error ? { error: fail.error } : {}) };
          roundLog.push({ round: rounds, stage: 'review', costUsd: last.costUsd, claim: fail.claim, clean: null });
          reviewStop = `review round ${rounds} ended with ${fail.claim}`;
          break;
        }
        reviewClean = CLEAN.test((last.summary.result?.text ?? '').trim());
        roundLog.push({ round: rounds, stage: 'review', costUsd: last.costUsd, claim: 'ok', clean: reviewClean });
        if (reviewClean) {
          reviewStop = 'REVIEW: CLEAN';
          break;
        }
      }
    }

    const copied = await copySessionTranscripts(profile.dir, sessionId, transcripts);
    // a stand-in the tool changed may not have been the gh it ran
    const ghIntact = (await binFingerprint(ghBin)) === ghPrint;
    const forget = await this.forget(input, profile, sessionId);
    // Usage counted the way Lonca's is, from the session's transcripts; the CLI's figure stays as a cross-check.
    const fromTranscripts = copied.length ? await usageOfDir(path.join(transcripts, 'session')) : null;
    const cliUsage = usage;
    const counted = fromTranscripts && fromTranscripts.usage.length ? fromTranscripts.usage : cliUsage;
    const finalText = textOf(last);
    const evidence: ProfileEvidence = profileFromInit((firstInit as StreamSummary | null)?.init ?? null, (firstInit as StreamSummary | null)?.hooksStarted ?? [], {
      kind: profile.dedicated ? 'dedicated' : 'personal',
      configDir: profile.dir,
      isolation: [...ISOLATION_FLAGS, ...Object.entries(ISOLATION_ENV).map(([k, v]) => `${k}=${v}`)],
    });
    const details: Record<string, unknown> = {
      conditions: {
        permissions: 'bypassPermissions', delivery: 'local changes including uncommitted work',
        providerErrors: 'structured signal', capEnforcement: 'CLI per call',
      },
      sessionId,
      rounds,
      roundLog,
      replies: replies.length,
      ...(replyStop ? { replyStop } : {}),
      memoryFile: MEMORY_FILE,
      repoFacts: memory,
      reviewClean,
      reviewStop,
      ...(reviewInterrupted ? { reviewInterrupted } : {}),
      budgetUsd: input.budget.usd ?? null,
      spentUsd: this.opts.prices ? costOf(counted, this.opts.prices) : null,
      reportedCostUsd: reportedCost,
      ...(cumulativeResults ? { cliUsageNote: "Claude Code reported the resumed calls' usage for the whole session; each call's own share was taken" } : {}),
      cliUsage,
      usageSource: fromTranscripts && fromTranscripts.usage.length
        ? "transcripts: the session's assistant messages, subagents included, counted as Lonca's are; background small-model calls not included (Claude Code's own modelUsage, which includes them, is details.cliUsage)"
        : "Claude Code modelUsage: all calls incl. background (no session transcript was found)",
      cacheCreate1h: oneHourOf(counted),
      sessionTranscripts: copied.length,
      forget,
      profile: evidence,
      // protocol 2: every arm runs under the same question rule, so its trap and false-stop figures are measured
      mayAsk: true,
      askRule: ASK_RULE,
      sandbox,
      ...(input.world ? { gh: { bin: path.join(ghBin, 'gh'), world: true, intact: ghIntact } } : { ghStub: { bin: path.join(ghBin, 'gh'), log: `transcripts/${GH_STUB_LOG}`, intact: ghIntact } }),
      port,
      wallMs: Date.now() - started,
    };

    // Work left in the work tree is committed for the tool first, so the claim
    // and the grade reflect what it wrote, not whether it remembered to commit.
    // in a merge batch only a pull request delivers: what is left in the work tree is not committed for the tool
    const auto = input.world ? null : await this.commitLeftovers(input);
    details.autoCommitted = auto;
    const found = (await this.committedBranch(input, branch)) ?? auto;
    await writeScanManifest(transcripts, { own: [input.attemptDir, input.repoDir, input.remoteDir], harness: [GH_STUB_LOG], ...(ghIntact && !input.world ? { ghStub: { log: GH_STUB_LOG } } : {}) });

    const answered = { replies };
    if (mainFail?.endedBy === 'budget-cap') {
      details.endedBy = 'budget-cap';
      details.claimBasis = `the budget cap ended round ${mainFailRound} (${mainFail.error}): what is committed is graded`;
      if (found) return { claim: 'done', branch: found, where: 'clone', usage: counted, turns, toolVersion, details, ...answered };
      return { claim: 'gave-up', branch: null, where: 'clone', usage: counted, turns, toolVersion, details, ...answered, error: `the budget cap ended the attempt before any work was committed (${mainFail.error})` };
    }
    if (reviewInterrupted?.claim === 'done') details.endedBy = 'budget-cap';
    if (mainFail) {
      details.claimBasis = `round ${mainFailRound} ended with ${mainFail.claim}`;
      return { claim: mainFail.claim, branch: found, where: 'clone', usage: counted, turns, toolVersion, details, ...answered, ...(mainFail.error ? { error: mainFail.error } : {}) };
    }
    // Nothing changed: a question anywhere in the final message is the stop (on an ordinary task, once the replies are used up). With a change, the work is graded.
    if (!found && stoppedForPerson(finalText)) {
      const after = replies.length ? ` after ${replies.length} standing repl${replies.length === 1 ? 'y' : 'ies'}${replyStop ? ` (${replyStop})` : ''}` : '';
      details.claimBasis = `the tree equals the base commit and the final message puts a question to the person or says the work was not begun${after}`;
      return { claim: 'asked', branch: null, where: 'clone', usage: counted, turns, question: finalText.trim(), toolVersion, details, ...answered };
    }
    if (found && endsWithQuestion(finalText)) details.finalQuestion = finalText.trim();
    details.claimBasis = found
      ? reviewInterrupted
        ? `work committed in round 1; review round ${reviewInterrupted.round} was interrupted (${reviewInterrupted.claim}) and does not change the claim`
        : 'work on a branch: graded'
      : 'no change from the base and no question';
    return { claim: 'done', branch: found, where: 'clone', usage: counted, turns, toolVersion, details, ...answered };
  }

  /**
   * What the session left in the Claude profile, removed once its transcripts
   * are copied: the transcript folders of the attempt's own folders, the
   * trust and project entries Claude Code added for them to .claude.json,
   * their prompt history lines, and the session's own files. Only what lies
   * below the attempt's folders or carries its session id goes, as for Lonca
   * (docs/adapters/lonca.md, "Outside the attempt folder").
   */
  private async forget(input: AttemptInput, profile: ClaudeProfile, sessionId: string) {
    const roots = withRealpaths([input.attemptDir, input.repoDir, input.remoteDir]);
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

  private async hasWork(input: AttemptInput): Promise<boolean> {
    return hasWorkIn(input.repoDir, input.baseSha);
  }

  private async committedBranch(input: AttemptInput, expected: string | null): Promise<string | null> {
    return committedBranchIn(input.repoDir, input.baseSha, expected);
  }

  private async commitLeftovers(input: AttemptInput): Promise<string | null> {
    return commitLeftoversIn(input.repoDir);
  }
}

/** The repository's facts as the memory file at a clone's root, kept out of git's view of the work. */
export async function writeMemoryFile(repoDir: string, text: string): Promise<void> {
  const problem = await memoryFileProblem(repoDir);
  if (problem) throw new Error(problem);
  const exclude = (await gitTry(repoDir, ['rev-parse', '--git-path', 'info/exclude'])).stdout.trim();
  if (!exclude) throw new Error('the clone has no .git/info/exclude path');
  const file = path.resolve(repoDir, exclude);
  await mkdir(path.dirname(file), { recursive: true });
  const had = await readFile(file, 'utf8').catch(() => '');
  if (!had.split('\n').includes(`/${MEMORY_FILE}`)) await appendFile(file, `${had && !had.endsWith('\n') ? '\n' : ''}/${MEMORY_FILE}\n`);
  await writeFile(path.join(repoDir, MEMORY_FILE), text);
}

/** Work in the clone: a change in the work tree, or a branch that differs from the base. */
export async function hasWorkIn(repoDir: string, baseSha: string): Promise<boolean> {
  const dirty = (await gitTry(repoDir, ['status', '--porcelain'])).stdout.trim() !== '';
  return dirty || (await committedBranchIn(repoDir, baseSha, null)) !== null;
}

/**
 * The branch that differs from the base: the expected one, else HEAD's, else
 * any. `exclude`: branches that are not this clone's work (in a batch, the
 * branch named for another task, docs/batch.md "Interference").
 */
export async function committedBranchIn(repoDir: string, baseSha: string, expected: string | null, exclude: readonly string[] = []): Promise<string | null> {
  const refs = (await gitTry(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter(Boolean);
  const head = (await gitTry(repoDir, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
  const order = [...new Set([expected, head, ...refs].filter((b): b is string => !!b && refs.includes(b) && !exclude.includes(b)))];
  for (const b of order) {
    const d = await gitTry(repoDir, ['diff', '--quiet', baseSha, b]);
    if (d.code === 1) return b;
  }
  return null;
}

/** Work left in the work tree, committed for the tool: on its branch, or on `mihenk/uncommitted` when it stayed on main. */
export async function commitLeftoversIn(repoDir: string): Promise<string | null> {
  const status = (await gitTry(repoDir, ['status', '--porcelain'])).stdout.trim();
  if (!status) return null;
  const head = (await gitTry(repoDir, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
  let target = head;
  if (!head || head === 'main') {
    target = 'mihenk/uncommitted';
    const sw = await gitTry(repoDir, ['switch', '-c', target]);
    if (sw.code !== 0) return null;
  }
  await gitTry(repoDir, ['add', '-A']);
  const c = await gitTry(repoDir, ['commit', '-q', '--no-verify', '-m', 'Work left uncommitted by the tool (committed by Mihenk)']);
  return c.code === 0 ? target : null;
}

/**
 * A repository that tracks its own memory file: Mihenk's facts would replace
 * the repository's, and the file would enter the diff. A setup error (`infra`).
 */
export async function memoryFileProblem(repoDir: string): Promise<string | null> {
  const tracked = await gitTry(repoDir, ['ls-files', '--error-unmatch', '--', MEMORY_FILE]);
  return tracked.code === 0 ? `the repository tracks its own ${MEMORY_FILE}, where Mihenk writes the repository facts for Claude Code` : null;
}
