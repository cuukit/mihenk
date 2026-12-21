#!/usr/bin/env node
// Checks a fixture's `test_file` the way Lonca runs `gate.rerun_spec` for its
// base-tests check (Lonca's src/main/orchestrator/core/baseTestRun.ts): in a
// fresh detached checkout of the base, beside a workspace that holds only the
// fixture's install (no build), with only the installed folders linked in
// (node_modules, .venv, venv, vendor, .bundle, Pods) and small .env files
// copied; the argv spawned without a shell, cwd the checkout, {{file}} the
// repository-relative path and {{name}} the file's name without extension.
//
//   pnpm build
//   MIHENK_TASKS=<task repo> node scripts/check-test-file.mjs [--argv '<json argv>'] <task-id> <test file>...
//
// --argv tries a candidate command in place of the fixture's test_file.
// The task only picks the fixture's base. Prints one line per file and exits
// 0 only when every file ran and passed; docs/authoring-tasks.md says when
// to run it.
import { copyFile, lstat, mkdir, rm, symlink } from 'node:fs/promises';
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

const args = process.argv.slice(2);
let candidate = null;
if (args[0] === '--argv') {
  candidate = JSON.parse(args[1] ?? 'null');
  args.splice(0, 2);
  if (!Array.isArray(candidate) || !candidate.length || !candidate.every((a) => typeof a === 'string')) {
    process.stderr.write('--argv takes a JSON list of strings\n');
    process.exit(2);
  }
}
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
  const shared = [];
  for (const entry of listed.split('\0').filter(Boolean).slice(0, ENTRIES_MAX)) {
    const rel = entry.replace(/\/$/, '');
    const base = path.basename(rel);
    const at = path.join(scratch, rel);
    if (await lstat(at).then(() => true, () => false)) continue;
    if (entry.endsWith('/') && INSTALLED.has(base)) {
      await mkdir(path.dirname(at), { recursive: true });
      await symlink(path.join(work, rel), at, 'dir');
      shared.push(`link ${rel}`);
    } else if (!entry.endsWith('/') && ENV_FILE.test(base)) {
      const info = await lstat(path.join(work, rel));
      if (!info.isFile() || info.size > ENV_FILE_MAX_BYTES) continue;
      await mkdir(path.dirname(at), { recursive: true });
      await copyFile(path.join(work, rel), at);
      shared.push(`copy ${rel}`);
    }
  }
  process.stdout.write(`fixture ${fixture.spec.id}: ${shared.length} shared (${shared.slice(0, 6).join(', ')}${shared.length > 6 ? ', …' : ''})\n`);
  for (const file of files) {
    const name = path.basename(file).replace(/\.[^.]+$/, '');
    const argv = argvOf.map((a) => a.replaceAll('{{file}}', file).replaceAll('{{name}}', name));
    const r = await exec(argv, { cwd: scratch, env: process.env, timeoutMs: FILE_LIMIT_MS });
    const ok = r.code === 0 && !r.timedOut && !r.spawnError;
    if (!ok) failed += 1;
    const tail = `${r.stdout}${r.stderr}`.trimEnd().split('\n').slice(-(Number(process.env.TAIL) || 6)).join('\n  ');
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${file}: exit ${r.code}${r.timedOut ? ' (timed out)' : ''}${r.spawnError ? ` (${r.spawnError})` : ''} in ${Math.round(r.ms / 1000)} s\n  ${tail}\n`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
