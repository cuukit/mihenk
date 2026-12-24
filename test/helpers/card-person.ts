import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type CardCall = { args: string[]; prompt: string; cwd: string; room: string[]; systemPrompt: string; env: Record<string, string> };

/** What the fake `claude` that plays the person at a card does in each call: writes this (after a while), fails, or says it was given a tool. The last one repeats. */
export type CardStep = string | { says: string; afterMs: number } | { fails: string } | { tools: string[] };

const SCRIPT = `#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
const steps = JSON.parse(process.env.FAKE_CARD_SCRIPT);
const log = process.env.FAKE_CARD_LOG;
const n = existsSync(log) ? readFileSync(log, 'utf8').split('\\n').filter(Boolean).length : 0;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ args, prompt: readFileSync(0, 'utf8'), cwd: process.cwd(), room: readdirSync('.'), systemPrompt: readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8'), env: process.env }) + '\\n');
const step = steps[Math.min(n, steps.length - 1)];
const say = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
say({ type: 'system', subtype: 'init', tools: step.tools ?? [], mcp_servers: [] });
if (step.tools) await new Promise((r) => setTimeout(r, 5000));
if (step.afterMs) await new Promise((r) => setTimeout(r, step.afterMs));
if (step.fails) { process.stderr.write(step.fails); process.exit(1); }
say({ type: 'result', subtype: 'success', is_error: false, result: step.says ?? step, num_turns: 1, modelUsage: { 'claude-sonnet-5-5': { inputTokens: 1000, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
`;

export async function fakeCardPerson(dir: string, steps: CardStep[]): Promise<{ bin: string; env: Record<string, string>; calls(): Promise<CardCall[]> }> {
  const id = Math.random().toString(16).slice(2);
  const bin = path.join(dir, `card-person-${id}.mjs`);
  const log = path.join(dir, `card-person-${id}.jsonl`);
  await writeFile(bin, SCRIPT);
  await chmod(bin, 0o755);
  return {
    bin,
    env: { FAKE_CARD_SCRIPT: JSON.stringify(steps), FAKE_CARD_LOG: log },
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as CardCall),
  };
}

export type StandingQuestion = {
  kind: string; text: string; summary?: string; evidence?: string | null; choices?: { id: string; label: string; recommended?: boolean }[];
  offerWaiveE2e?: string[]; offerSkip?: string[]; offerDrop?: string[]; offersAnswered?: { id: string; action: string }[]; risks?: unknown[]; doneWork?: boolean;
};

/**
 * Lonca's window with one task on an open question: what it was asked to do.
 * Like Lonca it takes an answer only to the question that stands (`now`, which
 * a test may change under it), and none while the task is paused.
 */
export function fakeWindow(story: string, question: StandingQuestion | null, o: { refuses?: (op: string) => boolean; view?: Record<string, unknown>; answered?: () => void } = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const now: { status: string; questionId: string | null; question: StandingQuestion | null; gone?: boolean } & Record<string, unknown> = { status: 'awaiting', questionId: 'q-1', question, setsAsideE2e: true, skipsCriteria: false, ...(o.view ?? {}) };
  return {
    calls,
    now,
    writes: () => calls.filter((c) => !['task.list', 'pipeline.status'].includes(c.op)),
    async invoke<T>(op: string, input: unknown = {}): Promise<T> {
      const i = input as { questionId?: string; question?: { kind: string; text: string } };
      if (now.gone) throw new Error("Lonca's window went away: its DevTools socket closed");
      calls.push({ op, input: input as Record<string, unknown> });
      if (op === 'task.list') return [{ task: { id: 'other', issueKey: null } }, { task: { id: 'id-1', issueKey: story } }] as T;
      if (op === 'pipeline.status') return { taskId: 'id-1', ...now } as T;
      const stale = (i.questionId !== undefined && i.questionId !== now.questionId) || (i.question !== undefined && (i.question.text !== now.question?.text || i.question.kind !== now.question?.kind));
      if (stale || !now.question || now.status !== 'awaiting' || o.refuses?.(op)) throw new Error(`Lonca refused ${op}: no`);
      o.answered?.();
      return { ok: true } as T;
    },
  };
}
