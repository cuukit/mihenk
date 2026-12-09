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
  /** Per model, the cache writes with a one-hour lifetime (Claude Code's default). */
  cacheCreate1h: Record<string, number>;
  turns: number | null;
  result: {
    subtype: string;
    isError: boolean;
    text: string;
    durationMs: number | null;
    reportedCostUsd: number | null;
  } | null;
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
    if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string') this.model = ev.model;
    if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
      const m = ev.message as Json;
      // subagent messages carry parent_tool_use_id; they are billed too
      const id = typeof m.id === 'string' ? m.id : `anon-${this.byMessage.size}`;
      if (m.usage && typeof m.usage === 'object') {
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
    if (mu && typeof mu === 'object' && Object.keys(mu).length) {
      usage = Object.entries(mu as Record<string, Json>).map(([model, u]) => ({
        model,
        input: n(u.inputTokens),
        output: n(u.outputTokens),
        cacheCreate: n(u.cacheCreationInputTokens),
        cacheRead: n(u.cacheReadInputTokens),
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
      usage = [...by.values()];
    }
    return {
      sessionId: this.sessionId,
      model: this.model,
      usage,
      cacheCreate1h,
      turns: r && typeof r.num_turns === 'number' ? r.num_turns : null,
      result: r
        ? {
            subtype: String(r.subtype ?? ''),
            isError: r.is_error === true,
            text: typeof r.result === 'string' ? r.result : '',
            durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
            reportedCostUsd: typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
          }
        : null,
      lastAssistantText: this.lastText,
      tools: this.tools,
    };
  }
}

/**
 * The documented "asked" heuristic: the final message's last paragraph holds a
 * question mark. It applies only when nothing was committed.
 */
export function endsWithQuestion(text: string): boolean {
  const paras = text.trim().split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paras[paras.length - 1];
  return !!last && last.includes('?');
}
