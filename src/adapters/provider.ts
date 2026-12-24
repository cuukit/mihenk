import { readFile } from 'node:fs/promises';
import { walkJsonl } from './lonca/transcripts.js';

/*
 * A provider failure, by one rule for every arm (docs/infra-rule.md): a task
 * that delivered nothing, whose last model call before its stop failed at the
 * provider, and after which no call that could have served it succeeded. It is
 * read from the fields Claude Code itself writes into the transcripts of
 * every session an arm ran, never from words a model, a tool or a test wrote.
 */

/** API error kinds Claude Code reports that are the tool's or the model's own doing, not the provider's. */
export const NOT_PROVIDER = new Set(['invalid_request', 'max_output_tokens']);

/** One model call as a transcript holds it: when it ended, and the provider's failure it ended on, or null when the provider answered. */
export type ModelCall = { at: number; failed: string | null };

type Json = Record<string, unknown>;

/**
 * The call a transcript line tells of, or null. A call Claude Code was still
 * trying again (`system`/`api_error`) has not failed yet and is not one.
 */
export function modelCallOf(line: string): ModelCall | null {
  if (!line.includes('"assistant"')) return null;
  let ev: Json;
  try {
    ev = JSON.parse(line) as Json;
  } catch {
    // a torn line
    return null;
  }
  const at = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
  if (ev.type !== 'assistant' || !Number.isFinite(at)) return null;
  if (ev.isApiErrorMessage === true) {
    const kind = typeof ev.error === 'string' ? ev.error : 'unknown';
    return { at, failed: NOT_PROVIDER.has(kind) ? null : kind };
  }
  const model = (ev.message as Json | undefined)?.model;
  return typeof model === 'string' && model !== '<synthetic>' ? { at, failed: null } : null;
}

/** Every model call in the transcripts below these folders, in the order they ended. */
export async function modelCallsIn(dirs: readonly string[]): Promise<ModelCall[]> {
  const out: ModelCall[] = [];
  for (const dir of dirs) {
    for (const f of await walkJsonl(dir)) {
      for (const line of (await readFile(f, 'utf8')).split('\n')) {
        const c = modelCallOf(line);
        if (c) out.push(c);
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * The provider's failure a task stopped on, or null. `calls`: every call that
 * could have served the task. `stoppedAt`: when it stopped, for a task whose
 * tool worked on others after it; a failure that came later is not why it
 * stopped, and one the provider recovered from is not either.
 */
export function endedByProvider(calls: readonly ModelCall[], stoppedAt = Infinity): string | null {
  const last = calls.filter((c) => c.at <= stoppedAt).at(-1);
  if (!last?.failed) return null;
  return calls.some((c) => c.at > last.at && !c.failed) ? null : last.failed;
}

/**
 * The same for one Claude Code session whose turn ran out of time or broke
 * off without a result that says why (`stream.ts` reads the one that does).
 */
export async function sessionEndedByProvider(fail: { claim: string; error?: string } | null, sessionDir: string): Promise<{ claim: 'provider-error'; error: string } | null> {
  if (!fail || !['timeout', 'error'].includes(fail.claim) || fail.error === 'aborted') return null;
  const kind = endedByProvider(await modelCallsIn([sessionDir]));
  return kind ? { claim: 'provider-error', error: `Claude Code's last model call failed at the provider: ${kind}` } : null;
}
