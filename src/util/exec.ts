import { spawn, type ChildProcess } from 'node:child_process';
import { whenEnding } from './ending.js';
import { killTree, killTreesNow, ProcSet, reapLeftovers } from './procs.js';

export type ExecOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Kill the process tree after this many milliseconds. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  /** Called for every complete stdout line, in order. */
  onStdoutLine?: (line: string) => void;
  /** Keep at most this many bytes of each stream (the tail). */
  maxCapture?: number;
  /**
   * Walk the command's process tree every few seconds, so a timeout or an
   * abort also reaches processes that left its process group, and kill what
   * it left running when it ends. For tools and for tool-written code.
   */
  track?: boolean;
  /**
   * Resolve this many milliseconds after the command itself exits, even when
   * a process it left behind still holds its output pipes (which `close`
   * waits for, possibly forever); the pipes are then destroyed. Without it
   * the result waits for `close`, as it always has. Output still arriving
   * extends the wait, up to a hard cap (see `settleAfterExit`).
   */
  settleAfterExitMs?: number;
};

export type ExecResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  /** Spawning failed (command not found and the like). */
  spawnError?: string;
  ms: number;
  /** With `track`: processes still running when the command ended, which were killed. */
  leftovers?: number[];
};

const DEFAULT_CAPTURE = 4 * 1024 * 1024;

function tail(chunks: string, max: number): string {
  return chunks.length > max ? chunks.slice(chunks.length - max) : chunks;
}

/** How long, past the command's exit, output still arriving may hold the call open: at least this, or ten graces. */
const SETTLE_CAP_MS = 5_000;

/**
 * After the child exits, give its pipes `graceMs` to close, then call
 * `onSettle` (which destroys them) unless `close` came. Timers run before the
 * poll phase, so a loop blocked past the grace would fire the timer before the
 * last bytes were read: the check is deferred through the poll phase
 * (`setImmediate`), and output that arrived since the timer was set starts a
 * new grace from its last chunk. A leftover that keeps writing cannot hold the
 * call open past the cap. Returns a function that cancels the pending check.
 */
export function settleAfterExit(
  child: ChildProcess,
  graceMs: number,
  settled: () => boolean,
  onSettle: (code: number | null, signal: NodeJS.Signals | null) => void,
  capMs = Math.max(SETTLE_CAP_MS, 10 * graceMs),
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let immediate: NodeJS.Immediate | undefined;
  let lastData = 0;
  let armedAt = 0;
  const seen = () => { lastData = Date.now(); };
  child.stdout?.on('data', seen);
  child.stderr?.on('data', seen);
  child.on('exit', (code, signal) => {
    const exitedAt = Date.now();
    const arm = (delay: number) => {
      armedAt = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        immediate = setImmediate(() => {
          immediate = undefined;
          if (settled()) return;
          const now = Date.now();
          if (lastData >= armedAt && now - exitedAt < capMs) {
            arm(Math.max(1, Math.min(lastData + graceMs - now, exitedAt + capMs - now)));
            return;
          }
          onSettle(code, signal);
        });
      }, delay);
    };
    arm(graceMs);
  });
  return () => {
    if (timer) clearTimeout(timer);
    if (immediate) clearImmediate(immediate);
  };
}

/**
 * The commands running now. Each has a process group of its own, so a Ctrl-C
 * or a signal that ends Mihenk does not reach it: an app under grading would
 * stay, holding its port and the machine.
 */
const running = new Map<number, ProcSet>();
let hooked = false;

function remember(pid: number, tracked: ProcSet): void {
  if (!hooked) {
    hooked = true;
    whenEnding({ onEnd: () => killTreesNow([...running]) });
  }
  running.set(pid, tracked);
}

/**
 * Run an argv command without a shell. The child gets its own process group so
 * a timeout or an abort takes down everything it started, not just the parent.
 */
export function exec(argv: string[], opts: ExecOptions): Promise<ExecResult> {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error('exec: empty command');
  const max = opts.maxCapture ?? DEFAULT_CAPTURE;
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let timedOut = false;
    let aborted = opts.signal?.aborted ?? false;
    let settled = false;
    if (aborted) {
      resolve({ code: null, signal: null, stdout, stderr, timedOut, aborted, ms: 0 });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      // a binary for another CPU, for one, fails synchronously
      resolve({ code: null, signal: null, stdout, stderr, timedOut, aborted, spawnError: (err as Error).message, ms: 0 });
      return;
    }
    const tracked = new ProcSet();
    if (child.pid) remember(child.pid, tracked);
    const poll = opts.track && child.pid ? setInterval(() => tracked.snapshot(child.pid!), 2_000) : undefined;
    poll?.unref();
    let cancelSettle: (() => void) | undefined;
    const finish = (r: Omit<ExecResult, 'stdout' | 'stderr' | 'timedOut' | 'aborted' | 'ms'>) => {
      if (settled) return;
      settled = true;
      if (child.pid) running.delete(child.pid);
      if (timer) clearTimeout(timer);
      cancelSettle?.();
      if (poll) clearInterval(poll);
      if (opts.track && child.pid) {
        const left = reapLeftovers(child.pid, tracked);
        if (left.length) r = { ...r, leftovers: left };
      }
      opts.signal?.removeEventListener('abort', onAbort);
      if (lineBuf && opts.onStdoutLine) opts.onStdoutLine(lineBuf);
      resolve({ ...r, stdout, stderr, timedOut, aborted, ms: Date.now() - started });
    };
    const onAbort = () => {
      aborted = true;
      if (child.pid) killTree(child.pid, tracked);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid) killTree(child.pid, tracked);
        }, opts.timeoutMs)
      : undefined;
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      stdout = tail(stdout + d, max);
      if (opts.onStdoutLine) {
        lineBuf += d;
        let i: number;
        while ((i = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, i);
          lineBuf = lineBuf.slice(i + 1);
          opts.onStdoutLine(line);
        }
      }
    });
    child.stderr!.on('data', (d: string) => {
      stderr = tail(stderr + d, max);
    });
    child.on('error', (err) => finish({ code: null, signal: null, spawnError: err.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
    if (opts.settleAfterExitMs !== undefined) {
      cancelSettle = settleAfterExit(child, opts.settleAfterExitMs, () => settled, (code, signal) => {
        // Whatever still holds the pipes is not the command: stop listening to it.
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish({ code, signal });
      });
    }
    child.stdin!.on('error', () => {
      // the child may exit before reading its input
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();
  });
}

/** Run and throw with the output when the command does not exit 0. */
export async function execOk(argv: string[], opts: ExecOptions): Promise<ExecResult> {
  const r = await exec(argv, opts);
  if (r.code !== 0) {
    const why = r.spawnError ?? (r.timedOut ? 'timed out' : r.aborted ? 'aborted' : `exit ${r.code ?? r.signal}`);
    throw new Error(`${argv.join(' ')} failed (${why}) in ${opts.cwd}\n${r.stderr || r.stdout}`.trim());
  }
  return r;
}

export function describeExit(r: ExecResult): string {
  if (r.spawnError) return `could not start: ${r.spawnError}`;
  if (r.timedOut) return 'timed out';
  if (r.aborted) return 'aborted';
  return r.code !== null ? `exit ${r.code}` : `killed by ${r.signal}`;
}
