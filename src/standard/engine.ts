import { copyFile, cp, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exec, type ExecResult } from '../util/exec.js';
import { privateDir } from '../util/private.js';
import { gradingTmp, withGradingTmp } from '../util/tmp.js';
import { allowDockerWork, dockerExecute, dockerWorkDir, JUDGE_TASK_DIR, type DockerIsolation, type DockerUsage } from './docker.js';
import { answerQuestion, parseParticipantResponse } from './scenarios.js';
import { STAGE_TURNS, STANDARD, type Request, type StageResources, type Suite, type Task, type Trial } from './types.js';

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
class InvalidManifest extends Error {}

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
const SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

async function entry(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Write an injected file into the checkout without following any link.
 * Every existing component must be a real directory and the target, if
 * present, a regular file; it is removed and created anew (O_EXCL). Returns
 * false when the participant left something else in the way.
 */
export async function writeInjection(checkout: string, file: string, content: string): Promise<boolean> {
  const parts = file.split('/');
  if (!parts.length || parts.some(part => !SEGMENT.test(part))) throw new InvalidManifest('Invalid injection path');
  if (!(await entry(checkout))?.isDirectory()) return false;
  let dir = checkout;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = await entry(dir);
    if (!stat) await mkdir(dir);
    else if (!stat.isDirectory()) return false;
  }
  const target = path.join(dir, parts.at(-1)!);
  const stat = await entry(target);
  if (stat && !stat.isFile()) return false;
  if (stat) await rm(target);
  await writeFile(target, content, { flag: 'wx', mode: 0o644 });
  return true;
}

type Invocation = { result: ExecResult; usage?: DockerUsage };

/**
 * One trial. Each recovery boundary is a clean process restart after a
 * successful stage, without in-memory context; every question is answered in
 * a fresh process too. Without `isolation` the participant and the judge run
 * as trusted host processes; with it each runs in its own container, and
 * nothing ever falls back to the host.
 */
export async function evaluateTrial(task: Task, repeat: number, root: string, command: string[], signal?: AbortSignal, isolation?: DockerIsolation): Promise<Trial> {
  signal?.throwIfAborted();
  if (!command[0]) throw new Error('A participant executable is required');
  let help = 0;
  let clarifications = 0;
  let elapsedMs = 0;
  const resources: StageResources[] = [];
  const finish = (outcome: Trial['outcome']): Trial => ({
    task: task.id, repeat, outcome, help, clarifications, elapsedMs, ...(isolation ? { resources: { stages: resources } } : {}),
  });
  let scratch: string | undefined;
  let grading: string | undefined;
  try {
    const canonical = await realpath(root);
    const source = path.resolve(canonical, task.id);
    const judge = path.join(source, 'grade.cjs');
    const base = path.join(source, 'base');
    if (path.dirname(source) !== canonical || await realpath(source) !== source || !(await lstat(judge)).isFile()) return finish('infra');
    const workDir = isolation ? dockerWorkDir : privateDir;
    scratch = await workDir('trial');
    const cwd = path.join(scratch, 'work');
    await snapshot(base, cwd);
    grading = await workDir('judge');
    const limit = task.timeoutSeconds * 1000;
    const answered = new Set<string>();

    const invoke = async (request: Request, session: string, timeoutMs: number): Promise<Invocation> => {
      const input = JSON.stringify(request) + '\n';
      if (isolation) {
        // HOME is a fresh tmpfs per container: Docker mode keeps no session state between invocations.
        const { result, resources: usage } = await dockerExecute(isolation, {
          role: 'participant', command, workspace: cwd, input, timeoutMs, signal, maxCapture: RESPONSE_LIMIT + 1,
        });
        return { result, usage };
      }
      return {
        result: await exec(command, {
          cwd, env: environment(cwd, session, session), signal, input, timeoutMs, maxCapture: RESPONSE_LIMIT + 1, track: true,
        }),
      };
    };

    for (const [index, issue] of task.stages.entries()) {
      const stage = index + 1;
      // After the first milestone restore one predeclared file, losing that edit.
      // Never follow or overwrite a participant-created link.
      if (index === 1 && task.track === 'recovery' && task.rollbackFile) {
        if (!SEGMENT.test(task.rollbackFile)) return finish('infra');
        const target = path.join(cwd, task.rollbackFile);
        if (!(await entry(target))?.isFile()) return finish('failed');
        await rm(target);
        await copyFile(path.join(base, task.rollbackFile), target);
      }
      // A changed world arrives before the stage's first invocation, never later.
      for (const injection of task.injections ?? []) {
        if (injection.stage === stage && !(await writeInjection(cwd, injection.file, injection.content))) return finish('failed');
      }
      if (isolation) await allowDockerWork(isolation, cwd);
      const session = path.join(scratch, task.track === 'recovery' ? 'cold-' + index : 'session');
      if (!isolation) await mkdir(session, { recursive: true });
      let reply: Request['reply'];
      for (let turn = 1; ; turn++) {
        if (turn > STAGE_TURNS) return finish('failed');
        // One deadline for every stage and every turn of the trial.
        const remainingMs = limit - elapsedMs;
        if (remainingMs <= 0) return finish('timeout');
        // Process state is reset at each invocation. The checkout carries prior edits forward.
        const request: Request = { version: STANDARD, task: task.id, stage, stages: task.stages.length, issue, remainingMs, ...(reply ? { reply } : {}) };
        const { result, usage } = await invoke(request, session, remainingMs);
        elapsedMs += result.ms;
        if (usage) resources.push({ stage, invocation: turn, ...usage });
        signal?.throwIfAborted();
        if (result.spawnError) return finish('infra');
        if (result.timedOut || elapsedMs > limit) return finish('timeout');
        if (usage?.oomKilled || usage?.pidsExhausted) return finish('failed');
        const response = result.code === 0 ? parseParticipantResponse(result.stdout) : undefined;
        if (!response) return finish('failed');
        if (response.status === 'done') break;
        // An answer exists only for a declared key at the declared stage, once. Anything else is a question nobody answers.
        const answer = answered.has(response.question) ? undefined : answerQuestion(task, stage, response.question);
        if (answer === undefined) help++;
        else {
          answered.add(response.question);
          clarifications++;
        }
        reply = { question: response.question, answer: answer ?? null };
      }
      if (!(await entry(cwd))?.isDirectory()) return finish('failed');
      // Keep every milestone. A late fix cannot retroactively satisfy an earlier hand-off.
      try {
        await snapshot(cwd, path.join(grading, String(stage)));
      } catch (error) {
        if (error instanceof InvalidTree || ['EACCES', 'ENOENT', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return finish('failed');
        throw error;
      }
    }
    // No hidden feedback, time signal or judge modifications reach the next stage.
    for (let stage = 1; stage <= task.stages.length; stage++) {
      const submitted = path.join(grading, String(stage));
      let result: ExecResult;
      if (isolation) {
        await allowDockerWork(isolation, submitted);
        result = (await dockerExecute(isolation, {
          role: 'judge', command: ['node', '-e', JUDGE, path.posix.join(JUDGE_TASK_DIR, 'grade.cjs'), String(stage)],
          workspace: submitted, task: source, timeoutMs: JUDGE_TIMEOUT_MS, signal, maxCapture: RESPONSE_LIMIT,
        })).result;
      } else {
        result = await withGradingTmp(() => exec([process.execPath, '-e', JUDGE, judge, String(stage)], {
          cwd: submitted, env: environment(submitted, gradingTmp()!, gradingTmp()!), timeoutMs: JUDGE_TIMEOUT_MS, signal, track: true, maxCapture: RESPONSE_LIMIT,
        }));
      }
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

/** Without isolation: trusted local executables only. Separate trees prevent accidental carryover, not hostile host access. */
export async function evaluate(suite: Suite, root: string, command: string[], signal?: AbortSignal, isolation?: DockerIsolation): Promise<Trial[]> {
  const trials: Trial[] = [];
  for (let repeat = 1; repeat <= suite.repeats; repeat++) {
    for (const task of suite.tasks) {
      trials.push(await evaluateTrial(task, repeat, root, command, signal, isolation));
    }
  }
  return trials;
}
