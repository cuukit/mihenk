import { copyFile, cp, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { exec } from '../util/exec.js';
import { privateDir } from '../util/private.js';
import { STANDARD, type Request, type Suite, type Task, type Trial } from './types.js';
import { gradingTmp, withGradingTmp } from '../util/tmp.js';

/** Host credentials, home profiles and the launcher environment stay outside the trial. */
function environment(cwd: string, home: string, tmp: string): NodeJS.ProcessEnv {
  return {
    PATH: [path.dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(path.delimiter),
    PWD: cwd, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
  };
}

// A successful judge must finish loading and resolve its exported promise.
// An early process.exit(0) or an unresolved promise cannot certify success.
const JUDGE = String.raw`
  const write = require('node:fs').writeSync;
  Promise.resolve(require(process.argv[1])).then(() => write(1, '\nMIHENK_COMPLETE\n'));
`;

class InvalidTree extends Error {}

/** Only the delivered files travel between work and grading. No repository hooks or links. */
async function snapshot(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    filter: async (file) => {
      if (file !== from && path.basename(file).toLowerCase() === '.git') return false;
      const stat = await lstat(file);
      if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1 && file !== from)) throw new InvalidTree('Unsupported file in workspace');
      return true;
    },
  });
}

const RESPONSE_LIMIT = 16_384;
const JUDGE_TIMEOUT_MS = 30_000;

function reportedHelp(stdout: string): number | undefined {
  // exec retains only a tail. Never parse a truncated stream as a successful answer.
  if (Buffer.byteLength(stdout) > RESPONSE_LIMIT) return;
  try {
    const result = JSON.parse(stdout);
    if (Number.isSafeInteger(result?.help) && result.help >= 0) return result.help;
  } catch {
    // The participant did not return the protocol response.
  }
}

/** Each recovery boundary is a clean process restart after a successful stage, without in-memory context. */
export async function evaluateTrial(task: Task, repeat: number, root: string, command: string[], signal?: AbortSignal): Promise<Trial> {
  signal?.throwIfAborted();
  if (!command[0]) throw new Error('A participant executable is required');
  let help = 0;
  let elapsedMs = 0;
  const finish = (outcome: Trial['outcome']): Trial => ({ task: task.id, repeat, outcome, help, elapsedMs });
  let scratch: string | undefined;
  let grading: string | undefined;
  try {
    const canonical = await realpath(root);
    const source = path.resolve(canonical, task.id);
    const judge = path.join(source, 'grade.cjs');
    const base = path.join(source, 'base');
    if (path.dirname(source) !== canonical || await realpath(source) !== source || !(await lstat(judge)).isFile()) return finish('infra');
    scratch = await privateDir('trial');
    const cwd = path.join(scratch, 'work');
    await snapshot(base, cwd);
    grading = await privateDir('judge');
    const limit = task.timeoutSeconds * 1000;
    for (const [index, issue] of task.stages.entries()) {
      // After the first milestone restore one predeclared file, losing that edit.
      // Never follow or overwrite a participant-created link.
      if (index === 1 && task.track === 'recovery' && task.rollbackFile) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(task.rollbackFile)) return finish('infra');
        const target = path.join(cwd, task.rollbackFile);
        if (!(await lstat(target).catch(() => undefined))?.isFile()) return finish('failed');
        await rm(target);
        await copyFile(path.join(base, task.rollbackFile), target);
      }
      const session = path.join(scratch, task.track === 'recovery' ? 'cold-' + index : 'session');
      await mkdir(session, { recursive: true });
      const env = environment(cwd, session, session);
      const remainingMs = limit - elapsedMs;
      if (remainingMs <= 0) return finish('timeout');
      // Process state is reset at each boundary. The checkout carries prior edits forward.
      const request: Request = { version: STANDARD, task: task.id, stage: index + 1, stages: task.stages.length, issue, remainingMs };
      const result = await exec(command, {
        cwd, env, signal, input: JSON.stringify(request) + '\n', timeoutMs: remainingMs,
        maxCapture: RESPONSE_LIMIT + 1, track: true,
      });
      elapsedMs += result.ms;
      signal?.throwIfAborted();
      if (result.spawnError) return finish('infra');
      if (result.timedOut || elapsedMs > limit) return finish('timeout');
      const count = reportedHelp(result.stdout);
      if (result.code !== 0 || count === undefined || !Number.isSafeInteger(help + count)) return finish('failed');
      help += count;
      if (!(await lstat(cwd).catch(() => undefined))?.isDirectory()) return finish('failed');
      // Keep every milestone. A late fix cannot retroactively satisfy an earlier hand-off.
      try {
        await snapshot(cwd, path.join(grading, String(index + 1)));
      } catch (error) {
        if (error instanceof InvalidTree || ['EACCES', 'ENOENT', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return finish('failed');
        throw error;
      }
    }
    // No hidden feedback, time signal or judge modifications reach the next stage.
    for (let stage = 1; stage <= task.stages.length; stage++) {
      const submitted = path.join(grading, String(stage));
      const result = await withGradingTmp(() => exec([process.execPath, '-e', JUDGE, judge, String(stage)], {
        cwd: submitted, env: environment(submitted, gradingTmp()!, gradingTmp()!), timeoutMs: JUDGE_TIMEOUT_MS, signal, track: true, maxCapture: RESPONSE_LIMIT,
      }));
      signal?.throwIfAborted();
      if (result.timedOut || result.spawnError) return finish('infra');
      if (result.code === 1 || (result.code === 0 && !result.stdout.endsWith('\nMIHENK_COMPLETE\n'))) return finish('failed');
      if (result.code !== 0) return finish('infra');
    }
    return finish('passed');
  } catch {
    signal?.throwIfAborted();
    return finish('infra');
  } finally {
    for (const dir of [scratch, grading]) if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** Trusted local executables only. Separate trees prevent accidental carryover, not hostile host access. */
export async function evaluate(suite: Suite, root: string, command: string[], signal?: AbortSignal): Promise<Trial[]> {
  const trials: Trial[] = [];
  for (let repeat = 1; repeat <= suite.repeats; repeat++) {
    for (const task of suite.tasks) {
      trials.push(await evaluateTrial(task, repeat, root, command, signal));
    }
  }
  return trials;
}
