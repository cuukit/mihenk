import { spawn } from 'node:child_process';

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
};

const DEFAULT_CAPTURE = 4 * 1024 * 1024;

/** Kill a process group started with `detached: true`, then make sure. */
function killTree(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // already gone
  }
  const hard = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }, 5_000);
  hard.unref();
}

function tail(chunks: string, max: number): string {
  return chunks.length > max ? chunks.slice(chunks.length - max) : chunks;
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
    const finish = (r: Omit<ExecResult, 'stdout' | 'stderr' | 'timedOut' | 'aborted' | 'ms'>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (lineBuf && opts.onStdoutLine) opts.onStdoutLine(lineBuf);
      resolve({ ...r, stdout, stderr, timedOut, aborted, ms: Date.now() - started });
    };
    const onAbort = () => {
      aborted = true;
      if (child.pid) killTree(child.pid);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid) killTree(child.pid);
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
