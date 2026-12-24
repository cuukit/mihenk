import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Adapter, AttemptInput, AttemptReply, AttemptResult, Claim, ModelUsage, PersonAct } from '../../src/adapters/types.js';
import type { PersonReport } from '../../src/person/person.js';
import { git, gitTry } from '../../src/util/git.js';

/** What the fake tool does on one attempt. */
export type FakeScript = {
  claim: Claim;
  /** A patch applied to the clone and committed on `branch`. */
  patch?: string;
  branch?: string;
  where?: 'remote' | 'clone';
  error?: string;
  question?: string;
  /** The standing replies the tool says it was given. */
  replies?: AttemptReply[];
  /** Written to transcripts/session.jsonl. */
  transcript?: string;
  /** Throw instead of returning. */
  throws?: string;
  /** Wait for the abort signal before returning. */
  hang?: boolean;
  /** Work this long before returning; `during` runs meanwhile, every 50 ms. */
  delayMs?: number;
  during?: () => void;
  usage?: ModelUsage[];
  /** The simulated person's report, as the vibe coding arm gives one; `looksMs`: they hold the tool up this long, its clock stopped. */
  person?: PersonReport;
  looksMs?: number;
  /** What a person had to do and when, as an arm writes it down. */
  acts?: PersonAct[];
  /** Mihenk's own failure, as an arm reports it. */
  infra?: string;
  details?: Record<string, unknown>;
};

/**
 * A test-only adapter: applies a given patch and claims what it is told to,
 * so every outcome can be reached end to end without a model.
 */
export class FakeAdapter implements Adapter {
  readonly id = 'fake';
  calls: AttemptInput[] = [];
  /** Set by a test that wants this arm capped by `--match-budget`. */
  budgetMatching?: { unmatched: string };
  /** Set by a test that wants the harness's self-check to fail: the message it gives. */
  preflightFails?: string;
  preflights = 0;
  constructor(
    readonly arm: string,
    private readonly script: (input: AttemptInput, call: number) => FakeScript,
  ) {}

  async versions(): Promise<Record<string, string>> {
    return { fake: '1.0.0' };
  }

  async preflight(_input: AttemptInput): Promise<string | null> {
    this.preflights++;
    return this.preflightFails ?? null;
  }

  async run(input: AttemptInput): Promise<AttemptResult> {
    this.calls.push(input);
    const s = this.script(input, this.calls.length);
    input.onProgress({ stage: 'implement', round: 1 });
    await mkdir(path.join(input.attemptDir, 'transcripts'), { recursive: true });
    await writeFile(path.join(input.attemptDir, 'transcripts', 'session.jsonl'), s.transcript ?? `{"type":"fake","task":"${input.issue.key}"}\n`);
    if (s.hang) {
      await new Promise<void>((res) => input.signal.addEventListener('abort', () => res(), { once: true }));
    }
    if (s.delayMs) {
      const until = Date.now() + s.delayMs;
      while (Date.now() < until) {
        s.during?.();
        await new Promise((res) => setTimeout(res, 50));
      }
    }
    if (s.looksMs) {
      const go = input.pauseClock?.();
      await new Promise((res) => setTimeout(res, s.looksMs));
      go?.();
    }
    // an adapter's error may carry what it recorded (LoncaHarnessError.details)
    if (s.throws) throw Object.assign(new Error(s.throws), s.details ? { details: s.details } : {});
    let branch: string | null = null;
    if (s.patch) {
      branch = s.branch ?? `fake/${input.issue.key}`;
      await git(input.repoDir, ['switch', '-q', '-c', branch]);
      const r = await gitTry(input.repoDir, ['apply', s.patch]);
      if (r.code !== 0) throw new Error(`fake: patch does not apply: ${r.stderr}`);
      await git(input.repoDir, ['add', '-A']);
      await git(input.repoDir, ['commit', '-q', '-m', 'fake work']);
      if (s.where === 'remote') await git(input.repoDir, ['push', '-q', 'origin', branch]);
    }
    return {
      claim: s.claim,
      branch,
      where: s.where ?? 'clone',
      usage: s.usage ?? [{ model: 'claude-haiku-5-5', input: 1000, output: 200, cacheCreate: 0, cacheRead: 0 }],
      turns: 3,
      toolVersion: 'fake 1.0.0',
      details: s.details ?? { rounds: 1 },
      ...(s.error ? { error: s.error } : {}),
      ...(s.question ? { question: s.question } : {}),
      ...(s.replies ? { replies: s.replies } : {}),
      ...(s.person ? { person: s.person } : {}),
      ...(s.acts ? { acts: s.acts } : {}),
      ...(s.infra ? { infra: s.infra } : {}),
    };
  }
}
