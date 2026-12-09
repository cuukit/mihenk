import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { exec } from '../../util/exec.js';

/*
 * Starting and stopping one attempt's Lonca, and nothing else: the person
 * runs their own Lonca on this machine. A process is signalled only when it
 * holds this attempt's own database open, or listens on this attempt's own
 * DevTools port with that port in its arguments and the app's binary as its
 * program. The tmux server is the profile's own (`lonca-<digest>`), never
 * the installed app's `lonca`.
 */

/** Lonca's name for a non-production profile (src/main/profile.ts `profileDigest`). */
export function profileDigest(configDir: string): string {
  return createHash('sha256').update(configDir).digest('hex').slice(0, 8);
}

export function tmuxSocketFor(configDir: string): string {
  const socket = `lonca-${profileDigest(configDir)}`;
  if (!/^lonca-[0-9a-f]{8}$/.test(socket)) throw new Error(`refusing tmux socket ${socket}`);
  return socket;
}

/** Where Lonca keeps an isolated profile's sockets and the leads' folders (src/main/config/pick.ts `orchestratorLayout`). */
export function orchestratorDirFor(configDir: string, tmp: string): string {
  return path.join(tmp, `lonca-orchestrator-${profileDigest(configDir)}`);
}

/** A TCP port nothing listens on now, on 127.0.0.1. */
export function freePort(exclude: ReadonlySet<number> = new Set()): Promise<number> {
  const once = () =>
    new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        s.close(() => resolve(port));
      });
    });
  return (async () => {
    for (let i = 0; i < 20; i++) {
      const p = await once();
      if (p > 0 && !exclude.has(p)) return p;
    }
    throw new Error('no free port');
  })();
}

/** Whether a port can be bound on 127.0.0.1 now. */
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** `count` free ports in a row from a random start in the dynamic range. */
export async function freePortRange(count: number, exclude: ReadonlySet<number> = new Set()): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const start = 41_000 + Math.floor(Math.random() * 18_000);
    let ok = true;
    for (let p = start; p < start + count && ok; p++) ok = !exclude.has(p) && (await portIsFree(p));
    if (ok) return start;
  }
  throw new Error(`no ${count} free ports in a row`);
}

/**
 * The pids `lsof -F pn` lists as holding exactly `file` (not `file-wal`, not
 * another profile's `lonca.db`).
 */
export function holdersOf(lsofOutput: string, file: string): number[] {
  const out = new Set<number>();
  let pid: number | null = null;
  for (const line of lsofOutput.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== null && Number.isInteger(pid) && pid > 0 && line.slice(1) === file) out.add(pid);
  }
  return [...out].sort((a, b) => a - b);
}

export type ProcInfo = { pid: number; args: string };

/**
 * Which processes stopping this attempt's Lonca may signal: those holding its
 * database; failing that (an app that never opened it), the one whose
 * arguments carry this attempt's DevTools port and whose program is the
 * app's binary. Never our own process.
 */
export function shutdownTargets(input: { dbHolders: number[]; debugListeners: ProcInfo[]; debugPort: number; appBinary: string; self?: number }): number[] {
  const self = input.self ?? process.pid;
  const db = input.dbHolders.filter((p) => p !== self && p > 1);
  if (db.length) return db;
  return input.debugListeners
    .filter((p) => p.pid !== self && p.pid > 1 && p.args.startsWith(input.appBinary) && p.args.includes(`--remote-debugging-port=${input.debugPort}`))
    .map((p) => p.pid);
}

const quiet = { cwd: '/', timeoutMs: 15_000 };

export async function dbHolders(dbFile: string): Promise<number[]> {
  const r = await exec(['lsof', '-F', 'pn', '--', dbFile], quiet);
  return holdersOf(r.stdout, dbFile);
}

export async function listeners(port: number): Promise<ProcInfo[]> {
  const r = await exec(['lsof', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], quiet);
  const out: ProcInfo[] = [];
  for (const pid of r.stdout.split('\n').map(Number).filter((p) => Number.isInteger(p) && p > 0)) {
    const a = await exec(['ps', '-p', String(pid), '-o', 'args='], quiet);
    if (a.code === 0) out.push({ pid, args: a.stdout.trim() });
  }
  return out;
}

export async function alive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export type StopReport = { signalled: number[]; killed: number[]; tmux: string; tmuxHadSessions: boolean; orchestratorDirRemoved: boolean };

/** Stop this attempt's Lonca, its tmux server and its orchestrator folder. */
export async function stopLonca(o: { configDir: string; dbFile: string; debugPort: number; appBinary: string; tmp: string; keep?: (orchestratorDir: string) => Promise<void> }): Promise<StopReport> {
  const targets = shutdownTargets({ dbHolders: await dbHolders(o.dbFile), debugListeners: await listeners(o.debugPort), debugPort: o.debugPort, appBinary: o.appBinary });
  const killed: number[] = [];
  for (const pid of targets) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // gone already
    }
  }
  const end = Date.now() + 20_000;
  while (Date.now() < end && (await Promise.all(targets.map(alive))).some(Boolean)) await sleep(250);
  for (const pid of targets) {
    if (!(await alive(pid))) continue;
    // Still ours? Only then a hard stop.
    const still = shutdownTargets({ dbHolders: await dbHolders(o.dbFile), debugListeners: await listeners(o.debugPort), debugPort: o.debugPort, appBinary: o.appBinary });
    if (still.includes(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
        killed.push(pid);
      } catch {
        // gone
      }
    }
  }
  const tmux = tmuxSocketFor(o.configDir);
  const had = await exec(['tmux', '-L', tmux, 'list-sessions'], quiet);
  await exec(['tmux', '-L', tmux, 'kill-server'], quiet);
  const orch = orchestratorDirFor(o.configDir, o.tmp);
  let removed = false;
  await o.keep?.(orch).catch(() => undefined);
  if (path.basename(orch).startsWith('lonca-orchestrator-') && path.basename(orch) !== 'lonca-orchestrator-') {
    await rm(orch, { recursive: true, force: true });
    removed = true;
  }
  return { signalled: targets, killed, tmux, tmuxHadSessions: had.code === 0 && had.stdout.trim() !== '', orchestratorDirRemoved: removed };
}
