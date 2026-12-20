import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exec, type ExecResult } from '../util/exec.js';
import { privateDir } from '../util/private.js';
import {
  allowDockerWork, DockerFailure, dockerExecute, dockerWorkDir, JUDGE_TASK_DIR, participantCommandExists, startGateway, talk,
  type DockerIsolation, type DockerUsage, type GatewaySession, type Talk,
} from './docker.js';
import { addMeters, EMPTY_METER } from './gateway.js';
import { answerQuestion, parseParticipantResponse } from './scenarios.js';
import { STAGE_TURNS, STANDARD, type GatewayMeter, type Request, type StageResources, type Suite, type Task, type Trial } from './types.js';

/** Host credentials, home profiles and the launcher environment stay outside the trial. */
function environment(cwd: string, home: string, tmp: string): NodeJS.ProcessEnv {
  return {
    PATH: [path.dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(path.delimiter),
    PWD: cwd, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
  };
}

const RESPONSE_LIMIT = 16_384;
/** How long a local process's pipes may stay open after it exits (a leftover child holding them). */
const SETTLE_MS = 500;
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
/** How deep an observation may nest before it reaches a grade. */
export const OBSERVATION_DEPTH = 64;
const MESSAGE_LIMIT = 1000;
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
 * nothing of the task. Everything lives in a closure: no top-level binding of
 * the harness is visible to a module the submission loads, and the payload
 * and input are dropped before `source` runs.
 *
 * The honest limit: code running in the same process can always find a way to
 * replace what the harness reports (its memory, its descriptors). That gains
 * nothing on its own: the expected values never enter the sandbox, so a forged
 * observation still has to be the right one, and the runner validates every
 * observation (size, depth, plain JSON) before a grade sees it.
 */
/** The exercise harness's source, exported for tests that run it in a container of their own. */
export const EXERCISE = String.raw`
'use strict';
(() => {
  const fs = require('fs');
  const path = require('path');
  const { createRequire } = require('module');
  const write = fs.writeSync;
  const stringify = JSON.stringify;
  const exit = process.exit;
  const proc = process;
  const Str = String;
  const LIMIT = ${EXERCISE_LIMITS.valueBytes};
  let payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const source = payload.source;
  const nonce = payload.nonce;
  let input = payload.input;
  payload = null;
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
    // A Function body's scope is the global one: it sees nothing of this closure.
    body = new AsyncFunction('input', 'require', source);
  } catch (error) {
    fail('source: ' + (error && error.message));
    return;
  }
  const local = createRequire(path.join(proc.cwd(), '__exercise__.cjs'));
  Promise.resolve().then(() => {
    const given = input;
    input = null;
    return body(given, local);
  }).then((value) => {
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
})();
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
/**
 * Copy a tree as plain directories and regular files, never following a link.
 * A participant's tree (`strict` false) may hold links, FIFOs, sockets or
 * devices, as ordinary tools leave them (linked bins, virtual environments):
 * they are simply not part of the copy, and a hard-linked file is copied by
 * its content. A task's base (`strict`) must hold only plain files: anything
 * else is the task's error. `.git` folders never travel.
 *
 * The filter's `lstat` and `cp`'s own copy are two steps: in local mode a
 * process that escaped the participant's invocation could swap an approved
 * entry for a link between them. The copy is swept afterwards, so whatever is
 * not a plain file or directory is removed (never followed). An escaped process
 * can still race the runner on the trees it can reach; in Docker mode no such
 * process exists on the host.
 */
async function snapshot(from: string, to: string, strict = false): Promise<void> {
  if (!(await lstat(from)).isDirectory()) throw new Error('Not a directory');
  await cp(from, to, {
    recursive: true,
    filter: async (file) => {
      if (file !== from && path.basename(file).toLowerCase() === '.git') return false;
      const stat = await lstat(file);
      if (stat.isDirectory() || (stat.isFile() && file !== from && (!strict || stat.nlink === 1))) return true;
      if (strict) throw new Error('Unsupported file in the task base');
      return false;
    },
  });
  faults.at?.('snapshot-copied', to);
  await sweep(to);
}

/** Remove every entry under `dir` that is not a plain file or directory, without following any. */
async function sweep(dir: string): Promise<void> {
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const name of await readdir(current)) {
      const file = path.join(current, name);
      const stat = await lstat(file);
      if (stat.isDirectory()) stack.push(file);
      else if (!stat.isFile()) await rm(file, { force: true });
    }
  }
}

/**
 * Fault points for tests: a function here may throw where a runner-side
 * operation could fail after the participant started, to show what the
 * outcome boundary makes of it. Empty outside tests.
 */
export const faults: { at?: (point: 'invocation' | 'rollback' | 'injection' | 'exercise-copy' | 'snapshot-copied', dir?: string) => void } = {};

type Budget = { bytes: number; entries: number; depth: number };

/** Owner rwx on a directory, owner rw on a file; never through a link (the entry is lstat'ed and links are left alone). */
async function openMode(file: string, stat: Awaited<ReturnType<typeof lstat>>): Promise<void> {
  const wanted = stat.isDirectory() ? 0o700 : stat.isFile() ? 0o600 : 0;
  if (wanted && (Number(stat.mode) & wanted) !== wanted) await chmod(file, (Number(stat.mode) & 0o7777) | wanted);
}

/**
 * Walk the trees within a budget; with `open`, first give the owner back what
 * the runner needs on every directory and file (a participant may have taken
 * it away). Links are never followed. Anything unreadable, or over the budget, is false.
 */
async function walk(dirs: string[], budget: Budget, open: boolean): Promise<boolean> {
  let bytes = 0;
  let entries = 0;
  const stack: [string, number][] = dirs.map(dir => [dir, 0]);
  try {
    for (const dir of dirs) {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) return false;
      if (open) await openMode(dir, stat);
    }
    while (stack.length) {
      const [dir, depth] = stack.pop()!;
      for (const name of await readdir(dir)) {
        if (++entries > budget.entries) return false;
        const file = path.join(dir, name);
        const stat = await lstat(file);
        if (open) await openMode(file, stat);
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

/** Whether the trees together stay within the workspace budget. Anything unreadable is over it. */
export function withinBudget(dirs: string[], budget: Budget = WORKSPACE_BUDGET): Promise<boolean> {
  return walk(dirs, budget, false);
}

/** Give the owner rwx/rw back on every entry of trees the runner made and is about to write, copy or remove. Links untouched. */
export function normalise(dirs: string[], budget: Budget = { bytes: Infinity, entries: Infinity, depth: Infinity }): Promise<boolean> {
  return walk(dirs, budget, true);
}

/** Owner bits on a folder of the runner's own, when it is still a real folder. Never throws. */
async function reclaim(dir: string, bits: number): Promise<void> {
  const stat = await lstat(dir).catch(() => undefined);
  if (stat?.isDirectory() && (Number(stat.mode) & bits) !== bits) await chmod(dir, (Number(stat.mode) & 0o7777) | bits).catch(() => undefined);
}

/**
 * Whether an observation may reach a grade: plain JSON values only (null,
 * booleans, finite numbers, strings, arrays, plain objects), nested at most
 * OBSERVATION_DEPTH deep and at most the value limit when serialised. Checked
 * without recursion, so a hostile depth cannot exhaust the runner's stack.
 */
export function validObservation(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  let seen = 0;
  while (stack.length) {
    const [item, depth] = stack.pop()!;
    if (++seen > EXERCISE_LIMITS.valueBytes) return false;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (typeof item !== 'object' || depth >= OBSERVATION_DEPTH) return false;
    if (Array.isArray(item)) {
      for (const element of item) stack.push([element, depth + 1]);
      continue;
    }
    const proto = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const key of Object.keys(item)) stack.push([(item as Record<string, unknown>)[key], depth + 1]);
  }
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= EXERCISE_LIMITS.valueBytes;
  } catch {
    return false;
  }
}

/** Run a system tool without blocking the event loop (other trials' pipes are read meanwhile). Never rejects. */
function system(cmd: string, args: string[], timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: 'ignore' });
    } catch {
      resolve();
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const end = () => { clearTimeout(timer); resolve(); };
    child.on('error', end);
    child.on('close', end);
  });
}

/**
 * Remove a folder whatever was left in it: unreadable modes are opened first,
 * deep trees go to the system's own remover. Never throws; returns whether it is gone.
 */
export async function discard(dir: string): Promise<boolean> {
  const gone = async () => !(await lstat(dir).catch(() => undefined));
  // The folder holding it must let the owner remove an entry.
  await reclaim(path.dirname(dir), 0o300);
  await reclaim(dir, 0o700);
  await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  if (await gone()) return true;
  await normalise([dir]).catch(() => false);
  await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  if (await gone()) return true;
  // Paths too long to name in one call: the system's tools work relative to each folder. -R never follows links.
  // An immutable flag (macOS `chflags uchg`) stops even the owner; the owner may clear it. -R never follows links.
  if (process.platform === 'darwin' || process.platform === 'freebsd') await system('chflags', ['-R', 'nouchg', dir]);
  await system('chmod', ['-R', 'u+rwx', dir]);
  await system('rm', ['-rf', dir]);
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
 * The outcome boundary, in one place. `infra` only before the participant's
 * first invocation has started (the runner could not set the trial up, or
 * could not start that first process or container), or when the Docker client
 * reports a failure of its own at any time. Anything that goes wrong after the
 * first invocation started is something the participant or its submission may
 * have caused, so it is `failed`.
 */
function boundary(error: unknown, started: boolean): Verdict {
  if (!started) return 'infra';
  if (error instanceof DockerFailure) return 'infra';
  return 'failed';
}

/**
 * One trial. The participant runs in a fresh process for every invocation
 * (a question included); its HOME persists across turns and stages and starts
 * cold at each recovery boundary. Grading never loads submitted code in the
 * process that issues the verdict. Without `isolation` every process is a
 * trusted host process; with it each runs in its own container, and nothing
 * ever falls back to the host. It never rejects, except with the abort reason.
 */
export async function evaluateTrial(task: Task, repeat: number, root: string, command: string[], signal?: AbortSignal, isolation?: DockerIsolation): Promise<Trial> {
  signal?.throwIfAborted();
  if (!command[0]) throw new Error('A participant executable is required');
  let help = 0;
  let clarifications = 0;
  let elapsedMs = 0;
  let started = false;
  const resources: StageResources[] = [];
  // Null until the gateway runs, and for good once a read fails: an unmeasured trial is never reported as zero.
  let meter: GatewayMeter | null = null;
  let meterLost = false;
  let meterStarted = false;
  let gateway: GatewaySession | undefined;
  const gatewayRecord = (): Pick<NonNullable<Trial['resources']>, 'gateway' | 'gatewayUnmeasured'> =>
    !meterStarted ? { gateway: null, gatewayUnmeasured: 'not-started' } : meterLost || !meter ? { gateway: null, gatewayUnmeasured: 'meter-unreadable' } : { gateway: meter };
  const finish = (outcome: Trial['outcome']): Trial => ({
    task: task.id, repeat, outcome, help, clarifications, elapsedMs,
    ...(isolation ? { resources: { stages: resources, ...(isolation.gateway ? gatewayRecord() : {}) } } : {}),
  });
  const workDir = isolation ? dockerWorkDir : privateDir;
  const owned: string[] = [];
  const fresh = async (prefix: string) => {
    const dir = await workDir(prefix);
    owned.push(dir);
    return dir;
  };
  // A local participant can reach the folders around its workspace: before the runner uses them, the owner gets its access back.
  const reclaimOwned = async () => {
    for (const dir of owned) {
      await reclaim(path.dirname(dir), 0o300);
      await reclaim(dir, 0o700);
    }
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
    await snapshot(base, cwd, true);
    const grading = await fresh('judge');
    let home = await fresh('home');
    const limit = task.timeoutSeconds * 1000;
    const answered = new Set<string>();

    const invoke = async (request: Request, timeoutMs: number): Promise<Invocation> => {
      const input = JSON.stringify(request) + '\n';
      if (isolation) {
        // Before the participant's first invocation: a gateway that cannot start is the runner's failure (infra).
        if (isolation.gateway && !gateway) {
          // Its own deadline outlasts every invocation and the runner's work between them.
          gateway = await startGateway(isolation, 2 * limit + 600_000, signal);
          meter = { ...EMPTY_METER, byStatus: {} };
          meterStarted = true;
        }
        // From here on the participant may run: whatever goes wrong may be its doing. Docker's own failures stay infra.
        started = true;
        const { result, resources: usage } = await dockerExecute(isolation, {
          role: 'participant', command, workspace: cwd, home, input, timeoutMs, signal, maxCapture: RESPONSE_LIMIT + 1,
          ...(gateway ? { gateway } : {}),
        });
        if (gateway && !meterLost) {
          const delta = await gateway.read();
          if (delta && meter) meter = addMeters(meter, delta);
          else meterLost = true;
        }
        return { result, usage };
      }
      // /tmp is private to one invocation.
      const tmp = path.join(scratch, 'tmp-' + randomBytes(8).toString('hex'));
      await mkdir(tmp);
      try {
        started = true;
        // A process the participant left behind may hold its output open: the invocation ends shortly after the participant
        // itself exits, and its process group and the descendants seen while it ran are killed (`track`). Local mode cannot
        // find a descendant that left the session before it was seen and outlived its parent: it keeps running, though
        // nothing waits for it. Isolated runs remove the whole container.
        const result = await exec(command, {
          cwd, env: environment(cwd, home, tmp), signal, input, timeoutMs, maxCapture: RESPONSE_LIMIT + 1, track: true, settleAfterExitMs: SETTLE_MS,
        });
        faults.at?.('invocation');
        return { result };
      } finally {
        await reclaimOwned();
        await discard(tmp);
      }
    };

    for (const [index, issue] of task.stages.entries()) {
      const stage = index + 1;
      await reclaimOwned();
      if (index > 0 && task.track === 'recovery') {
        // A recovery boundary: the process memory and HOME are gone.
        await discard(home);
        home = await fresh('home');
        // The work of stage 1 is lost: the whole checkout is the base tree again.
        if (index === 1 && task.rollback) {
          if (!await discard(cwd)) return finish('failed');
          faults.at?.('rollback');
          await snapshot(base, cwd, true);
        }
      }
      // A changed world arrives before the stage's first invocation, never later, into a tree the owner can write.
      for (const injection of task.injections ?? []) {
        if (injection.stage === stage) faults.at?.('injection');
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
        const first = !started;
        const { result, usage } = await invoke(request, remainingMs);
        elapsedMs += result.ms;
        // Recorded only: a participant that hit a limit and still answered is judged by what it delivered.
        if (usage) resources.push({ stage, invocation: turn, ...usage });
        signal?.throwIfAborted();
        if (result.spawnError) return finish(first ? 'infra' : 'failed');
        if (result.timedOut || elapsedMs > limit) return finish('timeout');
        await reclaimOwned();
        // Within the budget, and every entry open to the owner again for the runner's next write, copy or removal.
        if (!(await entry(cwd).catch(() => undefined))?.isDirectory() || !(await normalise([cwd, home], WORKSPACE_BUDGET))) return finish('failed');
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
      await snapshot(cwd, path.join(grading, String(stage)));
    }
    // The participant is done: nothing of the grading can reach the gateway, and it holds no resources while grading runs.
    await gateway?.close();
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
      // Whether the grade asked for anything of the submission: only then can the submission be why the verdict process died.
      let requested = false;
      let fault: unknown;
      let verdict: boolean | undefined;
      let queue = Promise.resolve();
      const reply = (conversation: Talk, id: unknown, body: { result: unknown } | { error: string }) => {
        let line: string;
        try {
          line = JSON.stringify({ id, ...body });
        } catch (error) {
          fault ??= error;
          line = JSON.stringify({ id, error: 'the runner could not complete the request' });
        }
        conversation.send(line);
      };
      const handle = async (message: any, conversation: Talk) => {
        if (message.mihenk === 'verdict') verdict ??= message.pass === true;
        if (message.mihenk !== 'read' && message.mihenk !== 'exercise') return;
        requested = true;
        if (message.mihenk === 'read' && !relativeParts(message.path)) return reply(conversation, message.id, { error: 'read: invalid path' });
        if (message.mihenk === 'exercise' && (exercises >= EXERCISE_LIMITS.perStage || exerciseMs >= EXERCISE_LIMITS.stageMs)) {
          overLimit = true;
          return reply(conversation, message.id, { error: 'exercise limit exceeded' });
        }
        conversation.pause();
        try {
          if (message.mihenk === 'read') return reply(conversation, message.id, { result: await readSubmitted(submitted, message.path) });
          exercises++;
          const started = Date.now();
          const result = await exercise(submitted, message, EXERCISE_LIMITS.stageMs - exerciseMs);
          exerciseMs += Date.now() - started;
          return reply(conversation, message.id, { result });
        } catch (error) {
          if (signal?.aborted) throw error;
          // Mapped at the boundary once the verdict process has ended; the grade hears only that the request failed.
          fault ??= error;
          return reply(conversation, message.id, { error: 'the runner could not complete the request' });
        } finally {
          conversation.resume();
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
        queue = queue.then(() => handle(message, conversation)).catch((error) => { fault ??= error; });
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
            cwd: dir, env: environment(dir, dir, dir), timeoutMs: VERDICT_MS, signal, maxCapture: VERDICT_CAPTURE, onLine, track: true, settleAfterExitMs: SETTLE_MS,
          }).done;
        }
      } finally {
        if (dir) await discard(dir);
      }
      await queue;
      signal?.throwIfAborted();
      if (fault !== undefined) throw fault;
      if (overLimit) return 'failed';
      if (verdict !== undefined && !result.timedOut) return verdict ? 'passed' : 'failed';
      // The verdict process could not start or load the grade, or ended before it saw anything of the submission: the runner's.
      if (result.spawnError || !requested) return 'infra';
      // It crashed, was killed or ran out of time after it saw an observation: the submission may have caused it.
      return 'failed';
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
        const copyOnce = async () => {
          faults.at?.('exercise-copy');
          await snapshot(submitted, copy);
        };
        // The graded tree's modes were given back after the last invocation, so the overlay below can write.
        await copyOnce().catch(async () => { await discard(copy); await copyOnce(); });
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
              cwd: copy, env: environment(copy, tmp, tmp), input: payload, timeoutMs, signal, maxCapture, track: true, settleAfterExitMs: SETTLE_MS,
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
          let parsed: any;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = undefined;
          }
          // Everything here came out of submitted code: only a valid observation reaches the grade.
          if (parsed?.status === 'ok' && Object.keys(parsed).length === 2 && 'value' in parsed) {
            return validObservation(parsed.value) ? { status: 'ok', value: parsed.value } : { status: 'error', message: 'invalid observation' };
          }
          if (parsed?.status === 'error' && Object.keys(parsed).length === 2 && typeof parsed.message === 'string') {
            return parsed.message.length <= MESSAGE_LIMIT ? { status: 'error', message: parsed.message } : { status: 'error', message: 'invalid observation' };
          }
          if (parsed !== undefined) return { status: 'error', message: 'invalid observation' };
        }
        return { status: 'error', message: `the exercise ended without a result (${result.code !== null ? 'exit ' + result.code : 'signal ' + result.signal})` };
      } finally {
        await discard(copy);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    return finish(boundary(error, started));
  } finally {
    await gateway?.close();
    await reclaimOwned().catch(() => undefined);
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
