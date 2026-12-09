import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { costOf, addUsage, type PriceTable } from '../../models/prices.js';
import { packageDir } from '../../models/settings.js';
import { exec, type ExecResult } from '../../util/exec.js';
import { exists, isDir } from '../../util/fs.js';
import { gitTry } from '../../util/git.js';
import { toolEnv } from '../env.js';
import type { Adapter, AttemptInput, AttemptResult, Claim, ModelUsage } from '../types.js';
import { endsWithQuestion, StreamParser, type StreamSummary } from './stream.js';

export type ClaudeCodeOptions = {
  variant: 'naive' | 'strong';
  /** Self-review rounds after the first call (strong only). */
  reviewRounds?: number;
  bin?: string;
  promptsDir?: string;
  prices?: PriceTable;
};

const CLEAN = /REVIEW:\s*CLEAN\s*$/;

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
}

/** Copy a session's transcript (and its subagents' folder) from Claude Code's store. */
async function copySessionTranscripts(sessionId: string, dest: string): Promise<string[]> {
  const projects = path.join(claudeConfigDir(), 'projects');
  const copied: string[] = [];
  if (!(await isDir(projects))) return copied;
  for (const p of await readdir(projects)) {
    const file = path.join(projects, p, `${sessionId}.jsonl`);
    if (exists(file)) {
      await cp(file, path.join(dest, `session-${sessionId}.jsonl`));
      copied.push(file);
      const sub = path.join(projects, p, sessionId);
      if (await isDir(sub)) await cp(sub, path.join(dest, `session-${sessionId}`), { recursive: true });
    }
  }
  return copied;
}

type CallOutcome = { exec: ExecResult; summary: StreamSummary };

/**
 * Claude Code, headless. `naive` is one call with the issue alone. `strong` is
 * the fair baseline: the prompt names the fixture's test and gate commands and
 * asks for a branch and a commit, then the same session is resumed to review
 * its own diff against the criteria, up to `reviewRounds` times or the budget.
 */
export class ClaudeCodeAdapter implements Adapter {
  readonly id = 'claude-code';
  readonly arm: string;
  private version: Promise<string> | null = null;

  constructor(private readonly opts: ClaudeCodeOptions) {
    this.arm = `claude-code/${opts.variant}`;
  }

  private bin(): string {
    return this.opts.bin ?? 'claude';
  }

  async versions(): Promise<Record<string, string>> {
    this.version ??= exec([this.bin(), '--version'], { cwd: os.tmpdir(), env: toolEnv(os.tmpdir()), timeoutMs: 30_000 }).then((r) =>
      r.code === 0 ? r.stdout.trim() : `unknown (${r.spawnError ?? r.stderr.trim()})`,
    );
    return { claude: await this.version };
  }

  private async prompt(name: string): Promise<string> {
    const dir = this.opts.promptsDir ?? path.join(packageDir(), 'prompts', 'claude-code');
    return readFile(path.join(dir, `${name}.md`), 'utf8');
  }

  async run(input: AttemptInput): Promise<AttemptResult> {
    const toolVersion = (await this.versions()).claude!;
    const started = Date.now();
    const deadline = started + input.budget.minutes * 60_000;
    const sessionId = randomUUID();
    const transcripts = path.join(input.attemptDir, 'transcripts');
    await mkdir(transcripts, { recursive: true });
    const branch = `mihenk/${input.issue.key}`;
    const { model, effort } = input.models.default;
    const vars = {
      title: input.issue.title,
      issue: input.issue.markdown.trim(),
      key: input.issue.key,
      branch,
      test: input.fixture.test.join(' '),
      gate: input.fixture.gate.map((g) => `   ${g.join(' ')}`).join('\n'),
    };

    let usage: ModelUsage[] = [];
    const cacheCreate1h: Record<string, number> = {};
    let turns = 0;
    let rounds = 0;
    let reportedCost = 0;
    const spent = () => (this.opts.prices ? costOf(usage, this.opts.prices, cacheCreate1h) : null);

    const call = async (text: string, stage: string): Promise<CallOutcome> => {
      rounds++;
      const parser = new StreamParser();
      const out = createWriteStream(path.join(transcripts, `round-${rounds}.stream.jsonl`));
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--model', model,
        '--effort', effort,
        '--permission-mode', 'bypassPermissions',
        '--strict-mcp-config',
        ...(rounds === 1 ? ['--session-id', sessionId] : ['--resume', sessionId]),
      ];
      const used = spent();
      if (input.budget.usd !== undefined) {
        args.push('--max-budget-usd', String(Math.max(0.01, input.budget.usd - (used ?? 0)).toFixed(2)));
      }
      input.onProgress({ stage, round: rounds });
      let toolsSeen = 0;
      const r = await exec([this.bin(), ...args], {
        cwd: input.repoDir,
        env: toolEnv(input.repoDir),
        input: text,
        signal: input.signal,
        timeoutMs: Math.max(1_000, deadline - Date.now()),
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
      usage = addUsage(usage, summary.usage);
      for (const [m, v] of Object.entries(summary.cacheCreate1h)) cacheCreate1h[m] = (cacheCreate1h[m] ?? 0) + v;
      turns += summary.turns ?? 0;
      reportedCost += summary.result?.reportedCostUsd ?? 0;
      return { exec: r, summary };
    };

    const failure = (c: CallOutcome): { claim: Claim; error?: string } | null => {
      const { exec: r, summary: s } = c;
      if (r.timedOut) return { claim: 'timeout' };
      if (r.aborted) return { claim: 'error', error: 'aborted' };
      if (r.spawnError) return { claim: 'error', error: `could not start claude: ${r.spawnError}` };
      const sub = s.result?.subtype ?? '';
      if (/budget/i.test(sub)) return { claim: 'timeout', error: sub };
      if (/max_turns/i.test(sub)) return { claim: 'gave-up', error: sub };
      if (r.code !== 0 || !s.result || s.result.isError) {
        const msg = [s.result?.text, r.stderr.trim().split('\n').slice(-5).join('\n')].filter(Boolean).join('\n');
        return { claim: 'error', error: msg || `claude exited ${r.code ?? r.signal}` };
      }
      return null;
    };

    const first = await call(fill(await this.prompt(this.opts.variant), vars), 'implement');
    let last = first;
    let fail = failure(first);
    let reviewClean: boolean | null = null;

    if (!fail && this.opts.variant === 'strong') {
      const reviewText = fill(await this.prompt('strong-review'), vars);
      const max = this.opts.reviewRounds ?? 2;
      for (let i = 0; i < max; i++) {
        if (!(await this.hasWork(input))) break;
        if (Date.now() > deadline - 30_000) break;
        const used = spent();
        if (input.budget.usd !== undefined && used !== null && used >= input.budget.usd) break;
        last = await call(reviewText, 'review');
        fail = failure(last);
        if (fail) break;
        reviewClean = CLEAN.test((last.summary.result?.text ?? '').trim());
        if (reviewClean) break;
      }
    }

    const copied = await copySessionTranscripts(sessionId, transcripts);
    const finalText = last.summary.result?.text || last.summary.lastAssistantText;
    const details: Record<string, unknown> = {
      sessionId,
      rounds,
      cacheCreate1h,
      reviewClean,
      reportedCostUsd: reportedCost,
      sessionTranscripts: copied.length,
      wallMs: Date.now() - started,
    };

    // A question with nothing committed is a stop to ask.
    const committed = await this.committedBranch(input, branch);
    if (!fail && !committed && endsWithQuestion(finalText)) {
      return { claim: 'asked', branch: null, where: 'clone', usage, turns, question: finalText.trim(), toolVersion, details };
    }
    // Work left in the work tree is committed for the tool and marked, so the
    // grade reflects what it wrote rather than whether it remembered to commit.
    const auto = await this.commitLeftovers(input);
    details.autoCommitted = auto;
    const found = auto ?? committed ?? (await this.committedBranch(input, branch));
    if (fail) return { claim: fail.claim, branch: found, where: 'clone', usage, turns, toolVersion, details, ...(fail.error ? { error: fail.error } : {}) };
    return { claim: 'done', branch: found, where: 'clone', usage, turns, toolVersion, details };
  }

  private async hasWork(input: AttemptInput): Promise<boolean> {
    const dirty = (await gitTry(input.repoDir, ['status', '--porcelain'])).stdout.trim() !== '';
    return dirty || (await this.committedBranch(input, null)) !== null;
  }

  /** The branch that differs from the base: the expected one, else HEAD's, else any. */
  private async committedBranch(input: AttemptInput, expected: string | null): Promise<string | null> {
    const refs = (await gitTry(input.repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter(Boolean);
    const head = (await gitTry(input.repoDir, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
    const order = [...new Set([expected, head, ...refs].filter((b): b is string => !!b && refs.includes(b)))];
    for (const b of order) {
      const d = await gitTry(input.repoDir, ['diff', '--quiet', input.baseSha, b]);
      if (d.code === 1) return b;
    }
    return null;
  }

  private async commitLeftovers(input: AttemptInput): Promise<string | null> {
    const status = (await gitTry(input.repoDir, ['status', '--porcelain'])).stdout.trim();
    if (!status) return null;
    const head = (await gitTry(input.repoDir, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
    let target = head;
    if (!head || head === 'main') {
      target = 'mihenk/uncommitted';
      const sw = await gitTry(input.repoDir, ['switch', '-c', target]);
      if (sw.code !== 0) return null;
    }
    await gitTry(input.repoDir, ['add', '-A']);
    const c = await gitTry(input.repoDir, ['commit', '-q', '--no-verify', '-m', 'Work left uncommitted by the tool (committed by Mihenk)']);
    return c.code === 0 ? target : null;
  }
}
