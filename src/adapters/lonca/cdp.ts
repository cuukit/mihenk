/*
 * Lonca's renderer over the Chrome DevTools Protocol: `window.lonca.invoke`
 * is the same bridge the window's own buttons use. The adapter uses it only
 * to turn on connected assistants and add its client, which the person
 * otherwise does in Settings.
 */

type Message = { result?: { result?: { value?: unknown }; exceptionDetails?: unknown }; error?: unknown };
type Pending = { resolve: (msg: Message) => void; reject: (why: Error) => void };

export type Renderer = {
  invoke<T = unknown>(op: string, input?: unknown): Promise<T>;
  close(): void;
};

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export async function waitForDevtools(port: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error(`Lonca's DevTools endpoint did not answer on port ${port} within ${Math.round(timeoutMs / 1000)} s`);
    await sleep(250);
  }
}

/** A call that gets no answer, or whose window goes away while it waits, fails: the caller's loop must go on to its own end. */
export async function connectRenderer(port: number, timeoutMs = 60_000, callMs = 60_000): Promise<Renderer> {
  const end = Date.now() + timeoutMs;
  let url: string | undefined;
  for (;;) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl?: string }[];
      url = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools:') && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
    } catch {
      // not yet
    }
    if (url) break;
    if (Date.now() > end) throw new Error("Lonca's window never appeared over DevTools");
    await sleep(250);
  }
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('DevTools socket failed')), { once: true });
  });
  let id = 0;
  const pending = new Map<number, Pending>();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number };
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!.resolve(msg as Message);
      pending.delete(msg.id);
    }
  });
  let gone: Error | null = null;
  const lose = () => {
    gone ??= new Error("Lonca's window went away: its DevTools socket closed");
    for (const p of pending.values()) p.reject(gone);
    pending.clear();
  };
  ws.addEventListener('close', lose);
  ws.addEventListener('error', lose);
  const evaluate = async (expression: string): Promise<unknown> => {
    if (gone) throw gone;
    const own = ++id;
    let timer: NodeJS.Timeout | undefined;
    const msg = await new Promise<Message>((resolve, reject) => {
      pending.set(own, { resolve, reject });
      timer = setTimeout(() => reject(new Error(`Lonca's window did not answer within ${Math.round(callMs / 1000)} s`)), callMs);
      ws.send(JSON.stringify({ id: own, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(own);
    });
    if (msg.error) throw new Error(`DevTools: ${JSON.stringify(msg.error).slice(0, 500)}`);
    if (msg.result?.exceptionDetails) throw new Error(`Lonca: ${JSON.stringify(msg.result.exceptionDetails).slice(0, 800)}`);
    return msg.result?.result?.value;
  };
  return {
    async invoke<T>(op: string, input: unknown = {}): Promise<T> {
      const until = Date.now() + timeoutMs;
      while (!(await evaluate('typeof window.lonca?.invoke === "function"'))) {
        if (Date.now() > until) throw new Error('window.lonca.invoke never appeared');
        await sleep(250);
      }
      // The bridge answers { ok: true, data } or { ok: false, error }.
      const r = (await evaluate(`window.lonca.invoke(${JSON.stringify(op)}, ${JSON.stringify(input)})`)) as { ok?: boolean; data?: unknown; error?: unknown } | null;
      if (r && typeof r === 'object' && r.ok === false) throw new Error(`Lonca refused ${op}: ${JSON.stringify(r.error ?? r).slice(0, 800)}`);
      return (r && typeof r === 'object' && 'ok' in r ? r.data : r) as T;
    },
    close: () => ws.close(),
  };
}
