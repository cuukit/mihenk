#!/usr/bin/env node
// Checks a fixture's `test_file` (and `test_prepare`) the way Lonca runs
// `gate.rerun_spec` (and `gate.rerun_prepare`) for its base-tests check. It
// is a small re-implementation of Lonca's
// src/main/orchestrator/core/baseTestRun.ts (`sharedOf`, `replicaOf`,
// `scratch`, `prepareIn`) as of Lonca 2897f68f: a fresh detached checkout of
// the base, beside a workspace that holds only the fixture's install (no
// build); its installed folders (.venv, venv, vendor, .bundle, Pods) linked
// whole, each `node_modules` folder made anew with its first-level entries
// (`@scope` folders' entries included) linked one by one, a workspace package
// (a link that resolves inside the workspace, outside every node_modules)
// led into the checkout's own copy; small .env files copied. Then the
// prepare, once, and the test argv, each spawned without a shell, cwd the
// checkout, {{file}} the repository-relative path and {{name}} the file's
// name without extension. Like Lonca it compares the workspace's git status
// around the prepare: a change there is a write through a linked folder.
//
//   pnpm build
//   MIHENK_TASKS=<task repo> node scripts/check-test-file.mjs [--argv '<json argv>'] [--prepare '<json argv>'] <task-id> <test file>...
//
// --argv tries a candidate command in place of the fixture's test_file,
// --prepare one in place of its test_prepare. The task only picks the
// fixture's base. Prints the prepare's time and one line per file and exits
// 0 only when the prepare and every file ran and passed;
// docs/authoring-tasks.md says when to run it.
import { copyFile, lstat, mkdir, readdir, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { loadTaskRepo } from '../dist/tasks/loader.js';
import { makeBaseRepo } from '../dist/workspace/prepare.js';
import { provideDeps } from '../dist/workspace/deps.js';
import { git } from '../dist/util/git.js';
import { exec } from '../dist/util/exec.js';
import { privateDir } from '../dist/util/private.js';

// As Lonca's baseTestRun.ts has them.
const INSTALLED = new Set(['node_modules', '.venv', 'venv', 'vendor', '.bundle', 'Pods']);
const ENV_FILE = /^\.env(\.[\w.-]+)?$/;
const ENV_FILE_MAX_BYTES = 64 * 1024;
const ENTRIES_MAX = 2_000;
const FILE_LIMIT_MS = 10 * 60_000;
const PREPARE_LIMIT_MS = 10 * 60_000;
const NODE_MODULES_ENTRIES_MAX = 5_000;
const NODE_MODULES_TOTAL_ENTRIES_MAX = 20_000;

const args = process.argv.slice(2);
const options = {};
while (args[0] === '--argv' || args[0] === '--prepare') {
  const value = JSON.parse(args[1] ?? 'null');
  if (!Array.isArray(value) || !value.length || !value.every((a) => typeof a === 'string' && a.length > 0)) {
    process.stderr.write(`${args[0]} takes a JSON list of non-empty strings\n`);
    process.exit(2);
  }
  options[args[0].slice(2)] = value;
  args.splice(0, 2);
}
const candidate = options.argv ?? null;
const [id, ...files] = args;
if (!id || !files.length) {
  process.stderr.write('usage: node scripts/check-test-file.mjs <task-id> <test file>...\n');
  process.exit(2);
}
const repo = await loadTaskRepo(undefined, { only: [id], allowUnwritten: true });
const fixture = repo.tasks.get(id).fixture;
const argvOf = candidate ?? fixture.spec.testFile;
if (!argvOf) {
  process.stderr.write(`fixture ${fixture.spec.id} has no test_file\n`);
  process.exit(2);
}
const prepare = options.prepare ?? fixture.spec.testPrepare ?? null;
if (prepare?.some((a) => /\{\{[^{}]*\}\}/.test(a))) {
  process.stderr.write('a prepare holds no placeholder: Lonca refuses one in gate.rerun_prepare\n');
  process.exit(2);
}

const exists = (p) => lstat(p).then(() => true, () => false);
const inside = (real, root) => real === root || real.startsWith(`${root}${path.sep}`);

/** Lonca's `replicaOf`: a node_modules folder's entries, `@scope` folders one level in; null past `max` or unreadable. */
async function replicaOf(work, realWork, folder, max) {
  const entries = [];
  const visit = async (dir, inScope) => {
    for (const name of await readdir(path.join(work, dir))) {
      if (entries.length >= max) return false;
      const entry = `${dir}/${name}`;
      const info = await lstat(path.join(work, entry)).catch(() => null);
      if (!info) continue;
      if (!inScope && name.startsWith('@') && info.isSymbolicLink()) entries.push({ path: entry, kind: 'link' });
      else if (!inScope && name.startsWith('@') && info.isDirectory()) {
        entries.push({ path: entry, kind: 'scope' });
        if (!(await visit(entry, true))) return false;
      } else {
        const real = info.isSymbolicLink() ? await realpath(path.join(work, entry)).catch(() => null) : null;
        const target = real !== null && inside(real, realWork) ? path.relative(realWork, real) : null;
        const parts = target?.split(path.sep) ?? [];
        if (target !== null && !parts.includes('node_modules') && parts[0] !== '.git') entries.push({ path: entry, kind: 'workspace', target });
        else entries.push({ path: entry, kind: 'link' });
      }
    }
    return true;
  };
  return (await visit(folder, false).catch(() => false)) ? entries : null;
}

/** Lonca's `placeable`: never over what the checkout has, an installed folder only beside a folder it has, never out of the checkout. */
async function placeable(at, realScratch, dependency) {
  if (await exists(at)) return false;
  if (dependency && !(await lstat(path.dirname(at)).then((i) => i.isDirectory(), () => false))) return false;
  await mkdir(path.dirname(at), { recursive: true });
  const parent = await realpath(path.dirname(at)).catch(() => null);
  return parent !== null && inside(parent, realScratch);
}

const root = await privateDir('test-file-check');
let failed = 0;
try {
  // the workspace Lonca's worktree stands for: the base with the fixture's install, never built
  const work = path.join(root, 'worktree');
  await makeBaseRepo(fixture, work);
  const inst = await provideDeps(fixture, work);
  if (!inst.ok) throw new Error(`the install failed:\n${inst.log}`);
  const scratch = path.join(root, 'scratch');
  await git(work, ['worktree', 'add', '--detach', '--force', scratch, 'HEAD']);
  const listed = await git(work, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  const realWork = await realpath(work);
  const realScratch = await realpath(scratch);
  const shared = [];
  const counts = { linked: 0, replicated: 0, workspace: 0, whole: 0, copied: 0 };
  let left = NODE_MODULES_TOTAL_ENTRIES_MAX;
  for (const entry of listed.split('\0').filter(Boolean).slice(0, ENTRIES_MAX)) {
    const rel = entry.replace(/\/$/, '');
    const base = path.basename(rel);
    const at = path.join(scratch, rel);
    if (entry.endsWith('/') && base === 'node_modules') {
      const entries = left > 0 ? await replicaOf(work, realWork, rel, Math.min(NODE_MODULES_ENTRIES_MAX, left)) : null;
      if (!(await placeable(at, realScratch, true))) continue;
      if (entries === null) {
        await symlink(path.join(work, rel), at, 'dir');
        counts.whole += 1;
        shared.push(`link ${rel} whole`);
        continue;
      }
      left -= entries.length;
      await mkdir(at);
      for (const e of entries) {
        const to = path.join(scratch, e.path);
        if (e.kind === 'scope') await mkdir(to);
        else if (e.kind === 'link') await symlink(path.join(work, e.path), to);
        else if (await exists(path.join(scratch, e.target))) {
          await symlink(path.join(scratch, e.target), to);
          counts.workspace += 1;
        } else {
          await symlink(path.join(work, e.path), to);
          shared.push(`${e.path} leads to ${e.target || 'the root'}, absent here: linked to the workspace`);
        }
      }
      counts.replicated += 1;
      shared.push(`replicate ${rel} (${entries.length} entries)`);
    } else if (entry.endsWith('/') && INSTALLED.has(base)) {
      if (!(await placeable(at, realScratch, true))) continue;
      await symlink(path.join(work, rel), at, 'dir');
      counts.linked += 1;
      shared.push(`link ${rel}`);
    } else if (!entry.endsWith('/') && ENV_FILE.test(base)) {
      const info = await lstat(path.join(work, rel));
      if (!info.isFile() || info.size > ENV_FILE_MAX_BYTES) continue;
      if (!(await placeable(at, realScratch, false))) continue;
      await copyFile(path.join(work, rel), at);
      counts.copied += 1;
      shared.push(`copy ${rel}`);
    }
  }
  process.stdout.write(`fixture ${fixture.spec.id}: ${counts.replicated} node_modules made anew (${counts.workspace} workspace links into the checkout), ${counts.whole} linked whole, ${counts.linked} other folders linked, ${counts.copied} copied (${shared.slice(0, 6).join(', ')}${shared.length > 6 ? ', …' : ''})\n`);
  if (prepare) {
    const status = () => git(work, ['status', '--porcelain', '-z']);
    const before = await status();
    const r = await exec(prepare, { cwd: scratch, env: process.env, timeoutMs: PREPARE_LIMIT_MS });
    const ok = r.code === 0 && !r.timedOut && !r.spawnError;
    const tainted = (await status()) !== before;
    const tail = `${r.stdout}${r.stderr}`.trimEnd().split('\n').slice(-(Number(process.env.TAIL) || 6)).join('\n  ');
    process.stdout.write(`${ok && !tainted ? 'PREPARED' : 'PREPARE FAILED'} ${JSON.stringify(prepare)}: exit ${r.code}${r.timedOut ? ' (timed out)' : ''}${r.spawnError ? ` (${r.spawnError})` : ''}${tainted ? ' (it changed the workspace through a linked folder: Lonca calls the check unchecked)' : ''} in ${Math.round(r.ms / 1000)} s\n  ${tail}\n`);
    if (!ok || tainted) {
      failed = files.length;
      throw new Error('the prepare did not succeed; no test file was run');
    }
  }
  for (const file of files) {
    const name = path.basename(file).replace(/\.[^.]+$/, '');
    const argv = argvOf.map((a) => a.replaceAll('{{file}}', file).replaceAll('{{name}}', name));
    const r = await exec(argv, { cwd: scratch, env: process.env, timeoutMs: FILE_LIMIT_MS });
    const ok = r.code === 0 && !r.timedOut && !r.spawnError;
    if (!ok) failed += 1;
    const tail = `${r.stdout}${r.stderr}`.trimEnd().split('\n').slice(-(Number(process.env.TAIL) || 6)).join('\n  ');
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${file}: exit ${r.code}${r.timedOut ? ' (timed out)' : ''}${r.spawnError ? ` (${r.spawnError})` : ''} in ${Math.round(r.ms / 1000)} s\n  ${tail}\n`);
  }
} catch (error) {
  failed = Math.max(failed, 1);
  process.stdout.write(`${error.message}\n`);
} finally {
  await rm(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
