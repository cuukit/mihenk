import { cp, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { addUsage, costOf, LONG_CONTEXT_ABOVE, type PriceTable } from '../../models/prices.js';
import type { ModelUsage } from '../types.js';
import { isUnderAny, projectDirName } from './paths.js';

/*
 * Usage from Claude Code's own transcripts (projects/<cwd>/<session>.jsonl and
 * its subagents' files), not from lonca.db: Lonca does not record the leads'
 * turns or the acceptance-criteria inference there. Every assistant message
 * carries its usage; a message is written once per content block with the
 * same id, so each id is counted once, across every file of the attempt.
 */

type Json = Record<string, unknown>;

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export type TranscriptUsage = {
  usage: ModelUsage[];
  /** Per model, the cache writes with a one-hour lifetime (priced apart; see models/prices.ts). */
  cacheCreate1h: Record<string, number>;
  /** Assistant messages counted, per model. */
  messages: Record<string, number>;
  sessions: string[];
};

/** Claude Code's stand-in for a message no model wrote (an API error shown as a reply). */
const NOT_A_MODEL = new Set(['<synthetic>']);

export class UsageCounter {
  private byId = new Map<string, { model: string; usage: Json }>();
  private sessions = new Set<string>();
  private anon = 0;

  /** One transcript line. */
  push(line: string): void {
    const t = line.trim();
    if (!t.startsWith('{')) return;
    let ev: Json;
    try {
      ev = JSON.parse(t) as Json;
    } catch {
      return;
    }
    if (typeof ev.sessionId === 'string') this.sessions.add(ev.sessionId);
    if (ev.type !== 'assistant' || !ev.message || typeof ev.message !== 'object') return;
    const m = ev.message as Json;
    if (!m.usage || typeof m.usage !== 'object' || typeof m.model !== 'string' || NOT_A_MODEL.has(m.model)) return;
    const id = typeof m.id === 'string' ? m.id : typeof ev.requestId === 'string' ? `req:${ev.requestId}` : `anon:${this.anon++}`;
    const prev = this.byId.get(id);
    // A streamed message is written again as it grows; the last write has the final output count.
    if (!prev || n((m.usage as Json).output_tokens) >= n(prev.usage.output_tokens)) this.byId.set(id, { model: m.model, usage: m.usage as Json });
  }

  summary(): TranscriptUsage {
    let usage: ModelUsage[] = [];
    const cacheCreate1h: Record<string, number> = {};
    const messages: Record<string, number> = {};
    for (const { model, usage: u } of this.byId.values()) {
      const cc = u.cache_creation as Json | undefined;
      const long = cc ? n(cc.ephemeral_1h_input_tokens) : 0;
      const counts = {
        input: n(u.input_tokens),
        output: n(u.output_tokens),
        cacheCreate: n(u.cache_creation_input_tokens),
        cacheRead: n(u.cache_read_input_tokens),
        ...(long ? { cacheCreate1h: long } : {}),
      };
      // A request past the long-context threshold is priced at that tier: kept apart, inside the totals.
      const longPrompt = counts.input + counts.cacheCreate + counts.cacheRead > LONG_CONTEXT_ABOVE;
      usage = addUsage(usage, [{ model, ...counts, ...(longPrompt ? { long: counts } : {}) }]);
      if (long) cacheCreate1h[model] = (cacheCreate1h[model] ?? 0) + long;
      messages[model] = (messages[model] ?? 0) + 1;
    }
    return { usage: usage.sort((a, b) => a.model.localeCompare(b.model)), cacheCreate1h, messages, sessions: [...this.sessions].sort() };
  }
}

/** Every transcript below `dir`, in name order; none where it cannot be read. */
export async function walkJsonl(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out.sort();
}

/** Usage over every .jsonl below `dir`. */
export async function usageOfDir(dir: string): Promise<TranscriptUsage & { files: number }> {
  const c = new UsageCounter();
  const files = await walkJsonl(dir);
  for (const f of files) for (const line of (await readFile(f, 'utf8')).split('\n')) c.push(line);
  return { ...c.summary(), files: files.length };
}

/** Whether any file lies below `dir`. */
async function holdsFiles(dir: string): Promise<boolean> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) return true;
    if (await holdsFiles(path.join(dir, e.name))) return true;
  }
  return false;
}

/** The working directories a transcript folder's lines name. */
async function cwdsOf(dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const f of await walkJsonl(dir)) {
    for (const line of (await readFile(f, 'utf8')).split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const ev = JSON.parse(line) as Json;
        if (typeof ev.cwd === 'string') out.add(ev.cwd);
      } catch {
        // a torn last line
      }
    }
  }
  return out;
}

export type ProjectMatch = { name: string; dir: string; cwds: string[] };

/**
 * The folders under projects/ that this attempt's runs wrote: the name must
 * be a root's folder name (or start with it and a separator), and every
 * working directory the folder's transcripts name must lie under a root. The
 * name alone is not enough: Claude Code writes `/` and `-` alike, so
 * `/a/run1-x` and `/a/run1/x` share a name.
 */
export async function attemptProjectDirs(projectsDir: string, roots: readonly string[]): Promise<{ matched: ProjectMatch[]; refused: ProjectMatch[] }> {
  const matched: ProjectMatch[] = [];
  const refused: ProjectMatch[] = [];
  let names: string[];
  try {
    names = await readdir(projectsDir);
  } catch {
    return { matched, refused };
  }
  const prefixes = roots.map(projectDirName);
  for (const name of names.sort()) {
    if (!prefixes.some((p) => name === p || name.startsWith(`${p}-`))) continue;
    const dir = path.join(projectsDir, name);
    if (!(await stat(dir).then((s) => s.isDirectory(), () => false))) continue;
    const cwds = [...(await cwdsOf(dir))].sort();
    const entry = { name, dir, cwds };
    if (cwds.length > 0 ? cwds.every((c) => isUnderAny(c, roots)) : !(await holdsFiles(dir))) matched.push(entry);
    else refused.push(entry);
  }
  return { matched, refused };
}

/** Copy the attempt's transcript folders into `dest`/<folder name>. */
export async function copyProjectDirs(matches: readonly ProjectMatch[], dest: string): Promise<void> {
  for (const m of matches) await cp(m.dir, path.join(dest, m.name), { recursive: true });
}

/**
 * The API errors Claude Code recorded in an attempt's transcripts (its
 * stand-in messages, `isApiErrorMessage`), by kind: evidence. Whether the task
 * stopped on one is read from their order (../provider.ts, docs/infra-rule.md).
 */
export async function apiErrorsOf(dir: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const f of await walkJsonl(dir)) {
    for (const line of (await readFile(f, 'utf8')).split('\n')) {
      if (!line.includes('isApiErrorMessage')) continue;
      try {
        const ev = JSON.parse(line) as Json;
        if (ev.isApiErrorMessage !== true) continue;
        const kind = typeof ev.error === 'string' ? ev.error : 'unknown';
        out[kind] = (out[kind] ?? 0) + 1;
      } catch {
        // a torn line
      }
    }
  }
  return out;
}

/**
 * What an attempt has cost so far by its Claude transcripts under
 * `projectsDir` (the folders of `roots`), at list price with the same rules
 * as the attempt's final cost: one-hour cache writes and the long-context
 * rate per request. null: no transcript yet, or a model without a price.
 */
export async function transcriptCost(projectsDir: string, roots: readonly string[], prices: PriceTable): Promise<number | null> {
  const { matched } = await attemptProjectDirs(projectsDir, roots);
  if (!matched.length) return null;
  let usage: ModelUsage[] = [];
  const oneHour: Record<string, number> = {};
  for (const m of matched) {
    const u = await usageOfDir(m.dir);
    usage = [...usage, ...u.usage];
    for (const [k, v] of Object.entries(u.cacheCreate1h)) oneHour[k] = (oneHour[k] ?? 0) + v;
  }
  return usage.length ? costOf(usage, prices, oneHour) : null;
}
