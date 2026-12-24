import { realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exists } from '../util/fs.js';
import { privateDir } from '../util/private.js';

/*
 * Read isolation for a tool's process, where the OS gives it without a new
 * dependency: on macOS, `sandbox-exec` with a profile that denies reading
 * the places an attempt has no business in (the task repository, Mihenk's
 * cache, the runs, every other attempt's folder) and allows the attempt's
 * own folders inside them. Elsewhere nothing is wrapped, and the report says
 * so: the trespass and canary scans are then the only line.
 */

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** One place a tool may not read, by what it is (the label is what reports show; the path is never shown). */
export type DeniedPlace = { label: string; path: string };

/** What the runner asks an adapter to keep its tool out of; `denyWrite` is for an app started from a copy of the tool's work, which may not change the work. */
export type Isolation = { denyRead: DeniedPlace[]; denyWrite?: DeniedPlace[] };

/** What an attempt records in `details.sandbox`. */
export type SandboxReport = { kind: 'sandbox-exec'; denied: string[] } | { kind: 'none'; reason: string };

export function sandboxAvailable(): boolean {
  return process.platform === 'darwin' && exists(SANDBOX_EXEC);
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Both spellings of a folder: as given and with its links resolved (/var and /private/var on macOS). */
function spellings(p: string): string[] {
  return [...new Set([path.resolve(p), real(p)])];
}

const quote = (p: string) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The profile text. In SBPL the last rule that matches decides, so the
 * denials come first and the attempt's own folders, which may lie inside a
 * denied one (every attempt's folder is below the run's parent), are allowed
 * after them.
 */
export function sandboxProfile(o: { denyRead: DeniedPlace[]; denyWrite?: DeniedPlace[]; allowRead: string[] }): string {
  const lines = ['(version 1)', '(allow default)'];
  const denied = o.denyRead.flatMap((d) => spellings(d.path));
  for (const p of denied) lines.push(`(deny file-read* (subpath ${quote(p)}))`);
  for (const a of o.allowRead) for (const p of spellings(a)) lines.push(`(allow file-read* (subpath ${quote(p)}))`);
  // realpath (node's module loader, every resolver) lstats each folder above
  // a path; denying that on the folders between a denied root and an allowed
  // folder makes every script in the allowed folder fail to start. Their own
  // metadata only: listing them or reading anything else in them stays denied.
  const within = (p: string, root: string) => {
    const rel = path.relative(root, p);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const between = new Set<string>();
  for (const a of o.allowRead) {
    for (const p of spellings(a)) {
      for (let up = path.dirname(p); up !== path.dirname(up); up = path.dirname(up)) {
        if (denied.some((root) => within(up, root))) between.add(up);
      }
    }
  }
  for (const p of between) lines.push(`(allow file-read-metadata (literal ${quote(p)}))`);
  for (const d of o.denyWrite ?? []) for (const p of spellings(d.path)) lines.push(`(deny file-write* (subpath ${quote(p)}))`);
  return `${lines.join('\n')}\n`;
}

/**
 * The argv that runs `argv` under the profile, the profile file written to
 * a private folder of its own (below the run's parent, so the tool cannot
 * read it either); and what to record. Without sandbox-exec, `argv` as it is.
 */
export async function sandboxed(argv: string[], iso: Isolation | undefined, allowRead: string[]): Promise<{ argv: string[]; report: SandboxReport }> {
  if (!iso || !(iso.denyRead.length || iso.denyWrite?.length)) return { argv, report: { kind: 'none', reason: 'the runner asked for no isolation' } };
  if (!sandboxAvailable()) return { argv, report: { kind: 'none', reason: `no ${SANDBOX_EXEC} on ${process.platform}` } };
  const dir = await privateDir('sandbox');
  const file = path.join(dir, 'profile.sb');
  await writeFile(file, sandboxProfile({ denyRead: iso.denyRead, denyWrite: iso.denyWrite ?? [], allowRead }), { mode: 0o600 });
  return { argv: [SANDBOX_EXEC, '-f', file, ...argv], report: { kind: 'sandbox-exec', denied: [...new Set(iso.denyRead.map((d) => d.label))] } };
}
