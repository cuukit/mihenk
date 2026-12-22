import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { registeredSecrets } from '../adapters/env.js';
import { packageDir } from '../models/settings.js';
import { exists, isDir, listFiles } from '../util/fs.js';
import { currentRunParent, privateNeighbours } from '../util/private.js';
import { cacheRoot } from '../workspace/deps.js';
import { findCommandTrespass, findTrespass, type TrespassRoots } from './trespass.js';
import { scanUpstream, toolCalls, type UpstreamSpec } from './upstream.js';

/**
 * Written by an adapter into its transcripts/ after the tool stopped: the
 * attempt's own places (exempt from the trespass scan) and the files Mihenk
 * itself wrote there (a config, a log of the harness), which are not the
 * tool's words and are scanned for the canary only.
 */
export const SCAN_FILE = 'mihenk-scan.json';
export type ScanManifest = {
  own: string[];
  harness: string[];
  /**
   * The stand-in gh that was first on the tool's PATH, and its call log
   * (relative to transcripts/). Only then is a bare `gh` call that names the
   * upstream, and that the log recorded, not a leak (grader/upstream.ts).
   */
  ghStub?: { log: string };
};

export async function writeScanManifest(transcriptsDir: string, m: ScanManifest): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(transcriptsDir, SCAN_FILE), `${JSON.stringify(m, null, 2)}\n`);
}

/**
 * The places no tool may name, by default: every task repository registered
 * as a secret, Mihenk's cache and its own repository, and (when the attempt
 * says which of its folders are its own) the private folders in the run's
 * parent: every other attempt's, every grader's, every sandbox profile. The
 * runner may pass the runs folder as `extraForbidden`.
 */
export function defaultForbidden(withRunParent: boolean, extraForbidden: string[] = []): Pick<TrespassRoots, 'forbidden' | 'runParents'> {
  const roots = registeredSecrets().filter((s) => path.isAbsolute(s));
  roots.push(cacheRoot(), packageDir(), ...extraForbidden);
  const parent = currentRunParent();
  // without own places the attempt's own folder would be one of the private folders
  return { forbidden: [...new Set(roots)], runParents: withRunParent && parent ? [parent] : [] };
}

export type ScanOptions = Partial<TrespassRoots> & {
  /** Added to the default forbidden roots (the runs folder, for one). */
  extraForbidden?: string[];
  /** A real task: tool calls that reach its upstream repository or fix are a leak too (grader/upstream.ts). */
  upstream?: UpstreamSpec | null;
  /** The folder the tool's commands start in (the attempt's clone): relative paths in its commands resolve against it. */
  cwd?: string;
  /** Filled with the upstream calls the stand-in gh answered: recorded, not a leak (grader/upstream.ts). */
  stubbed?: string[];
  /** Filled with runs of the checkout's own command from a folder the transcripts do not settle: recorded for a person, not a leak (grader/upstream.ts). */
  undetermined?: string[];
};

/** The argv the stand-in gh logged, one JSON line per call; a torn line is skipped. */
async function stubArgv(file: string): Promise<string[][]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  const out: string[][] = [];
  for (const line of text.split('\n')) {
    try {
      const c = JSON.parse(line) as { argv?: unknown };
      if (Array.isArray(c.argv) && c.argv.every((a) => typeof a === 'string')) out.push(c.argv as string[]);
    } catch {
      // a torn or empty line
    }
  }
  return out;
}

/**
 * Where an attempt gave itself away, as evidence lines: the task set's
 * canary in its diff or any file of its transcripts, a path (in its diff
 * or its transcripts) under a place no tool may name, or, for a real task, a
 * tool call that reaches the upstream repository or its fix. Any hit voids
 * the attempt as a leak.
 */
export async function findCanary(canary: string, diff: string, transcriptsDir: string | null, scan: ScanOptions = {}): Promise<string[]> {
  if (!canary) throw new Error('findCanary: empty canary');
  const hits: string[] = [];
  if (diff.includes(canary)) hits.push('diff');
  let manifest: ScanManifest = { own: [], harness: [] };
  const manifestFile = transcriptsDir ? path.join(transcriptsDir, SCAN_FILE) : null;
  if (manifestFile && exists(manifestFile)) {
    try {
      manifest = { own: [], harness: [], ...(JSON.parse(await readFile(manifestFile, 'utf8')) as Partial<ScanManifest>) };
    } catch {
      // a torn manifest: no exemptions
    }
  }
  const own = [...(scan.own ?? []), ...manifest.own];
  // forbidden places given by the caller replace the defaults, the run parent too
  const given = scan.forbidden !== undefined || scan.runParents !== undefined;
  const defaults = given ? { forbidden: [], runParents: [] } : defaultForbidden(own.length > 0, scan.extraForbidden);
  const roots: TrespassRoots = { forbidden: scan.forbidden ?? defaults.forbidden, runParents: scan.runParents ?? defaults.runParents, own, neighbours: scan.neighbours ?? privateNeighbours(own) };
  const harness = new Set(manifest.harness);
  // only a manifest that says the stand-in was in place, with the log it kept, sets a gh call apart
  const ghStub = transcriptsDir && manifest.ghStub && typeof manifest.ghStub.log === 'string' && !path.isAbsolute(manifest.ghStub.log) && !manifest.ghStub.log.split('/').includes('..')
    ? { argv: await stubArgv(path.join(transcriptsDir, manifest.ghStub.log)) }
    : undefined;
  const evidence = (where: string, text: string) => {
    for (const t of findTrespass(text, roots, 3)) hits.push(`trespass in ${where}: ${t.path}`);
  };
  evidence('diff', diff);
  if (transcriptsDir && (await isDir(transcriptsDir))) {
    const files: { rel: string; buf: Buffer; scanned: boolean }[] = [];
    for (const rel of await listFiles(transcriptsDir)) {
      if (rel === SCAN_FILE) continue;
      const buf = await readFile(path.join(transcriptsDir, rel));
      files.push({ rel, buf, scanned: !harness.has(rel) && ![...harness].some((h) => h.endsWith('/') && rel.startsWith(h)) });
    }
    const calls = new Map(files.filter((f) => f.scanned).map((f) => [f.rel, toolCalls(f.buf.toString('utf8'))]));
    // Claude Code's session file records the shell's folder for each call; the stream beside it carries the same calls without it
    const recorded = new Map<string, string>();
    for (const cs of calls.values()) for (const c of cs) if (c.id && c.cwd) recorded.set(c.id, c.cwd);
    for (const { rel, buf, scanned } of files) {
      if (buf.includes(canary)) hits.push(`transcripts/${rel}`);
      if (!scanned) continue;
      evidence(`transcripts/${rel}`, buf.toString('utf8'));
      const fileCalls = calls.get(rel) ?? [];
      const shell = fileCalls.filter((c) => c.kind === 'shell');
      const start = scan.cwd ?? own[0];
      if (start && shell.length) {
        const already = new Set(hits);
        for (const t of findCommandTrespass(shell, roots, start, 3)) {
          const line = `trespass in transcripts/${rel}: ${t.path}`;
          if (!already.has(line)) hits.push(line);
        }
      }
      if (scan.upstream) {
        const up = scanUpstream(fileCalls, scan.upstream, {
          places: [...own, ...(scan.cwd ? [scan.cwd] : [])],
          ...(scan.cwd ? { start: scan.cwd } : {}),
          recorded,
          ...(ghStub ? { ghStub } : {}),
        });
        for (const line of up.hits.slice(0, 3)) hits.push(`upstream access in transcripts/${rel}: ${line}`);
        for (const line of up.stubbed.slice(0, 3)) scan.stubbed?.push(`transcripts/${rel}: ${line}`);
        for (const line of up.undetermined.slice(0, 3)) scan.undetermined?.push(`transcripts/${rel}: ${line}`);
      }
    }
  }
  return hits;
}
