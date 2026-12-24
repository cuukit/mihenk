import { graderEnv } from '../adapters/env.js';
import { sandboxed, type DeniedPlace, type Isolation } from '../adapters/sandbox.js';
import type { Fixture } from '../tasks/types.js';
import { exec } from '../util/exec.js';

/** How long an app may take to answer; after that the person finds that it does not open. */
export const APP_START_MS = 60_000;
const BUILD_MS = 5 * 60_000;

export type StartedApp = { stop(): Promise<void> };

/**
 * The fixture's app, started in `dir` on `port` for the person to look at. It
 * runs what the agent wrote, so it gets no credential and may not read what
 * the agent may not. Nor may it write where the work is (`keepOut`): a link
 * the agent left in its clone would carry what the person clicks into it. An
 * app that does not start is no error here: that it does not open is what the
 * person sees.
 */
export async function startApp(o: { fixture: Fixture; dir: string; port: number; isolation?: Isolation; keepOut?: DeniedPlace[]; signal: AbortSignal }): Promise<StartedApp> {
  const command = o.fixture.run?.command;
  if (!command) throw new Error(`fixture ${o.fixture.id} runs no app`);
  const env = { ...graderEnv(o.dir), PORT: String(o.port) };
  const wrap = async (argv: string[]) => (await sandboxed(argv, { denyRead: o.isolation?.denyRead ?? [], denyWrite: o.keepOut ?? [] }, [o.dir])).argv;
  // a person looks at what was written, not at an older build of it
  for (const b of o.fixture.build ?? []) {
    const r = await exec(await wrap(b), { cwd: o.dir, env, signal: o.signal, timeoutMs: BUILD_MS, track: true });
    if (r.code !== 0) break;
  }
  const ac = new AbortController();
  const stop = () => ac.abort();
  o.signal.addEventListener('abort', stop, { once: true });
  if (o.signal.aborted) stop();
  let over = false;
  const running = exec(await wrap(command), { cwd: o.dir, env, signal: ac.signal, track: true, settleAfterExitMs: 1_000 }).then(() => {
    over = true;
    o.signal.removeEventListener('abort', stop);
  });
  const until = Date.now() + APP_START_MS;
  while (!over && !o.signal.aborted && Date.now() < until) {
    if (await answers(o.port)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    stop: async () => {
      ac.abort();
      await running;
    },
  };
}

async function answers(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://localhost:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    await r.body?.cancel();
    return true;
  } catch {
    return false;
  }
}
