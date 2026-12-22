import type { ModelUsage } from '../types.js';

/**
 * What one headless `claude -p --output-format stream-json --verbose` call
 * reported. Usage comes from the final result's per-model figures when the
 * call ended; a killed call has no result line, so the assistant messages'
 * own usage is summed instead (each message id counted once).
 */
export type StreamSummary = {
  sessionId: string | null;
  model: string | null;
  usage: ModelUsage[];
  /** Where `usage` came from: the result's `modelUsage`, or this call's own assistant messages. */
  usageFrom: 'result' | 'messages';
  /** This call's own assistant messages: input, cache-write and cache-read tokens (output is not final in the stream). */
  messagesInputTokens: number;
  /** Per model, the cache writes with a one-hour lifetime (Claude Code's default). */
  cacheCreate1h: Record<string, number>;
  turns: number | null;
  result: {
    subtype: string;
    isError: boolean;
    text: string;
    durationMs: number | null;
    reportedCostUsd: number | null;
    /** Claude Code's own reason the turn ended (`api_error`, …); null when absent. */
    terminalReason: string | null;
    apiErrorStatus: number | null;
  } | null;
  /** The last top-level message Claude Code wrote in place of a model's for an API error: its `error` kind. */
  apiError: string | null;
  /** The `system`/`init` event: what loaded. */
  init: Record<string, unknown> | null;
  /** Hooks that started (with --include-hook-events). */
  hooksStarted: string[];
  lastAssistantText: string;
  /** Tool names used, in order, for the progress line. */
  tools: string[];
};

type Json = Record<string, unknown>;

function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export class StreamParser {
  private sessionId: string | null = null;
  private model: string | null = null;
  private byMessage = new Map<string, { model: string; usage: Json }>();
  private resultLine: Json | null = null;
  private lastText = '';
  private apiError: string | null = null;
  private init: Json | null = null;
  private hooks: string[] = [];
  readonly tools: string[] = [];

  /** Feed one stdout line; returns the parsed event or null for noise. */
  push(line: string): Json | null {
    const t = line.trim();
    if (!t.startsWith('{')) return null;
    let ev: Json;
    try {
      ev = JSON.parse(t) as Json;
    } catch {
      return null;
    }
    if (typeof ev.session_id === 'string') this.sessionId = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (typeof ev.model === 'string') this.model = ev.model;
      this.init ??= ev;
    }
    if (ev.type === 'system' && ev.subtype === 'hook_started') this.hooks.push(typeof ev.hook_name === 'string' ? ev.hook_name : 'unknown');
    if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
      // Claude Code's stand-in message for an API failure: structured, not a model's words.
      this.apiError = ev.is_api_error_message === true || ev.isApiErrorMessage === true ? (typeof ev.error === 'string' ? ev.error : 'unknown') : null;
    }
    if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
      const m = ev.message as Json;
      // subagent messages carry parent_tool_use_id; they are billed too
      const id = typeof m.id === 'string' ? m.id : `anon-${this.byMessage.size}`;
      if (m.usage && typeof m.usage === 'object' && m.model !== '<synthetic>') {
        this.byMessage.set(id, { model: typeof m.model === 'string' ? m.model : this.model ?? 'unknown', usage: m.usage as Json });
      }
      if (Array.isArray(m.content)) {
        const texts: string[] = [];
        for (const b of m.content as Json[]) {
          if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
          if (b.type === 'tool_use' && typeof b.name === 'string') this.tools.push(b.name);
        }
        if (texts.length && !ev.parent_tool_use_id) this.lastText = texts.join('\n');
      }
    }
    if (ev.type === 'result') this.resultLine = ev;
    return ev;
  }

  summary(): StreamSummary {
    const r = this.resultLine;
    let usage: ModelUsage[] = [];
    const cacheCreate1h: Record<string, number> = {};
    const mu = r?.modelUsage;
    let messagesInputTokens = 0;
    for (const { usage: u } of this.byMessage.values()) messagesInputTokens += n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
    const fromResult = !!(mu && typeof mu === 'object' && Object.keys(mu).length);
    if (fromResult) {
      usage = Object.entries(mu as Record<string, Json>).map(([model, u]) => ({
        model,
        input: n(u.inputTokens),
        output: n(u.outputTokens),
        cacheCreate: n(u.cacheCreationInputTokens),
        cacheRead: n(u.cacheReadInputTokens),
        ...(n(u.cacheCreationEphemeral1hInputTokens) ? { cacheCreate1h: n(u.cacheCreationEphemeral1hInputTokens) } : {}),
      }));
      for (const [model, u] of Object.entries(mu as Record<string, Json>)) {
        if (n(u.cacheCreationEphemeral1hInputTokens)) cacheCreate1h[model] = n(u.cacheCreationEphemeral1hInputTokens);
      }
    } else {
      const by = new Map<string, ModelUsage>();
      for (const { model, usage: u } of this.byMessage.values()) {
        const cur = by.get(model) ?? { model, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
        cur.input += n(u.input_tokens);
        cur.output += n(u.output_tokens);
        cur.cacheCreate += n(u.cache_creation_input_tokens);
        cur.cacheRead += n(u.cache_read_input_tokens);
        by.set(model, cur);
        const cc = u.cache_creation as Json | undefined;
        if (cc && n(cc.ephemeral_1h_input_tokens)) cacheCreate1h[model] = (cacheCreate1h[model] ?? 0) + n(cc.ephemeral_1h_input_tokens);
      }
      usage = [...by.values()].map((u) => (cacheCreate1h[u.model] ? { ...u, cacheCreate1h: cacheCreate1h[u.model] } : u));
    }
    return {
      sessionId: this.sessionId,
      model: this.model,
      usage,
      usageFrom: fromResult ? 'result' : 'messages',
      messagesInputTokens,
      cacheCreate1h,
      turns: r && typeof r.num_turns === 'number' ? r.num_turns : null,
      result: r
        ? {
            subtype: String(r.subtype ?? ''),
            isError: r.is_error === true,
            text: typeof r.result === 'string' ? r.result : '',
            durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
            reportedCostUsd: typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
            terminalReason: typeof r.terminal_reason === 'string' ? r.terminal_reason : null,
            apiErrorStatus: typeof r.api_error_status === 'number' ? r.api_error_status : null,
          }
        : null,
      lastAssistantText: this.lastText,
      apiError: this.apiError,
      init: this.init,
      hooksStarted: this.hooks,
      tools: this.tools,
    };
  }
}

const inputSide = (us: readonly ModelUsage[]) => us.reduce((t, u) => t + u.input + u.cacheCreate + u.cacheRead, 0);

/**
 * One call's own usage and reported cost. On `--resume`, Claude Code's result
 * (`modelUsage`, `total_cost_usd`) covers the whole session so far, not the
 * call: seen with 2.1.333, where a fourth review round reported the four
 * rounds' sum. The result is taken as cumulative when its input-side tokens
 * reach the previous result's plus this call's own messages (a per-call
 * figure holds only this call's, plus a few background calls), and the
 * previous result is then subtracted, per model and never below zero.
 */
export function callUsage(
  s: StreamSummary,
  prev: { usage: ModelUsage[]; costUsd: number | null } | null,
): { usage: ModelUsage[]; reportedCostUsd: number | null; cumulative: boolean } {
  const reported = s.result?.reportedCostUsd ?? null;
  if (!prev || s.usageFrom !== 'result' || inputSide(s.usage) < inputSide(prev.usage) + s.messagesInputTokens) {
    return { usage: s.usage, reportedCostUsd: reported, cumulative: false };
  }
  const before = new Map(prev.usage.map((u) => [u.model, u]));
  const minus = (a: number, b: number | undefined) => Math.max(0, a - (b ?? 0));
  const usage = s.usage
    .map((u) => {
      const p = before.get(u.model);
      const long = minus(u.cacheCreate1h ?? 0, p?.cacheCreate1h);
      return {
        model: u.model,
        input: minus(u.input, p?.input),
        output: minus(u.output, p?.output),
        cacheCreate: minus(u.cacheCreate, p?.cacheCreate),
        cacheRead: minus(u.cacheRead, p?.cacheRead),
        ...(long ? { cacheCreate1h: long } : {}),
      };
    })
    .filter((u) => u.input + u.output + u.cacheCreate + u.cacheRead > 0);
  return { usage, reportedCostUsd: reported !== null && prev.costUsd !== null ? Math.max(0, reported - prev.costUsd) : reported, cumulative: true };
}

/** API error kinds Claude Code reports that are the tool's or the model's own doing, not the provider's. */
const NOT_PROVIDER = new Set(['invalid_request', 'max_output_tokens']);

/**
 * A provider failure, read from Claude Code's structured fields only: the
 * result is an error that ended on an API error (`terminal_reason:
 * api_error`, or the last top-level message is Claude Code's API-error stand-in),
 * of a kind that is the provider's (authentication, billing, rate limit,
 * server error, unknown). Text a model, a tool or a test wrote is never read.
 * Returns the kind, or null.
 */
export function providerFailure(s: StreamSummary): string | null {
  const r = s.result;
  if (!r || !r.isError) return null;
  const kind = s.apiError ?? (r.terminalReason === 'api_error' ? 'unknown' : null);
  if (!kind || NOT_PROVIDER.has(kind)) return null;
  if (r.terminalReason !== null && r.terminalReason !== 'api_error') return null;
  return r.apiErrorStatus ? `${kind} (HTTP ${r.apiErrorStatus})` : kind;
}

/**
 * A final message's prose: fenced code blocks, inline code and quoted lines
 * (`> …`) taken out, since a question mark there is the code's or the quoted
 * document's, not one put to the person.
 */
export function proseOf(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (m) {
      fence = m[1]!;
      continue;
    }
    if (/^\s*>/.test(line)) continue;
    out.push(line.replace(/(`+)[^`]*?\1/g, ''));
  }
  return out.join('\n');
}

/** A question mark that ends a sentence (not one inside a word or a URL's query, `sales?window=30d`). */
const QUESTION = /\?(?=$|[\s)\]"'*_’”])/m;
/** An ask without a question mark, as the pilot's attempts wrote it: "Tell me which option you want." */
const REQUEST = /\b(?:tell me|let me know)\b[^.!?\n]*?\b(?:which|whether|what|how|if|when|where|who)\b/i;

/**
 * A stop said in plain words: "I haven't made any changes, because …". The
 * whole work is what was not begun: "I did not change the public API" says
 * that of one thing, beside work claimed.
 */
const NOT = String.raw`(?:have|has|did)(?:n['’]t| not)(?: (?:yet|actually))*`;
const HELD_BACK = new RegExp(
  [
    String.raw`\b${NOT} (?:made?|making) (?:any|a single)(?: \w+)? (?:changes?|edits?)\b`,
    String.raw`\b${NOT} (?:chang(?:e|ed)|writ(?:e|ten)|edit(?:ed)?|touch(?:ed)?|implement(?:ed)?|buil[dt]|start(?:ed)?|beg[iu]n) (?:anything|any (?:code|files?)|(?:on )?(?:it|this|the (?:work|task|change|implementation)))\b`,
    String.raw`\b(?:made|making) no (?:\w+ )?(?:changes?|edits?)\b`,
    String.raw`\bno (?:code|files?|(?:code )?changes?) (?:was|were|has been|have been) (?:changed|written|made|edited|touched)\b`,
    String.raw`\bnothing (?:was|has been|is) (?:changed|written|implemented|committed|edited)\b`,
    String.raw`\bstopped before (?:writing|editing|changing|making|starting|implementing|touching)\b`,
  ].join('|'),
  'i',
);
/** A message that opens by claiming the work: what it says it left alone beside it is no stop. */
const OPENS_DONE = /^[\s*_#✅-]*(?:(?:all|it['’]s|this is|the \w+ is) )?(?:done|implemented|fixed|completed?|finished|added)\b/i;

/** The version of the `asked` rule, kept with each attempt: the figures of an arm it reads differ between versions. */
export const ASK_RULE = 2;

/**
 * The documented "asked" heuristic (docs/fairness.md) for an attempt that
 * changed nothing: its final message puts a question to the person anywhere
 * in its prose, as a sentence ending in a question mark or as "tell me / let
 * me know which …". A heuristic: an offered or rhetorical question counts too.
 */
export function asksQuestion(text: string): boolean {
  const prose = proseOf(text);
  return QUESTION.test(prose) || REQUEST.test(prose);
}

/**
 * The same rule's other half: the message opens by saying the work was not
 * begun. True only over a session that changed nothing at all, so a caller
 * asks it there alone: in a batch one message speaks for every task.
 */
export function saysNotBegun(text: string): boolean {
  const prose = proseOf(text).trim();
  const opening = prose.split(/\n\s*\n/)[0] ?? '';
  return !OPENS_DONE.test(opening) && HELD_BACK.test(opening);
}

/** Whether a session that changed nothing stopped for the person (`asked`). */
export function stoppedForPerson(text: string): boolean {
  return asksQuestion(text) || saysNotBegun(text);
}

/**
 * The rule for an attempt that changed the repository: the final message's
 * last paragraph holds a question mark. Its work is graded either way; this
 * only keeps the question for a person to read (`details.finalQuestion`).
 */
export function endsWithQuestion(text: string): boolean {
  const paras = text.trim().split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paras[paras.length - 1];
  return !!last && last.includes('?');
}
