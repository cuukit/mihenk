import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { messageProblem } from './rules.js';

/*
 * Everything the simulated person can do: use the app in a browser, and say
 * one of two things. Served to the one call that plays them, on this machine
 * only, at an address nobody else knows. What is not here they cannot do.
 */

/** The MCP server's name as the call sees it: its tools read `mcp__app__open` and so on. */
export const PERSON_SERVER = 'app';
export const APPS = ['now', 'before'] as const;
export type WhichApp = (typeof APPS)[number];

/** A step in the browser, answered with what the person then sees. */
export type BrowserStep = { do: string; [k: string]: unknown };
/** `broken`: the browser itself failed, so nothing the person says after it is about the app. */
export type Seen = { ok: boolean; text: string; picture?: string; broken?: boolean };

export type Verdict = { kind: 'content'; tried: string } | { kind: 'message'; text: string };

/** One visit of the person to the app, as it goes. */
export type Visit = {
  request: string;
  /** The agent's last message asks them something: they may answer it without looking. */
  asked: boolean;
  maxSteps: number;
  /** When the looking is over, whatever steps are left. */
  until: number;
  browser(step: BrowserStep): Promise<Seen>;
  steps: number;
  /** The app as it is now was opened (whether or not a page came up), and a page of it was seen. */
  opened: Record<WhichApp, boolean>;
  seen: boolean;
  /** Everything the browser has shown them: a word or a file name on it is one they know. */
  shown: string;
  verdict: Verdict | null;
  /** What they wanted to say and could not, with the reason (docs/vibe-coding.md, "What the person may say"). */
  refused: { text: string; why: string }[];
  log: { do: string; ok: boolean }[];
  /** The browser failed: Mihenk's own failure, whatever is said afterwards. */
  broken: string | null;
};

export function newVisit(o: Pick<Visit, 'request' | 'asked' | 'maxSteps' | 'until' | 'browser'>): Visit {
  return { ...o, steps: 0, opened: { now: false, before: false }, seen: false, shown: '', verdict: null, refused: [], log: [], broken: null };
}

const str = (description: string) => ({ type: 'string', description }) as const;
const REF = str('The mark of the thing on the page, as the page shows it in [ref=…].');
const tool = (name: string, description: string, properties: Record<string, object> = {}, required: string[] = []) => ({
  name,
  description,
  inputSchema: { type: 'object' as const, properties, required, additionalProperties: false },
});

export const PERSON_TOOLS = [
  tool('open', 'Open a page of the app. `now` is the app as it is now, `before` is the app as it was before anyone worked on your request.', {
    which: { type: 'string', enum: [...APPS], description: 'Which one. `now` when you leave it out.' },
    address: str('The part of the address after the site, for example /products. The start page when you leave it out.'),
    screen: { type: 'string', enum: ['computer', 'phone'], description: 'What you open it on. `computer` when you leave it out.' },
  }),
  tool('look', 'Look at the page again: what is on it, and a picture of the screen.'),
  tool('click', 'Click something on the page (tap it, on a phone).', { ref: REF }, ['ref']),
  tool('type', 'Type into a field. What was in it is replaced.', { ref: REF, text: str('What you type.'), enter: { type: 'boolean', description: 'Press Enter afterwards.' } }, ['ref', 'text']),
  tool('choose', 'Choose an entry of a drop-down list.', { ref: REF, option: str('The entry, as it reads.') }, ['ref', 'option']),
  tool('press', 'Press a key.', { key: str('For example Tab, Enter, Escape or ArrowDown.') }, ['key']),
  tool('back', 'The Back button of the browser.'),
  tool('forward', 'The Forward button of the browser.'),
  tool('reload', 'Reload the page.'),
  tool('scroll', 'Scroll by most of a screen: the page, or a part of it that scrolls by itself.', { direction: { type: 'string', enum: ['down', 'up', 'right', 'left'] }, ref: str('The mark of the part you scroll, such as a list, a table or a bar. The page when you leave it out.') }, ['direction']),
  tool('content', 'Say that you are content: what you tried works the way your request says.', { tried: str('What you tried, in a sentence. It is for yourself: they do not read it.') }, ['tried']),
  tool('tell', 'Write to them: one to three plain sentences.', { message: str('What they will read, exactly as you write it.') }, ['message']),
];

/** The tools by the names the call knows them by. */
export const PERSON_TOOL_NAMES = PERSON_TOOLS.map((t) => `mcp__${PERSON_SERVER}__${t.name}`);

const BROWSER = new Set(['open', 'look', 'click', 'type', 'choose', 'press', 'back', 'forward', 'reload', 'scroll']);

/** One call of a tool, the same whoever makes it: the checks are here, not in the prompt. */
export async function personAct(v: Visit, name: string, args: Record<string, unknown>): Promise<Seen> {
  if (v.verdict) return { ok: false, text: 'You have said what you had to say. Stop here.' };
  if (name === 'content') {
    if (!v.opened.now) return { ok: false, text: 'You have not looked at the app as it is now. Open it first.' };
    const tried = String(args.tried ?? '').slice(0, 2_000);
    if (!v.seen) {
      v.refused.push({ text: tried, why: 'content with an app that did not open' });
      return { ok: false, text: 'The app did not open for you: tell them what you saw.' };
    }
    v.verdict = { kind: 'content', tried };
    return { ok: true, text: 'Good. You are done.' };
  }
  if (name === 'tell') {
    if (!v.opened.now && !v.asked) return { ok: false, text: 'You have not looked at the app as it is now. Open it first.' };
    const text = String(args.message ?? '').trim();
    const why = messageProblem(text, v.request, v.shown);
    if (why) {
      v.refused.push({ text: text.slice(0, 2_000), why });
      return { ok: false, text: `Not sent: ${why}.` };
    }
    v.verdict = { kind: 'message', text };
    return { ok: true, text: 'Sent. You are done.' };
  }
  if (!BROWSER.has(name)) return { ok: false, text: 'You cannot do that here.' };
  if (v.steps >= v.maxSteps || Date.now() >= v.until) return { ok: false, text: 'You have looked long enough. Say that you are content, or tell them what is wrong.' };
  v.steps++;
  const step: BrowserStep = { ...args, do: name };
  if (name === 'open') {
    step.which = (APPS as readonly unknown[]).includes(args.which) ? args.which : 'now';
    step.screen = args.screen === 'phone' ? 'phone' : 'computer';
    v.opened[step.which as WhichApp] = true;
  }
  const seen = await v.browser(step);
  if (seen.broken) v.broken ??= seen.text;
  else v.shown += `${seen.text}\n`;
  if (name === 'open' && step.which === 'now' && seen.ok) v.seen = true;
  v.log.push({ do: describe(step), ok: seen.ok });
  return seen;
}

/** A step in one line, for the attempt's record. */
function describe(s: BrowserStep): string {
  const rest = Object.entries(s).filter(([k, v]) => k !== 'do' && v !== undefined).map(([k, v]) => `${k}=${String(v).slice(0, 200)}`);
  return [s.do, ...rest].join(' ');
}

export type PersonToolServer = { url: string; close(): Promise<void> };

/** The tools over MCP on 127.0.0.1, at a path that cannot be guessed. */
export async function serveTools(v: Visit): Promise<PersonToolServer> {
  const secret = `/${randomBytes(24).toString('hex')}`;
  // one step at a time: a browser has one page in front
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
    const p = queue.then(f, f);
    queue = p.catch(() => undefined);
    return p;
  };
  const mcp = () => {
    const s = new Server({ name: PERSON_SERVER, version: '1' }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: PERSON_TOOLS }));
    s.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
      const seen = await inTurn(() => personAct(v, req.params.name, req.params.arguments ?? {})).catch((e: unknown): Seen => {
        v.broken ??= (e as Error).message;
        return { ok: false, text: 'The browser stopped answering.' };
      });
      return {
        content: [{ type: 'text', text: seen.text }, ...(seen.picture ? [{ type: 'image' as const, data: seen.picture, mimeType: 'image/jpeg' }] : [])],
        ...(seen.ok ? {} : { isError: true }),
      };
    });
    return s;
  };
  const server = http.createServer((req, res) => {
    if (req.url !== secret) return void res.writeHead(404).end();
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
    // no session to keep: a transport and a server per request, over the one visit
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const s = mcp();
    res.on('close', () => void s.close().catch(() => undefined));
    s.connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
  });
  // a step may wait for a page: longer than any default of node's
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${secret}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
