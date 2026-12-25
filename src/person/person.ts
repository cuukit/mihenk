import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { asksQuestion, providerFailure, StreamParser } from '../adapters/claude-code/stream.js';
import { cleanEnv } from '../adapters/env.js';
import { forgetHistory, forgetProjectDirs, forgetTrust } from '../adapters/lonca/forget.js';
import { claudeProfile, withRealpaths } from '../adapters/lonca/paths.js';
import { freePort, portIsFree } from '../adapters/lonca/proc.js';
import { attemptProjectDirs } from '../adapters/lonca/transcripts.js';
import { ISOLATION_ENV, ISOLATION_FLAGS } from '../adapters/profile.js';
import { sandboxed, type Isolation, type SandboxReport } from '../adapters/sandbox.js';
import type { ModelUsage, PersonAct } from '../adapters/types.js';
import { addUsage } from '../models/prices.js';
import type { Effort } from '../models/settings.js';
import type { Fixture } from '../tasks/types.js';
import { exec } from '../util/exec.js';
import { cloneDir, removeTree } from '../util/fs.js';
import { privateDir } from '../util/private.js';
import { startApp, type StartedApp } from './app.js';
import { PersonBrowser } from './browser.js';
import { lookPrompt, LOOK_LIMITS, MESSAGE_RULES, PERSON_MESSAGE_LIMIT, PERSON_MODEL, PERSON_RULES, readPersonPrompts, REPLY_MAX_CHARS, requestText, SPEAK_MINUTES, type LookKind } from './rules.js';
import { newVisit, PERSON_SERVER, PERSON_TOOL_NAMES, PERSON_TOOLS, serveTools, type Verdict, type Visit, type WhichApp } from './tools.js';

/*
 * The simulated person of the vibe coding arm (docs/vibe-coding.md): one model
 * call per look, in an empty folder, with a browser and nothing else. What it
 * may reach is decided here, by what the call is started with; the prompt only
 * says who it is.
 */

/** One time the person was asked to look. */
export type LookLog = {
  n: number;
  /** `card`: no look, an answer to a question card (card.ts). */
  kind: LookKind | 'card';
  /** The issue's key, or `main` for the look at the whole app. */
  about: string;
  /** They opened the app as it is now; an answer to a question can come without. */
  looked: boolean;
  /** `refused`: everything they wrote was refused, and they wrote nothing else. */
  verdict: Answer['kind'];
  /** What they sent, what they tried when they were content, or the last thing that was refused. */
  text: string;
  /** False: the message was written after the last one they may send, and never reached the agent. */
  sent?: boolean;
  steps: string[];
  /** The words of the card they answered: what a person has to read. */
  cardWords?: number;
  refused: { text: string; why: string }[];
  ms: number;
  /** Calls it took: a call that failed is made once more. */
  tries: number;
  /** An answer to a card: the last call that failed, and how. */
  failed?: string;
};

/** What a look comes to: one of the two things they can say, or that nothing they wrote could be sent. */
export type Answer = Verdict | { kind: 'refused'; text: string; why: string };

/** What the person cost and did, kept apart from the tool in every record. */
export type PersonReport = {
  /** `cards`: the person who answers Lonca's question cards and never looks at the app (card.ts); absent, the one in a vibe coding session. */
  at?: 'cards';
  rules: number;
  /** Over everything frozen about the person (personHash). */
  hash: string;
  model: string;
  effort: Effort;
  /** The most messages they may send per issue. */
  limit: number;
  messages: number;
  looks: number;
  usage: ModelUsage[];
  /** How long the looks took: outside the tool's time and its budget. */
  ms: number;
  log: LookLog[];
  /** How the talk about each issue ended (and about the whole app, `main`), in order. */
  ends: { about: string; content: boolean; stop: string }[];
  /** What the call was kept from reading. */
  sandbox: SandboxReport;
};

/** Everything about the person that is frozen, the prompt files and what their tools say included: recorded with every attempt and pinned by a test. */
export async function personHash(): Promise<string> {
  const frozen = { rules: PERSON_RULES, model: PERSON_MODEL, limit: PERSON_MESSAGE_LIMIT, look: LOOK_LIMITS, speak: SPEAK_MINUTES, message: MESSAGE_RULES, reply: REPLY_MAX_CHARS, prompts: await readPersonPrompts(), tools: PERSON_TOOLS };
  return createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
}

/** The person's call or browser failed twice: Mihenk's own failure, never the tool's. */
export class PersonFailed extends Error {}

export type PersonOptions = {
  fixture: Fixture;
  /** The attempt's clone, still at the base commit when `create` is called. */
  repoDir: string;
  /** The attempt's own port, when the runner gave it one. */
  port?: number;
  isolation?: Isolation;
  /** The attempt's folders: the work, its history and the agent's files, which the person may not read. */
  hidden: string[];
  bin: string;
  env?: Record<string, string>;
  signal: AbortSignal;
  /** Stops the tool's clock while the person looks; returns what starts it again. */
  pauseClock?: () => () => void;
};

export type Look = {
  kind: LookKind;
  about: string;
  issues: { title: string; markdown: string }[];
  /** The person's own messages about this so far. */
  said: string[];
  /** The agent's last message. */
  reply: string;
  /** Puts the app as it is now into a folder that does not exist yet. */
  now(dest: string): Promise<void>;
};

/** Tools Claude Code may still list beside ours when every built-in one is off: this one only ends the call. */
const HARMLESS = new Set(['EndConversation']);

/** What the call's own init event says it can use beyond the person's tools (`own`); anything here ends the look unseen. */
export function foreignTools(init: Record<string, unknown> | null, own: readonly string[] = PERSON_TOOL_NAMES): string[] {
  const list = (k: string) => (init && Array.isArray(init[k]) ? (init[k] as unknown[]) : []);
  const tools = list('tools').map(String).filter((t) => !own.includes(t) && !HARMLESS.has(t));
  const servers = (list('mcp_servers') as { name?: unknown }[]).map((s) => String(s.name)).filter((s) => s !== PERSON_SERVER || !own.length);
  return [...tools, ...servers.map((s) => `MCP server ${s}`)];
}

/** The call's flags: no built-in tool, no setting, plugin, skill or server but the browser's, no file of a session kept. */
export function personArgs(o: { mcpConfig: string; systemPrompt: string; maxTurns: number }): string[] {
  return personCallArgs({ ...o, tools: ['--allowedTools', PERSON_TOOL_NAMES.join(',')], server: ['--mcp-config', o.mcpConfig] });
}

/** The flags of any call that plays the person; without `tools` and `server` it can only write. */
export function personCallArgs(o: { systemPrompt: string; maxTurns: number; tools?: string[]; server?: string[] }): string[] {
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', PERSON_MODEL.model,
    '--effort', PERSON_MODEL.effort,
    '--tools', '',
    ...(o.tools ?? []),
    '--permission-mode', 'dontAsk',
    ...ISOLATION_FLAGS,
    ...(o.server ?? []),
    '--system-prompt-file', o.systemPrompt,
    '--disable-slash-commands',
    '--no-session-persistence',
    '--max-turns', String(o.maxTurns),
  ];
}

/** The environment of a call that plays the person: signed in, and nothing of the person whose machine it is. */
export function personEnv(room: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const profile = claudeProfile();
  const env = cleanEnv(room, {
    claudeAuth: true,
    extra: {
      ...ISOLATION_ENV,
      // the browser's tools are listed from the start, and nothing else of the signed-in account's comes with them
      ENABLE_TOOL_SEARCH: 'false',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_DISABLE_ARTIFACT: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
      ...(profile.configDir ? { CLAUDE_CONFIG_DIR: profile.configDir } : {}),
      ...extra,
    },
  });
  // the browser's tools are on this machine, never behind a proxy
  for (const k of ['NO_PROXY', 'no_proxy']) env[k] = [env[k], '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  return env;
}

/** The call keeps no session; what Claude Code notes of the folder it ran in goes too. */
export async function forgetPersonCall(room: string): Promise<void> {
  const profile = claudeProfile();
  const roots = withRealpaths([room]);
  const projects = path.join(profile.dir, 'projects');
  await attemptProjectDirs(projects, roots).then(({ matched }) => forgetProjectDirs(projects, matched)).catch(() => undefined);
  await forgetTrust(profile.claudeJson, roots).catch(() => undefined);
  await forgetHistory(path.join(profile.dir, 'history.jsonl'), roots).catch(() => undefined);
}

export class SimulatedPerson {
  private usage: ModelUsage[] = [];
  private ms = 0;
  private readonly log: LookLog[] = [];
  /** Their looks and messages with the time each was over. */
  readonly acts: PersonAct[] = [];
  private readonly ends: PersonReport['ends'] = [];
  private calls = 0;
  private sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };

  private constructor(
    private readonly o: PersonOptions,
    private readonly dir: string,
    /** The repository as it was, never run: every "before" is a copy of it, and the browser comes from it. */
    private readonly base: string,
    private readonly hash: string,
    private readonly prompts: { person: string; look: string },
  ) {}

  /** Called before the agent's first turn: the copy it keeps is the app as it was. */
  static async create(o: PersonOptions): Promise<SimulatedPerson> {
    const resume = o.pauseClock?.();
    try {
      // the attempt's folder is the agent's to read: what the person is told and says stays out of it until the work is over
      const dir = await privateDir('home');
      const base = path.join(dir, 'base');
      await cloneDir(o.repoDir, base);
      return new SimulatedPerson(o, dir, base, await personHash(), await readPersonPrompts());
    } finally {
      resume?.();
    }
  }

  get messages(): number {
    return this.log.filter((l) => l.verdict === 'message' && l.sent !== false).length;
  }

  /**
   * The person looks and says one of two things. A look that fails is made
   * once more; a second failure throws `PersonFailed`, unless they had
   * something to say that was refused: only a complaint can be refused, so
   * calling that a failure would take bad work out of the figures.
   */
  async look(l: Look): Promise<Answer> {
    const started = Date.now();
    const resume = this.o.pauseClock?.();
    const n = this.log.length + 1;
    const visits: Visit[] = [];
    let tries = 0;
    const over = (v: Answer): Answer => {
      this.log.push({
        n, kind: l.kind, about: l.about, looked: visits.some((x) => x.opened.now), verdict: v.kind, text: v.kind === 'content' ? v.tried : v.text,
        steps: visits.at(-1)!.log.map((s) => (s.ok ? s.do : `${s.do} (did not work)`)), refused: visits.flatMap((x) => x.refused), ms: Date.now() - started, tries,
      });
      if (this.log.at(-1)!.looked) this.acts.push({ kind: 'look', at: Date.now() });
      return v;
    };
    try {
      for (;;) {
        tries++;
        try {
          await this.visit(l, n, tries, (v) => visits.push(v));
          const said = visits.at(-1)!.verdict;
          if (said) return over(said);
        } catch (e) {
          if (tries < 2 && !this.o.signal.aborted) continue;
          if (this.o.signal.aborted || !visits.some((v) => v.refused.length)) throw e instanceof PersonFailed ? e : new PersonFailed(`the simulated person could not look at the app: ${(e as Error).message}`);
        }
        return over({ kind: 'refused', ...visits.flatMap((v) => v.refused).at(-1)! });
      }
    } finally {
      this.ms += Date.now() - started;
      resume?.();
    }
  }

  /** A fresh copy of the repository as it was before the agent's first turn, dependencies included. */
  async copyBase(dest: string): Promise<void> {
    await cloneDir(this.base, dest);
  }

  /** The last look's message goes to the agent. */
  sent(): void {
    this.acts.push({ kind: 'message', at: Date.now() });
  }

  /** The last look's message came after the last one the person may send. */
  notSent(): void {
    const last = this.log.at(-1);
    if (last?.verdict === 'message') last.sent = false;
  }

  /** The talk about an issue is over: they were content, or what else ended it. */
  end(about: string, stop: string, content = false): void {
    this.ends.push({ about, content, stop });
  }

  /** One call of the person. It ends with what they said, or with what was refused; anything else is an error. */
  private async visit(l: Look, n: number, tries: number, begun: (v: Visit) => void): Promise<void> {
    const { signal, fixture } = this.o;
    const id = `${n}${tries > 1 ? `-${tries}` : ''}`;
    const here = path.join(this.dir, `look-${id}`);
    const dirs: Record<WhichApp, string> = { now: path.join(here, 'now'), before: path.join(here, 'before') };
    const room = path.join(here, 'room');
    const notes = path.join(here, 'notes');
    await Promise.all([mkdir(room, { recursive: true }), mkdir(notes, { recursive: true })]);
    const limits = LOOK_LIMITS[l.kind];
    const nowPort = this.o.port !== undefined && (await portIsFree(this.o.port)) ? this.o.port : await freePort();
    const ports: Record<WhichApp, number> = { now: nowPort, before: await freePort(new Set([nowPort])) };
    const browser = new PersonBrowser({ dir: path.join(here, 'browser'), playwrightDir: this.base });
    const request = requestText(l.issues);
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const apps: Partial<Record<WhichApp, Promise<StartedApp>>> = {};
    const start = (which: WhichApp): Promise<StartedApp> =>
      (apps[which] ??= (which === 'now' ? l.now(dirs.now) : this.copyBase(dirs.before)).then(() =>
        startApp({ fixture, dir: dirs[which], port: ports[which], ...(this.o.isolation ? { isolation: this.o.isolation } : {}), keepOut: [...this.o.hidden, this.base, dirs[which === 'now' ? 'before' : 'now']].map((p) => ({ label: 'the work', path: p })), signal: ac.signal }),
      ));
    // an app's own error page names the folder it runs in: no address in the app, and none a person may write to the agent
    const folders = withRealpaths(Object.values(dirs)).sort((a, b) => b.length - a.length);
    const plain = (text: string) => folders.reduce((t, d) => t.replaceAll(`${d}/`, '').replaceAll(d, '/'), text);
    const visit = newVisit({
      request,
      asked: asksQuestion(l.reply),
      maxSteps: limits.steps,
      until: Infinity,
      browser: async (step) => {
        if (step.do === 'open' && step.which === 'before') await start('before');
        const seen = await browser.step(step);
        return { ...seen, text: plain(seen.text) };
      },
    });
    begun(visit);
    let server: Awaited<ReturnType<typeof serveTools>> | null = null;
    try {
      await Promise.all([start('now'), browser.start({ now: `http://localhost:${ports.now}`, before: `http://localhost:${ports.before}` })]);
      server = await serveTools(visit);
      visit.until = Date.now() + limits.minutes * 60_000;
      await this.call({ id, room, notes, url: server.url, prompt: lookPrompt(this.prompts.look, { request, said: l.said, reply: l.reply }), minutes: limits.minutes + SPEAK_MINUTES, maxTurns: limits.steps + 15, visit });
      if (visit.broken) throw new PersonFailed(`the person's browser failed: ${visit.broken}`);
    } finally {
      // whatever ended the look, and whether or not an app had come up by then
      signal.removeEventListener('abort', onAbort);
      ac.abort();
      await server?.close();
      await browser.close();
      await Promise.all(Object.values(apps).map((a) => a.then((x) => x.stop(), () => undefined)));
      // the agent's own modes came with the copy: a folder that will not go never ends the look
      await Promise.all(Object.values(dirs).map(removeTree));
    }
  }

  private async call(o: { id: string; room: string; notes: string; url: string; prompt: string; minutes: number; maxTurns: number; visit: Visit }): Promise<void> {
    const mcpConfig = path.join(o.notes, 'browser.json');
    const systemPrompt = path.join(o.notes, 'you.md');
    // Claude Code gives a server of this kind 60 seconds per call, less than building and starting an app may take: a step may last as long as the look
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { [PERSON_SERVER]: { type: 'http', url: o.url, timeout: o.minutes * 60_000 } } }), { mode: 0o600 });
    await writeFile(systemPrompt, this.prompts.person);
    const env = personEnv(o.room, this.o.env);
    const isolation: Isolation = { denyRead: [...(this.o.isolation?.denyRead ?? []), ...this.o.hidden.map((p) => ({ label: 'the attempt', path: p })), { label: 'the copies of the app', path: this.dir }] };
    const wrapped = await sandboxed([this.o.bin, ...personArgs({ mcpConfig, systemPrompt, maxTurns: o.maxTurns })], isolation, [o.room, o.notes]);
    this.sandbox = wrapped.report;
    const parser = new StreamParser();
    this.calls++;
    const out = createWriteStream(path.join(this.dir, `look-${o.id}.stream.jsonl`));
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    this.o.signal.addEventListener('abort', onAbort, { once: true });
    if (this.o.signal.aborted) ac.abort();
    let foreign: string[] = [];
    const r = await exec(wrapped.argv, {
      cwd: o.room,
      env,
      input: o.prompt,
      signal: ac.signal,
      timeoutMs: o.minutes * 60_000,
      track: true,
      onStdoutLine: (line) => {
        out.write(`${line}\n`);
        const ev = parser.push(line);
        if (ev?.type !== 'system' || ev.subtype !== 'init') return;
        foreign = foreignTools(ev);
        if (foreign.length) ac.abort();
      },
    });
    this.o.signal.removeEventListener('abort', onAbort);
    await new Promise<void>((res) => out.end(res));
    const s = parser.summary();
    this.usage = addUsage(this.usage, s.usage);
    await forgetPersonCall(o.room);
    if (foreign.length) throw new PersonFailed(`the simulated person's call was given more than the browser: ${foreign.join(', ')}`);
    // what they said stands, however the call ended after it
    if (o.visit.verdict) return;
    if (r.aborted) throw new PersonFailed('the simulated person was interrupted');
    const provider = providerFailure(s);
    if (o.visit.refused.length && !r.spawnError && !provider) return;
    const why = r.spawnError ?? (r.timedOut ? `they were not done after ${o.minutes} minutes` : provider ? `an API error: ${provider}` : (s.result?.isError ? s.result.text || s.result.subtype : '') || r.stderr.trim().split('\n').slice(-3).join(' ') || 'the call ended without a word to the agent');
    throw new PersonFailed(`the simulated person said nothing: ${why}`);
  }

  report(): PersonReport {
    return {
      rules: PERSON_RULES,
      hash: this.hash,
      ...PERSON_MODEL,
      limit: PERSON_MESSAGE_LIMIT,
      messages: this.messages,
      looks: this.log.filter((l) => l.looked).length,
      usage: this.usage,
      ms: this.ms,
      log: this.log,
      ends: this.ends,
      sandbox: this.sandbox,
    };
  }

  /** Once the agent will not run again: the person's calls, kept with the attempt's transcripts. */
  async keepTranscripts(dest: string): Promise<void> {
    if (!this.calls) return;
    await mkdir(dest, { recursive: true });
    await cp(this.dir, dest, { recursive: true, filter: (p) => p === this.dir || (path.dirname(p) === this.dir && p.endsWith('.stream.jsonl')) });
  }

  /** The copies are Mihenk's to remove: not on the tool's time. */
  async close(): Promise<void> {
    const resume = this.o.pauseClock?.();
    try {
      await removeTree(this.dir);
    } finally {
      resume?.();
    }
  }
}
