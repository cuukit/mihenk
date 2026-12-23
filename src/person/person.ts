import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { asksQuestion, providerFailure, StreamParser } from '../adapters/claude-code/stream.js';
import { cleanEnv } from '../adapters/env.js';
import { forgetHistory, forgetProjectDirs, forgetTrust } from '../adapters/lonca/forget.js';
import { claudeProfile, withRealpaths } from '../adapters/lonca/paths.js';
import { freePort, portIsFree } from '../adapters/lonca/proc.js';
import { attemptProjectDirs } from '../adapters/lonca/transcripts.js';
import { ISOLATION_ENV, ISOLATION_FLAGS } from '../adapters/profile.js';
import { sandboxed, type Isolation, type SandboxReport } from '../adapters/sandbox.js';
import type { ModelUsage } from '../adapters/types.js';
import { addUsage } from '../models/prices.js';
import type { Effort } from '../models/settings.js';
import type { Fixture } from '../tasks/types.js';
import { exec } from '../util/exec.js';
import { cloneDir } from '../util/fs.js';
import { privateDir } from '../util/private.js';
import { startApp, type StartedApp } from './app.js';
import { PersonBrowser } from './browser.js';
import { lookPrompt, LOOK_LIMITS, MESSAGE_RULES, PERSON_MESSAGE_LIMIT, PERSON_MODEL, PERSON_RULES, readPersonPrompts, REPLY_MAX_CHARS, requestText, SPEAK_MINUTES, type LookKind } from './rules.js';
import { newVisit, PERSON_SERVER, PERSON_TOOL_NAMES, PERSON_TOOLS, serveTools, type Verdict, type WhichApp } from './tools.js';

/*
 * The simulated person of the vibe coding arm (docs/vibe-coding.md): one model
 * call per look, in an empty folder, with a browser and nothing else. What it
 * may reach is decided here, by what the call is started with; the prompt only
 * says who it is.
 */

/** One time the person was asked to look. */
export type LookLog = {
  n: number;
  kind: LookKind;
  /** The issue's key, or `main` for the look at the whole app. */
  about: string;
  /** They opened the app as it is now; an answer to a question can come without. */
  looked: boolean;
  verdict: Verdict['kind'];
  /** What they sent, or what they tried when they were content. */
  text: string;
  /** False: the message was written after the last one they may send, and never reached the agent. */
  sent?: boolean;
  steps: string[];
  refused: { text: string; why: string }[];
  ms: number;
  /** Calls it took: a call that failed is made once more. */
  tries: number;
};

/** What the person cost and did, kept apart from the tool in every record. */
export type PersonReport = {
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

/** What the call's own init event says it can use beyond the person's tools; anything here ends the look unseen. */
export function foreignTools(init: Record<string, unknown> | null): string[] {
  const list = (k: string) => (init && Array.isArray(init[k]) ? (init[k] as unknown[]) : []);
  const tools = list('tools').map(String).filter((t) => !PERSON_TOOL_NAMES.includes(t) && !HARMLESS.has(t));
  const servers = (list('mcp_servers') as { name?: unknown }[]).map((s) => String(s.name)).filter((s) => s !== PERSON_SERVER);
  return [...tools, ...servers.map((s) => `MCP server ${s}`)];
}

/** The call's flags: no built-in tool, no setting, plugin, skill or server but the browser's, no file of a session kept. */
export function personArgs(o: { mcpConfig: string; systemPrompt: string; maxTurns: number }): string[] {
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', PERSON_MODEL.model,
    '--effort', PERSON_MODEL.effort,
    '--tools', '',
    '--allowedTools', PERSON_TOOL_NAMES.join(','),
    '--permission-mode', 'dontAsk',
    ...ISOLATION_FLAGS,
    '--mcp-config', o.mcpConfig,
    '--system-prompt-file', o.systemPrompt,
    '--disable-slash-commands',
    '--no-session-persistence',
    '--max-turns', String(o.maxTurns),
  ];
}

export class SimulatedPerson {
  private usage: ModelUsage[] = [];
  private ms = 0;
  private readonly log: LookLog[] = [];
  private readonly ends: PersonReport['ends'] = [];
  private calls = 0;
  private sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };

  private constructor(
    private readonly o: PersonOptions,
    private readonly dir: string,
    private readonly hash: string,
    private readonly prompts: { person: string; look: string },
  ) {}

  /** Called before the agent's first turn: the copy it keeps is the app as it was. */
  static async create(o: PersonOptions): Promise<SimulatedPerson> {
    const resume = o.pauseClock?.();
    try {
      // the attempt's folder is the agent's to read: what the person is told and says stays out of it until the work is over
      const dir = await privateDir('home');
      await cloneDir(o.repoDir, path.join(dir, 'before'));
      return new SimulatedPerson(o, dir, await personHash(), await readPersonPrompts());
    } finally {
      resume?.();
    }
  }

  get messages(): number {
    return this.log.filter((l) => l.verdict === 'message' && l.sent !== false).length;
  }

  /** The person looks and says one of two things. A look that fails is made once more; a second failure throws `PersonFailed`. */
  async look(l: Look): Promise<Verdict> {
    const started = Date.now();
    const resume = this.o.pauseClock?.();
    const n = this.log.length + 1;
    try {
      for (let tries = 1; ; tries++) {
        try {
          const visit = await this.visit(l, n, tries);
          const v = visit.verdict!;
          this.log.push({
            n, kind: l.kind, about: l.about, looked: visit.opened.now, verdict: v.kind, text: v.kind === 'content' ? v.tried : v.text,
            steps: visit.log.map((s) => (s.ok ? s.do : `${s.do} (did not work)`)), refused: visit.refused, ms: Date.now() - started, tries,
          });
          return v;
        } catch (e) {
          if (tries < 2 && !this.o.signal.aborted) continue;
          throw e instanceof PersonFailed ? e : new PersonFailed(`the simulated person could not look at the app: ${(e as Error).message}`);
        }
      }
    } finally {
      this.ms += Date.now() - started;
      resume?.();
    }
  }

  /** A fresh copy of the repository as it was before the agent's first turn, dependencies included. */
  async copyBase(dest: string): Promise<void> {
    await cloneDir(path.join(this.dir, 'before'), dest);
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

  private async visit(l: Look, n: number, tries: number) {
    const { signal, fixture } = this.o;
    const id = `${n}${tries > 1 ? `-${tries}` : ''}`;
    const here = path.join(this.dir, `look-${id}`);
    const nowDir = path.join(here, 'now');
    const room = path.join(here, 'room');
    const notes = path.join(here, 'notes');
    await Promise.all([mkdir(room, { recursive: true }), mkdir(notes, { recursive: true })]);
    const limits = LOOK_LIMITS[l.kind];
    const nowPort = this.o.port !== undefined && (await portIsFree(this.o.port)) ? this.o.port : await freePort();
    const beforePort = await freePort(new Set([nowPort]));
    const apps: Partial<Record<WhichApp, StartedApp>> = {};
    const browser = new PersonBrowser({ dir: path.join(here, 'browser'), playwrightDir: path.join(this.dir, 'before') });
    const request = requestText(l.issues);
    const start = (which: WhichApp) => startApp({ fixture, dir: which === 'now' ? nowDir : path.join(this.dir, 'before'), port: which === 'now' ? nowPort : beforePort, ...(this.o.isolation ? { isolation: this.o.isolation } : {}), signal });
    const visit = newVisit({
      request,
      asked: asksQuestion(l.reply),
      maxSteps: limits.steps,
      until: Infinity,
      browser: async (step) => {
        if (step.do === 'open' && step.which === 'before') apps.before ??= await start('before');
        return browser.step(step);
      },
    });
    let server: Awaited<ReturnType<typeof serveTools>> | null = null;
    try {
      await l.now(nowDir);
      const [app] = await Promise.all([start('now'), browser.start({ now: `http://localhost:${nowPort}`, before: `http://localhost:${beforePort}` })]);
      apps.now = app;
      server = await serveTools(visit);
      visit.until = Date.now() + limits.minutes * 60_000;
      await this.call({ id, room, notes, url: server.url, prompt: lookPrompt(this.prompts.look, { request, said: l.said, reply: l.reply }), minutes: limits.minutes + SPEAK_MINUTES, maxTurns: limits.steps + 15, answered: () => visit.verdict !== null });
      if (visit.broken) throw new PersonFailed(`the person's browser failed: ${visit.broken}`);
      return visit;
    } finally {
      await server?.close();
      await browser.close();
      await Promise.all(Object.values(apps).map((a) => a?.stop()));
      await rm(nowDir, { recursive: true, force: true });
    }
  }

  private async call(o: { id: string; room: string; notes: string; url: string; prompt: string; minutes: number; maxTurns: number; answered(): boolean }): Promise<void> {
    const profile = claudeProfile();
    const mcpConfig = path.join(o.notes, 'browser.json');
    const systemPrompt = path.join(o.notes, 'you.md');
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { [PERSON_SERVER]: { type: 'http', url: o.url } } }), { mode: 0o600 });
    await writeFile(systemPrompt, this.prompts.person);
    const env = cleanEnv(o.room, {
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
        ...(this.o.env ?? {}),
      },
    });
    // the browser's tools are on this machine, never behind a proxy
    for (const k of ['NO_PROXY', 'no_proxy']) env[k] = [env[k], '127.0.0.1', 'localhost'].filter(Boolean).join(',');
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
    await this.forget(o.room);
    if (foreign.length) throw new PersonFailed(`the simulated person's call was given more than the browser: ${foreign.join(', ')}`);
    // what they said stands, however the call ended after it
    if (o.answered()) return;
    if (r.aborted) throw new PersonFailed('the simulated person was interrupted');
    const provider = providerFailure(s);
    const why = r.spawnError ?? (r.timedOut ? `they were not done after ${o.minutes} minutes` : provider ? `an API error: ${provider}` : (s.result?.isError ? s.result.text || s.result.subtype : '') || r.stderr.trim().split('\n').slice(-3).join(' ') || 'the call ended without a word to the agent');
    throw new PersonFailed(`the simulated person said nothing: ${why}`);
  }

  /** The call keeps no session; what Claude Code notes of the folder it ran in goes too. */
  private async forget(room: string): Promise<void> {
    const profile = claudeProfile();
    const roots = withRealpaths([room]);
    const projects = path.join(profile.dir, 'projects');
    await attemptProjectDirs(projects, roots).then(({ matched }) => forgetProjectDirs(projects, matched)).catch(() => undefined);
    await forgetTrust(profile.claudeJson, roots).catch(() => undefined);
    await forgetHistory(path.join(profile.dir, 'history.jsonl'), roots).catch(() => undefined);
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

  async close(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}
