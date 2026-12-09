import { readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isUnder, isUnderAny } from './paths.js';
import type { ProjectMatch } from './transcripts.js';

/*
 * What an attempt leaves in a Claude Code profile, removed again: the trust
 * entries Lonca and Claude Code add to .claude.json for the attempt's
 * folders, the transcript folders under projects/, the prompt history lines
 * typed in those folders, and the per-session folders of the attempt's own
 * sessions. Only what is provably the attempt's goes: a path below one of
 * its roots, a session id read from its own transcripts. The person runs
 * their own Claude Code on the same profile at the same time, so a file is
 * read, changed and replaced in one step, and left alone when nothing of
 * the attempt is in it.
 */

export type ForgetReport = {
  trustEntries: string[];
  projectDirs: string[];
  historyLines: number;
  sessionFiles: string[];
  errors: string[];
};

async function replaceFile(file: string, text: string): Promise<void> {
  const target = await realpath(file);
  const mode = (await stat(target)).mode & 0o777;
  const tmp = `${target}.mihenk-${process.pid}-${Date.now()}.tmp`;
  await writeFile(tmp, text, { mode });
  await rename(tmp, target);
}

/**
 * Trust the attempt's clone in Claude Code, as the person trusts a
 * repository before Lonca runs on it: Lonca trusts a task's worktree only
 * when its repository's main checkout is trusted, and otherwise stops the
 * task with a question for the person. Under each spelling Claude Code may
 * key the folder by; `forgetTrust` removes them with the rest.
 */
export async function trustFolder(claudeJson: string, folder: string): Promise<string[]> {
  let doc: { projects?: Record<string, Record<string, unknown>> } = {};
  try {
    doc = JSON.parse(await readFile(claudeJson, 'utf8')) as typeof doc;
  } catch (e) {
    // A file that is there but unreadable is Claude Code's whole state: never written over.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`cannot read ${claudeJson}: ${(e as Error).message}`);
    await writeFile(claudeJson, '{}\n', { mode: 0o600, flag: 'wx' }).catch(() => undefined);
    doc = JSON.parse(await readFile(claudeJson, 'utf8')) as typeof doc;
  }
  const real = await realpath(folder).catch(() => folder);
  const keys = [...new Set([folder, folder.normalize('NFC'), real, real.normalize('NFC')])];
  doc.projects = doc.projects && typeof doc.projects === 'object' ? doc.projects : {};
  for (const key of keys) doc.projects[key] = { ...(doc.projects[key] ?? {}), hasTrustDialogAccepted: true };
  await replaceFile(claudeJson, `${JSON.stringify(doc, null, 2)}\n`);
  return keys;
}

/** Remove the `projects` entries of .claude.json whose path lies under a root. */
export async function forgetTrust(claudeJson: string, roots: readonly string[]): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(claudeJson, 'utf8');
  } catch {
    return [];
  }
  const doc = JSON.parse(text) as { projects?: Record<string, unknown> };
  const projects = doc.projects;
  if (!projects || typeof projects !== 'object') return [];
  const gone = Object.keys(projects).filter((key) => isUnderAny(key, roots));
  if (gone.length === 0) return [];
  for (const key of gone) delete projects[key];
  await replaceFile(claudeJson, `${JSON.stringify(doc, null, 2)}\n`);
  return gone;
}

/** Remove transcript folders that `attemptProjectDirs` matched, each checked to be a direct child of projects/. */
export async function forgetProjectDirs(projectsDir: string, matches: readonly ProjectMatch[]): Promise<string[]> {
  const removed: string[] = [];
  for (const m of matches) {
    if (path.dirname(path.resolve(m.dir)) !== path.resolve(projectsDir) || m.name !== path.basename(m.dir)) continue;
    await rm(m.dir, { recursive: true, force: true });
    removed.push(m.name);
  }
  return removed;
}

/** Remove the prompt history lines whose `project` lies under a root. */
export async function forgetHistory(historyFile: string, roots: readonly string[]): Promise<number> {
  let text: string;
  try {
    text = await readFile(historyFile, 'utf8');
  } catch {
    return 0;
  }
  const lines = text.split('\n');
  const keep = lines.filter((line) => {
    if (!line.trim()) return true;
    try {
      const project = (JSON.parse(line) as { project?: unknown }).project;
      return !(typeof project === 'string' && isUnderAny(project, roots));
    } catch {
      return true;
    }
  });
  const removed = lines.length - keep.length;
  if (removed > 0) await replaceFile(historyFile, keep.join('\n'));
  return removed;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Remove the per-session folders and files named by the attempt's own session ids. */
export async function forgetSessions(profileDir: string, sessions: readonly string[]): Promise<string[]> {
  const ids = new Set(sessions.filter((s) => SESSION_ID.test(s)));
  const removed: string[] = [];
  for (const sub of ['file-history', 'session-env', 'todos']) {
    const dir = path.join(profileDir, sub);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const sid = name.slice(0, 36);
      if (!ids.has(sid) || !(name.length === 36 || name[36] === '-' || name[36] === '.')) continue;
      const p = path.join(dir, name);
      if (!isUnder(p, dir)) continue;
      await rm(p, { recursive: true, force: true });
      removed.push(path.join(sub, name));
    }
  }
  return removed;
}
