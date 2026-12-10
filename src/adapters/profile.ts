import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, sha256 } from '../util/fs.js';

/*
 * What of the person's Claude Code setup a run loaded, as evidence per
 * attempt. Both arms run Claude Code with `--setting-sources project,local`
 * and `--strict-mcp-config` (Lonca adds the same two to every agent it
 * starts), and with auto memory off, so the user's settings, plugins, hooks,
 * MCP servers and CLAUDE.md do not load; the builtin plugins and skills of
 * the Claude Code release, and the features of the signed-in account, do.
 * `kind` says whose profile: `dedicated` (MIHENK_CLAUDE_CONFIG_DIR, a
 * profile kept for Mihenk) or `personal` (the person's, with those flags).
 */

/** The flags that keep the person's own setup out of a Claude Code run. */
export const ISOLATION_FLAGS = ['--setting-sources', 'project,local', '--strict-mcp-config'] as const;
/** The environment that keeps auto memory out (nothing remembered from or for another attempt). */
export const ISOLATION_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as const;

export type ProfileEvidence = {
  kind: 'dedicated' | 'personal';
  /** Where it was read from. */
  source: 'init' | 'transcripts' | 'none';
  isolation: string[];
  loaded: {
    /** Plugins that are not Claude Code's builtin ones. */
    plugins: number;
    pluginNames: string[];
    builtinPlugins: number;
    mcpServers: string[];
    hooks: number | 'unknown';
    hookNames: string[];
    /** A user CLAUDE.md exists and the user setting source was on. */
    userMemory: boolean;
    skills: number;
    autoMemory: boolean | 'unknown';
  };
  /** sha256 over what loaded (sorted names), to compare two attempts at a glance. */
  hash: string;
};

function hashOf(parts: Record<string, string[]>): string {
  return sha256(JSON.stringify(Object.keys(parts).sort().map((k) => [k, [...parts[k]!].sort()])));
}

/** From a Claude Code `system`/`init` event and the hooks it reported starting. */
export function profileFromInit(init: Record<string, unknown> | null, hooksStarted: string[], o: { kind: ProfileEvidence['kind']; configDir: string; isolation: string[] }): ProfileEvidence {
  const list = (k: string): unknown[] => (init && Array.isArray(init[k]) ? (init[k] as unknown[]) : []);
  const plugins = list('plugins') as { name?: string; path?: string }[];
  const own = plugins.filter((p) => p.path !== 'builtin').map((p) => String(p.name));
  const mcp = (list('mcp_servers') as { name?: string }[]).map((m) => String(m.name));
  const skills = list('skills').map(String);
  const memory = init?.memory_paths as Record<string, unknown> | null | undefined;
  const userSource = !o.isolation.includes('project,local');
  const loaded: ProfileEvidence['loaded'] = {
    plugins: own.length,
    pluginNames: own,
    builtinPlugins: plugins.length - own.length,
    mcpServers: mcp,
    hooks: init ? hooksStarted.length : 'unknown',
    hookNames: [...new Set(hooksStarted)],
    userMemory: userSource && exists(path.join(o.configDir, 'CLAUDE.md')),
    skills: skills.length,
    autoMemory: init ? !!(memory && memory.auto) : 'unknown',
  };
  return {
    kind: o.kind,
    source: init ? 'init' : 'none',
    isolation: o.isolation,
    loaded,
    hash: hashOf({ plugins: own, mcp, skills, hooks: loaded.hookNames, tools: list('tools').map(String) }),
  };
}

async function walkJsonl(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out.sort();
}

/**
 * From Claude Code transcripts (Lonca's agents leave no init event Mihenk can
 * read): hooks that ran (`hook_*` attachments), skills listed, MCP tools
 * offered, plugins seen as the prefixes of skills and agents, and whether a
 * user CLAUDE.md's path appears in what the session was given.
 */
export async function profileFromTranscripts(dir: string, o: { kind: ProfileEvidence['kind']; configDir: string; isolation: string[] }): Promise<ProfileEvidence> {
  const hooks: string[] = [];
  const skills = new Set<string>();
  const mcp = new Set<string>();
  const plugins = new Set<string>();
  let userMemory = false;
  let seen = 0;
  const userMd = path.join(o.configDir, 'CLAUDE.md');
  for (const f of await walkJsonl(dir)) {
    for (const line of (await readFile(f, 'utf8')).split('\n')) {
      if (!line.startsWith('{')) continue;
      if (line.includes(userMd)) userMemory = true;
      if (!line.includes('"attachment"') && !line.includes('mcp__')) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const a = ev.attachment as Record<string, unknown> | undefined;
      if (a && typeof a.type === 'string') {
        seen++;
        if (a.type.startsWith('hook_') && typeof a.hookName === 'string') hooks.push(a.hookName);
        if (a.type === 'skill_listing' && typeof a.content === 'string') {
          for (const m of a.content.matchAll(/^- ([^:\s][^:\n]*?(?::[^:\s\n]+)?):/gm)) {
            skills.add(m[1]!);
            if (m[1]!.includes(':')) plugins.add(m[1]!.split(':')[0]!);
          }
        }
        if (a.type === 'agent_listing_delta' && Array.isArray(a.addedTypes)) for (const t of a.addedTypes as string[]) if (t.includes(':')) plugins.add(t.split(':')[0]!);
        if (a.type === 'deferred_tools_delta' && Array.isArray(a.addedNames)) {
          for (const t of a.addedNames as string[]) {
            const m = /^mcp__(.+?)__/.exec(t);
            if (m) mcp.add(m[1]!);
          }
        }
      }
    }
  }
  const hookNames = [...new Set(hooks)];
  return {
    kind: o.kind,
    source: seen ? 'transcripts' : 'none',
    isolation: o.isolation,
    loaded: {
      plugins: plugins.size,
      pluginNames: [...plugins].sort(),
      builtinPlugins: 0,
      mcpServers: [...mcp].sort(),
      hooks: seen ? hooks.length : 'unknown',
      hookNames,
      userMemory,
      skills: skills.size,
      autoMemory: 'unknown',
    },
    hash: hashOf({ plugins: [...plugins], mcp: [...mcp], skills: [...skills], hooks: hookNames }),
  };
}
