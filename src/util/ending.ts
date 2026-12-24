/*
 * What has to happen when Mihenk's own process ends before its `finally`
 * blocks run: a second Ctrl-C, or a signal nobody else handles. One place
 * holds the signal handlers, because each handler that finds itself alone
 * gives the signal its default meaning back: two of them would each take
 * the other for somebody who handles it, and the process would stay.
 */

export type Ending = {
  /** On every such signal, also one that somebody handles by stopping gracefully. */
  onSignal?: () => void;
  /** When the process ends: on `exit`, or on a signal that nobody else handles. Synchronous work only. */
  onEnd?: () => void;
  /** On `exit` alone. */
  onExit?: () => void;
};

const endings: Ending[] = [];
let hooked = false;

function handler(sig: NodeJS.Signals): void {
  for (const e of endings) e.onSignal?.();
  // Somebody else handles it: a graceful stop goes on, and `exit` comes later.
  if (process.listenerCount(sig) > 1) return;
  for (const e of endings) e.onEnd?.();
  process.removeListener(sig, handler);
  process.kill(process.pid, sig);
}

export function whenEnding(e: Ending): void {
  endings.push(e);
  if (hooked) return;
  hooked = true;
  process.on('exit', () => {
    for (const x of endings) x.onEnd?.();
    for (const x of endings) x.onExit?.();
  });
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  process.on('SIGHUP', handler);
}
