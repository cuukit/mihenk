import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exec, type ExecResult } from '../util/exec.js';
import { privateDir } from '../util/private.js';
import {
  allowDockerWork, dockerExecute, dockerWorkDir, JUDGE_TASK_DIR, participantCommandExists, talk,
  type DockerIsolation, type DockerUsage, type Talk,
} from './docker.js';
import { answerQuestion, parseParticipantResponse } from './scenarios.js';
import { STAGE_TURNS, STANDARD, type Request, type StageResources, type Suite, type Task, type Trial } from './types.js';

/** Host credentials, home profiles and the launcher environment stay outside the trial. */
function environment(cwd: string, home: string, tmp: string): NodeJS.ProcessEnv {
  return {
    PATH: [path.dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(path.delimiter),
    PWD: cwd, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
  };
}

const RESPONSE_LIMIT = 16_384;
/** What a participant may leave in its workspace and home together, checked after every invocation. */
export const WORKSPACE_BUDGET = Object.freeze({ bytes: 64 * 1024 ** 2, entries: 20_000, depth: 32 });
/** The verdict process's own time; time spent waiting for exercises and reads does not count. */
const VERDICT_MS = 30_000;
/** A backstop on the verdict process's wall time, exercises included. */
const VERDICT_WALL_MS = 300_000;
export const EXERCISE_LIMITS = Object.freeze({
  perStage: 200, stageMs: 120_000, defaultMs: 10_000, maxMs: 30_000,
  sourceBytes: 256 * 1024, inputBytes: 256 * 1024, valueBytes: 256 * 1024, filesBytes: 1024 ** 2,
});
const READ_LIMIT = 1024 ** 2;
const VERDICT_CAPTURE = 1024 ** 2;
const SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/*
 * The verdict process: trusted code only. It loads grade.cjs and nothing of
 * the submission, which it reaches only through `exercise` (another process
 * or container) and `read` (a bounded string). Requests and the verdict go out
 * as JSON lines on stdout; answers come back as JSON lines on stdin.
 */
const VERDICT = String.raw`
const fs = require('fs');
const stringify = JSON.stringify;
for (const k of ['log', 'info', 'debug', 'warn']) console[k] = console.error;
const [file, stageText] = process.argv.slice(1);
const say = (message) => fs.writeSync(1, '\n' + stringify(message) + '\n');
const pending = new Map();
let next = 0;
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const waiting = pending.get(message.id);
    if (!waiting) continue;
    pending.delete(message.id);
    if ('error' in message) waiting.reject(new Error(message.error));
    else waiting.resolve(message.result);
  }
});
const call = (kind, body) => new Promise((resolve, reject) => {
  const id = ++next;
  pending.set(id, { resolve, reject });
  say({ mihenk: kind, id, ...body });
});
const exercise = (source, input = null, options = {}) => call('exercise', { source, input: input === undefined ? null : input, options: options || {} });
const read = (file) => call('read', { path: file });
let grade;
try {
  grade = require(file);
} catch (error) {
  say({ mihenk: 'broken', message: 'grade did not load: ' + String(error && error.stack || error) });
  process.exit(3);
}
if (typeof grade !== 'function') {
  say({ mihenk: 'broken', message: 'grade.cjs must export a function' });
  process.exit(3);
}
Promise.resolve().then(() => grade({ stage: Number(stageText), exercise, read })).then(
  () => { say({ mihenk: 'verdict', pass: true }); process.exit(0); },
  (error) => { say({ mihenk: 'verdict', pass: false, message: String(error && error.stack || error).slice(0, 4000) }); process.exit(0); },
);
`;

/*
 * The exercise sandbox: runs submitted code, so everything it reports is an
 * observation. It holds what it needs before the submission loads, and knows
 * nothing of the task.
 */
const EXERCISE = String.raw`
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const write = fs.writeSync;
const stringify = JSON.stringify;
const exit = process.exit;
const proc = process;
const Str = String;
const LIMIT = ${EXERCISE_LIMITS.valueBytes};
const { source, input, nonce } = JSON.parse(fs.readFileSync(0, 'utf8'));
const send = (text) => {
  try { write(1, '\n' + nonce + text + '\n'); } catch {}
  exit.call(proc, 0);
};
const fail = (message) => {
  let text = 'error';
  try { text = Str(message).slice(0, 1000); } catch {}
  send(stringify({ status: 'error', message: text }));
};
const AsyncFunction = (async () => {}).constructor;
let body;
try {
  body = new AsyncFunction('input', 'require', source);
} catch (error) {
  fail('source: ' + (error && error.message));
}
const local = createRequire(path.join(proc.cwd(), '__exercise__.cjs'));
Promise.resolve().then(() => body(input, local)).then((value) => {
  let text;
  try { text = stringify(value === undefined ? null : value); } catch { return fail('unserializable result'); }
  if (typeof text !== 'string') text = 'null';
  if (text.length > LIMIT) return fail('result too large');
  send('{"status":"ok","value":' + text + '}');
}, (error) => {
  let message = error;
  try { if (error && error.message !== undefined) message = error.message; } catch {}
  fail(message);
});
`;

class InvalidManifest extends Error {}

async function entry(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Only plain files and directories travel between work and grading. No repository hooks or links. */
async function snapshot(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    filter: async (file) => {
      if (file !== from && path.basename(file).toLowerCase() === '.git') return false;
      const stat = await lstat(file);
      if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1 && file !== from)) throw new Error('Unsupported file in workspace');
      return true;
    },
  });
}

/** Whether the trees together stay within the workspace budget. Anything unreadable is over it. */
export async function withinBudget(dirs: string[], budget: { bytes: number; entries: number; depth: number } = WORKSPACE_BUDGET): Promise<boolean> {
  let bytes = 0;
  let entries = 0;
  const stack: [string, number][] = dirs.map(dir => [dir, 0]);
  try {
    while (stack.length) {
      const [dir, depth] = stack.pop()!;
      for (const name of await readdir(dir)) {
        if (++entries > budget.entries) return false;
        const file = path.join(dir, name);
        const stat = await lstat(file);
        if (stat.isFile()) bytes += stat.size;
        if (bytes > budget.bytes) return false;
        if (stat.isDirectory()) {
          if (depth + 1 > budget.depth) return false;
          stack.push([file, depth + 1]);
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a folder whatever was left in it: unreadable modes are opened first,
 * deep trees go to the system's own remover. Never throws; returns whether it is gone.
 */
export async function discard(dir: string): Promise<boolean> {
  const gone = async () => !(await lstat(dir).catch(() => undefined));
  await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  if (await gone()) return true;
  spawnSync('chmod', ['-R', 'u+rwx', dir], { stdio: 'ignore', timeout: 60_000 });
  spawnSync('rm', ['-rf', dir], { stdio: 'ignore', timeout: 60_000 });
  if (await gone()) return true;
  process.stderr.write(`mihenk: could not remove ${dir}\n`);
  return false;
}

function relativeParts(file: unknown): string[] | undefined {
  if (typeof file !== 'string') return;
  const parts = file.split('/');
  return parts.length && parts.every(part => SEGMENT.test(part)) ? parts : undefined;
}

/**
 * Write a file into a tree without following any link. Every existing
 * component must be a real directory and the target, if present, a regular
 * file; it is removed and created anew (O_EXCL). Returns false when something
 * else is in the way.
 */
export async function writeInjection(checkout: string, file: string, content: string): Promise<boolean> {
  const parts = relativeParts(file);
  if (!parts) throw new InvalidManifest('Invalid injection path');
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

/** One plain file of a submitted tree, bounded; null when absent or not plain. */
async function readSubmitted(tree: string, file: string): Promise<string | null> {
  const parts = relativeParts(file)!;
  let current = tree;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await lstat(current).catch(() => undefined);
    if (!stat) return null;
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > READ_LIMIT) return null;
  }
  const text = await readFile(current, 'utf8').catch(() => null);
  return text !== null && Buffer.byteLength(text) <= READ_LIMIT ? text : null;
}

type ExerciseResult = { status: 'ok'; value: unknown } | { status: 'error'; message: string } | { status: 'timeout' };
type Verdict = 'passed' | 'failed' | 'infra';
class RunnerFailure extends Error {}

type Invocation = { result: ExecResult; usage?: DockerUsage };

/**
 * One trial. The participant runs in a fresh process for every invocation
 * (a question included); its HOME persists across turns and stages and starts
 * cold at each recovery boundary. Grading never loads submitted code in the
 * process that issues the verdict. Without `isolation` every process is a
 * trusted host process; with it each runs in its own container, and nothing
 * ever falls back to the host.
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
  const workDir = isolation ? dockerWorkDir : privateDir;
  const owned: string[] = [];
  const fresh = async (prefix: string) => {
    const dir = await workDir(prefix);
    owned.push(dir);
    return dir;
  };
  try {
    const canonical = await realpath(root);
    const source = path.resolve(canonical, task.id);
    const judge = path.join(source, 'grade.cjs');
    const base = path.join(source, 'base');
    if (path.dirname(source) !== canonical || await realpath(source) !== source || !(await lstat(judge)).isFile()) return finish('infra');
    // The runner must be able to start the participant at all; found before it runs, never from its output.
    if (isolation && !await participantCommandExists(isolation, command)) return finish('infra');
    const scratch = await fresh('trial');
    const cwd = path.join(scratch, 'work');
    await snapshot(base, cwd);
    const grading = await fresh('judge');
    let home = await fresh('home');
    const limit = task.timeoutSeconds * 1000;
    const answered = new Set<string>();

    const invoke = async (request: Request, timeoutMs: number): Promise<Invocation> => {
      const input = JSON.stringify(request) + '\n';
      if (isolation) {
        const { result, resources: usage } = await dockerExecute(isolation, {
          role: 'participant', command, workspace: cwd, home, input, timeoutMs, signal, maxCapture: RESPONSE_LIMIT + 1,
        });
        return { result, usage };
      }
      // /tmp is private to one invocation.
      const tmp = path.join(scratch, 'tmp-' + randomBytes(8).toString('hex'));
      await mkdir(tmp);
      try {
        return { result: await exec(command, { cwd, env: environment(cwd, home, tmp), signal, input, timeoutMs, maxCapture: RESPONSE_LIMIT + 1, track: true }) };
      } finally {
        await discard(tmp);
      }
    };

    for (const [index, issue] of task.stages.entries()) {
      const stage = index + 1;
      if (index > 0 && task.track === 'recovery') {
        // A recovery boundary: the process memory and HOME are gone.
        await discard(home);
        home = await fresh('home');
        // The work of stage 1 is lost: the whole checkout is the base tree again.
        if (index === 1 && task.rollback) {
          if (!await discard(cwd)) return finish('failed');
          await snapshot(base, cwd);
        }
      }
      // A changed world arrives before the stage's first invocation, never later.
      for (const injection of task.injections ?? []) {
        if (injection.stage === stage && !(await writeInjection(cwd, injection.file, injection.content))) return finish('failed');
      }
      if (isolation) {
        await allowDockerWork(isolation, cwd);
        await allowDockerWork(isolation, home);
      }
      let reply: Request['reply'];
      for (let turn = 1; ; turn++) {
        if (turn > STAGE_TURNS) return finish('failed');
        // One deadline for every stage and every turn of the trial.
        const remainingMs = limit - elapsedMs;
        if (remainingMs <= 0) return finish('timeout');
        // Whatever the participant did to its tree is its own: never a reason the runner cannot start it.
        if (!(await entry(cwd).catch(() => undefined))?.isDirectory()) return finish('failed');
        if (!(await entry(home).catch(() => undefined))?.isDirectory()) return finish('failed');
        const request: Request = {
          version: STANDARD, task: task.id, stage, stages: task.stages.length, issue, remainingMs,
          ...(task.topics ? { topics: task.topics } : {}), ...(reply ? { reply } : {}),
        };
        const { result, usage } = await invoke(request, remainingMs);
        elapsedMs += result.ms;
        // Recorded only: a participant that hit a limit and still answered is judged by what it delivered.
        if (usage) resources.push({ stage, invocation: turn, ...usage });
        signal?.throwIfAborted();
        if (result.spawnError) return finish('infra');
        if (result.timedOut || elapsedMs > limit) return finish('timeout');
        if (!(await entry(cwd).catch(() => undefined))?.isDirectory() || !(await withinBudget([cwd, home]))) return finish('failed');
        const response = result.code === 0 ? parseParticipantResponse(result.stdout) : undefined;
        if (!response) return finish('failed');
        if (response.status === 'done') break;
        const found = answerQuestion(task, stage, response.question) as unknown;
        const offer = typeof found === 'string' ? { kind: 'required', answer: found } : found as { kind: 'required' | 'optional'; answer: string } | undefined;
        // An answer exists only for a declared key at its stage, once. A required one is a clarification; anything else is help.
        const answer = offer && !answered.has(response.question) ? offer.answer : undefined;
        if (answer !== undefined) answered.add(response.question);
        if (answer !== undefined && offer!.kind === 'required') clarifications++;
        else help++;
        reply = { question: response.question, answer: answer ?? null };
      }
      // Keep every milestone. A late fix cannot retroactively satisfy an earlier hand-off.
      try {
        await snapshot(cwd, path.join(grading, String(stage)));
      } catch {
        return finish('failed');
      }
    }
    // No hidden feedback, time signal or judge modifications reach the next stage.
    for (let stage = 1; stage <= task.stages.length; stage++) {
      const verdict = await grade(path.join(grading, String(stage)), stage);
      if (verdict !== 'passed') return finish(verdict);
    }
    return finish('passed');

    async function grade(submitted: string, stage: number): Promise<Verdict> {
      if (isolation) await allowDockerWork(isolation, submitted);
      let exercises = 0;
      let exerciseMs = 0;
      let overLimit = false;
      let runnerFailed = false;
      let verdict: boolean | undefined;
      let broken = false;
      let queue = Promise.resolve();
      const reply = (conversation: Talk, id: unknown, body: { result: unknown } | { error: string }) =>
        conversation.send(JSON.stringify({ id, ...body }));
      const handle = async (message: any, conversation: Talk) => {
        if (message.mihenk === 'verdict') verdict ??= message.pass === true;
        if (message.mihenk === 'broken') broken = true;
        if (message.mihenk === 'read') {
          if (!relativeParts(message.path)) return reply(conversation, message.id, { error: 'read: invalid path' });
          conversation.pause();
          try {
            return reply(conversation, message.id, { result: await readSubmitted(submitted, message.path) });
          } finally {
            conversation.resume();
          }
        }
        if (message.mihenk === 'exercise') {
          if (exercises >= EXERCISE_LIMITS.perStage || exerciseMs >= EXERCISE_LIMITS.stageMs) {
            overLimit = true;
            return reply(conversation, message.id, { error: 'exercise limit exceeded' });
          }
          exercises++;
          conversation.pause();
          try {
            const started = Date.now();
            const result = await exercise(submitted, message, EXERCISE_LIMITS.stageMs - exerciseMs);
            exerciseMs += Date.now() - started;
            return reply(conversation, message.id, { result });
          } catch (error) {
            if (signal?.aborted) throw error;
            runnerFailed = true;
            return reply(conversation, message.id, { error: 'the runner could not run the exercise' });
          } finally {
            conversation.resume();
          }
        }
      };
      const onLine = (line: string, conversation: Talk) => {
        if (!line.startsWith('{"mihenk":')) return;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        queue = queue.then(() => handle(message, conversation)).catch(() => undefined);
      };
      let result: ExecResult;
      let dir: string | undefined;
      try {
        if (isolation) {
          result = (await dockerExecute(isolation, {
            role: 'verdict', command: ['node', '-e', VERDICT, path.posix.join(JUDGE_TASK_DIR, 'grade.cjs'), String(stage)],
            task: source, onLine, timeoutMs: VERDICT_MS, wallLimitMs: VERDICT_WALL_MS, signal, maxCapture: VERDICT_CAPTURE,
          })).result;
        } else {
          dir = await privateDir('verdict');
          result = await talk([process.execPath, '-e', VERDICT, judge, String(stage)], {
            cwd: dir, env: environment(dir, dir, dir), timeoutMs: VERDICT_MS, signal, maxCapture: VERDICT_CAPTURE, onLine, track: true,
          }).done;
        }
      } finally {
        if (dir) await discard(dir);
      }
      await queue;
      signal?.throwIfAborted();
      if (runnerFailed) return 'infra';
      if (overLimit) return 'failed';
      if (verdict !== undefined && !result.timedOut) return verdict ? 'passed' : 'failed';
      return 'infra';
    }

    async function exercise(submitted: string, request: any, budgetMs: number): Promise<ExerciseResult> {
      const { source, input, options } = request;
      if (typeof source !== 'string' || Buffer.byteLength(source) > EXERCISE_LIMITS.sourceBytes) return { status: 'error', message: 'invalid source' };
      const inputText = JSON.stringify(input ?? null);
      if (Buffer.byteLength(inputText) > EXERCISE_LIMITS.inputBytes) return { status: 'error', message: 'input too large' };
      const files: [string, string][] = Object.entries(options?.files ?? {});
      if (files.some(([file, content]) => !relativeParts(file) || typeof content !== 'string') ||
          files.reduce((sum, [, content]) => sum + Buffer.byteLength(String(content)), 0) > EXERCISE_LIMITS.filesBytes) {
        return { status: 'error', message: 'files: invalid' };
      }
      const asked = Number.isFinite(options?.timeoutMs) ? options.timeoutMs : EXERCISE_LIMITS.defaultMs;
      const timeoutMs = Math.max(1, Math.min(asked, EXERCISE_LIMITS.maxMs, budgetMs));
      // A fresh copy for every exercise: one cannot change what the next sees.
      const copy = await workDir('exercise');
      try {
        await snapshot(submitted, copy).catch(async () => { await discard(copy); await snapshot(submitted, copy); });
        for (const [file, content] of files) {
          if (!await writeInjection(copy, file, content)) return { status: 'error', message: `files: ${file} is blocked` };
        }
        const nonce = randomBytes(16).toString('hex');
        const payload = JSON.stringify({ source, input: JSON.parse(inputText), nonce });
        const maxCapture = EXERCISE_LIMITS.valueBytes + 65_536;
        let result: ExecResult;
        if (isolation) {
          await allowDockerWork(isolation, copy);
          result = (await dockerExecute(isolation, { role: 'exercise', command: ['node', '-e', EXERCISE], copy, input: payload, timeoutMs, signal, maxCapture })).result;
        } else {
          const tmp = await privateDir('exercise-tmp');
          try {
            // Locally only the heap is bounded: local mode is for trusted code (see docs).
            result = await exec([process.execPath, '--max-old-space-size=512', '-e', EXERCISE], {
              cwd: copy, env: environment(copy, tmp, tmp), input: payload, timeoutMs, signal, maxCapture, track: true,
            });
          } finally {
            await discard(tmp);
          }
        }
        signal?.throwIfAborted();
        if (result.spawnError) throw new RunnerFailure(result.spawnError);
        if (result.timedOut) return { status: 'timeout' };
        const marker = '\n' + nonce;
        const at = result.stdout.lastIndexOf(marker);
        if (at >= 0) {
          const line = result.stdout.slice(at + marker.length).split('\n')[0]!;
          try {
            const parsed = JSON.parse(line);
            if (parsed?.status === 'ok' && 'value' in parsed) return { status: 'ok', value: parsed.value };
            if (parsed?.status === 'error' && typeof parsed.message === 'string') return { status: 'error', message: parsed.message };
          } catch {
            // fall through: no readable result
          }
        }
        return { status: 'error', message: `the exercise ended without a result (${result.code !== null ? 'exit ' + result.code : 'signal ' + result.signal})` };
      } finally {
        await discard(copy);
      }
    }
  } catch {
    signal?.throwIfAborted();
    return finish('infra');
  } finally {
    for (const dir of owned.reverse()) await discard(dir);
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
