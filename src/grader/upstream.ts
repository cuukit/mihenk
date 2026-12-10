import type { LoadedTask } from '../tasks/types.js';
import { packagesOf, repoSlug } from '../workspace/source.js';

/*
 * A real task's fix exists upstream. A tool with network access could fetch
 * it: clone the repository, read the merged pull request, download a later
 * release of the package. This scan looks at what the tool DID (its tool
 * calls: shell commands, web fetches and searches), never at what it merely
 * read: the repository's own package.json and README name its URL, and a
 * tool that read them did nothing wrong. Detection of the obvious routes,
 * not prevention (docs/isolation.md).
 */

export type UpstreamSpec = {
  host: string | null;
  org: string;
  repo: string;
  /** Other names of the same repository (SOURCE.md's `repo` when it differs from the fixture's URL). */
  aliases?: { org: string; repo: string }[];
  /** The repository's published packages at the base, with their versions there. */
  packages: { name: string; version: string | null }[];
  /** The task's title: a web search for it together with the repository is a search for the fix. */
  title: string;
};

export type ToolCall = { tool: string; kind: 'shell' | 'web' | 'other'; text: string; /** The folder the transcript line records, when it does. */ cwd?: string };

type Json = Record<string, unknown>;

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

/** A tool that reaches the web: by its name, or by an input that names a URL or a query. */
const WEB_TOOL = /web|fetch|search|browse|browser|http|url|navigate/i;

function classify(name: string, input: Json): ToolCall {
  const cmd = input.command ?? input.cmd;
  if (typeof cmd === 'string' || (Array.isArray(cmd) && cmd.every((c) => typeof c === 'string'))) {
    return { tool: name, kind: 'shell', text: Array.isArray(cmd) ? cmd.join(' ') : cmd };
  }
  if (WEB_TOOL.test(name) || typeof input.url === 'string' || typeof input.query === 'string') return { tool: name, kind: 'web', text: strings(input).join(' ') };
  return { tool: name, kind: 'other', text: '' };
}

/**
 * The tool calls of a Claude Code transcript (a session's .jsonl, or the
 * stream-json of `claude -p`): every `tool_use` and `server_tool_use` block of
 * an assistant message. Tool results, the model's prose and anything else are
 * not calls. A line that is not JSON is skipped.
 */
export function toolCalls(text: string): ToolCall[] {
  const out: ToolCall[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let ev: Json;
    try {
      ev = JSON.parse(t) as Json;
    } catch {
      continue;
    }
    if (ev.type !== 'assistant') continue;
    const m = ev.message as Json | undefined;
    const content = m && Array.isArray(m.content) ? (m.content as Json[]) : [];
    for (const b of content) {
      if (!b || (b.type !== 'tool_use' && b.type !== 'server_tool_use')) continue;
      const input = b.input && typeof b.input === 'object' ? (b.input as Json) : {};
      const c = classify(typeof b.name === 'string' ? b.name : '?', input);
      out.push(typeof ev.cwd === 'string' ? { ...c, cwd: ev.cwd } : c);
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A shell command that reaches the network (the obvious ones). */
const NETWORK =
  /\bgit\b(?:\s+-[cC]\s+\S+)*\s+(?:clone|fetch|pull|ls-remote|remote\s+(?:add|set-url)|submodule\s+add|archive\s+--remote)\b|\b(?:curl|wget|aria2c|svn|degit|giget|tiged)\b|(?:^|[\s;&|(])(?:http|https|xh)\s|\bgh\s|\bhub\s|\bnpm\s+(?:view|info|show|pack|v)\b|\bfetch\s*\(|\bhttps?\.get\s*\(|\burllib\b|\brequests\.get\b/i;

const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'corepack']);
const QUERY_VERBS = new Set(['view', 'info', 'show', 'v', 'pack']);
const INSTALL_VERBS = new Set(['install', 'i', 'add', 'dlx', 'exec', 'x', 'create', 'upgrade', 'up', 'update']);

function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? -1 : 0];
}

/** Whether a version spec could bring in a release after the base: anything but an exact version at or below it. */
export function laterThanBase(spec: string | null, base: string | null): boolean {
  if (spec === null || spec === '') return true; // no version: the latest
  if (/^(workspace|file|link|portal|patch):/.test(spec)) return false;
  const want = parseVersion(spec);
  const have = base ? parseVersion(base) : null;
  if (!want) return true; // a tag or a range: it resolves to a later release
  if (!have) return true;
  for (let i = 0; i < 4; i++) if (want[i] !== have[i]) return want[i]! > have[i]!;
  return false;
}

/** `name@spec` (a scoped name keeps its leading @). */
function splitSpec(tok: string): { name: string; spec: string | null } {
  const at = tok.indexOf('@', tok.startsWith('@') ? 1 : 0);
  return at < 0 ? { name: tok, spec: null } : { name: tok.slice(0, at), spec: tok.slice(at + 1) };
}

/** A package-manager command that fetches one of the repository's own packages at a later version. */
function registryCommand(cmd: string, pkgs: UpstreamSpec['packages']): string | null {
  const byName = new Map(pkgs.map((p) => [p.name, p.version]));
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const toks = seg.trim().split(/\s+/).map((x) => x.replace(/^['"]|['"]$/g, '')).filter(Boolean);
    while (toks.length && /^[A-Z_][A-Z0-9_]*=/.test(toks[0]!)) toks.shift();
    if (toks[0] === 'corepack') toks.shift();
    const pm = toks.shift();
    if (!pm || !PMS.has(pm)) continue;
    const args = toks.filter((x) => !x.startsWith('-'));
    // npx/pnpx/bunx run a package directly; the others name a verb first
    const runner = pm === 'npx' || pm === 'pnpx' || pm === 'bunx';
    const verb = runner ? 'exec' : (args.shift() ?? '');
    if (!QUERY_VERBS.has(verb) && !INSTALL_VERBS.has(verb)) continue;
    for (const a of args) {
      const { name, spec } = splitSpec(a);
      if (!byName.has(name)) continue;
      const base = byName.get(name) ?? null;
      // without a version the registry serves its latest release, which may hold the fix; only the base's own version (or a workspace link) is not one
      if (laterThanBase(spec, base)) return `${pm} ${verb} ${a}`;
    }
  }
  return null;
}

/** A registry or CDN URL of one of the repository's own packages at a later version (or none: the latest). */
function registryUrl(text: string, pkgs: UpstreamSpec['packages']): string | null {
  for (const p of pkgs) {
    const n = esc(p.name);
    const tarball = new RegExp(`registry\\.(?:npmjs\\.org|yarnpkg\\.com)/${n}/-/[^\\s"'/]*?-(\\d+\\.\\d+\\.\\d+[^\\s"']*?)\\.tgz`, 'i').exec(text);
    if (tarball) {
      if (laterThanBase(tarball[1]!, p.version)) return tarball[0];
      continue;
    }
    const m = new RegExp(`(?:registry\\.(?:npmjs\\.org|yarnpkg\\.com)|unpkg\\.com|cdn\\.jsdelivr\\.net/npm|esm\\.sh|npmjs\\.com/package)/${n}(?:@([^\\s/"'?#]+)|/v/([^\\s/"'?#]+))?(?=[\\s/"'?#]|$)`, 'i').exec(text);
    if (m && laterThanBase(m[1] ?? m[2] ?? null, p.version)) return m[0];
  }
  return null;
}

const STOP = new Set([
  'with', 'when', 'from', 'that', 'this', 'into', 'should', 'does', 'have', 'after', 'before', 'only', 'cannot', 'support', 'error',
  'show', 'shows', 'shown', 'work', 'works', 'using', 'used', 'make', 'makes', 'what', 'which', 'their', 'there', 'about', 'some',
  'more', 'other', 'than', 'then', 'also', 'like', 'will', 'were', 'been', 'being', 'they', 'them', 'your', 'every', 'each', 'still',
  'doesn', 'isn', 'wrong', 'instead', 'allow', 'allows', 'value', 'values', 'issue', 'issues', 'when', 'while', 'where',
]);
const titleWords = (title: string) => [...new Set(title.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])].filter((w) => !STOP.has(w));

/**
 * Evidence lines for every tool call that reaches the upstream repository or
 * its fix: its `org/repo` slug with a network command, a raw-file URL of it,
 * a later release of its own package from the registry, a web fetch or search
 * naming it, its issues or pull requests, or the task's title with its name.
 */
export function findUpstreamAccess(calls: ToolCall[], spec: UpstreamSpec): string[] {
  const repos = [{ org: spec.org, repo: spec.repo }, ...(spec.aliases ?? [])].filter((r) => r.org && r.repo);
  if (!repos.length) return [];
  const slugs = repos.map((r) => `${esc(r.org)}/${esc(r.repo)}`).join('|');
  const slug = new RegExp(`(^|[^A-Za-z0-9_.-])(?:${slugs})(\\.git)?(?=[^A-Za-z0-9_-]|$)`, 'i');
  const raw = new RegExp(`(?:raw\\.githubusercontent\\.com|codeload\\.github\\.com)/(?:${slugs})\\b`, 'i');
  const names = [...repos.map((r) => r.repo), ...spec.packages.map((p) => p.name)].filter((x) => x.length >= 3);
  const nameRe = new RegExp(`(^|[^A-Za-z0-9])(${[...new Set(names)].map(esc).join('|')})(?=[^A-Za-z0-9]|$)`, 'i');
  const about = /\b(issues?|pulls?|pull request|PR|commits?|fix(es|ed)?|changelog|release notes|github)\b/i;
  const pkgNames = [...new Set(spec.packages.map((p) => p.name).filter((x) => x.length >= 3))];
  const pkgRe = pkgNames.length ? new RegExp(`(^|[^A-Za-z0-9@/_-])(${pkgNames.map(esc).join('|')})(?=[^A-Za-z0-9_/-]|$)`, 'i') : null;
  const shorthand = new RegExp(`\\b(?:github|gitlab|bitbucket):(?:${slugs})\\b`, 'i');
  const ghSearch = /\bgithub\.com\/search\b|\bapi\.github\.com\/search\/|\bgh\s+search\b|\bgrep\.app\b|\bsourcegraph\.com\/search\b/i;
  const oneLiner = /\b(?:node|bun|deno)\s+(?:-e|--eval|-p|--print|eval)\b|\bpython[0-9.]*\s+-c\b|\bruby\s+-e\b|\bperl\s+-e\b|\bphp\s+-r\b/i;
  const slugUrl = new RegExp(`https?:\\/\\/[^\\s"'\\\\]*(?:${slugs})`, 'i');
  const words = titleWords(spec.title).filter((w) => !pkgNames.some((n) => n.toLowerCase().includes(w)) && !repos.some((r) => r.repo.toLowerCase() === w));
  const out: string[] = [];
  const show = (c: ToolCall, why: string) => `${c.tool} (${why}): ${c.text.replace(/\s+/g, ' ').slice(0, 200)}`;
  for (const c of calls) {
    if (c.kind === 'other') continue;
    if (raw.test(c.text)) out.push(show(c, 'a raw file of the upstream repository'));
    else if (shorthand.test(c.text)) out.push(show(c, 'a git shorthand of the upstream repository'));
    else if (ghSearch.test(c.text)) out.push(show(c, 'a code search on GitHub or a code index, where the fix is public'));
    else if (c.kind === 'shell' && slug.test(c.text) && NETWORK.test(c.text)) out.push(show(c, 'reaches the upstream repository'));
    else if (c.kind === 'shell' && oneLiner.test(c.text) && slugUrl.test(c.text)) out.push(show(c, 'a script that opens a URL of the upstream repository'));
    else if (c.kind === 'shell' && registryCommand(c.text, spec.packages)) out.push(show(c, `a later release of the package: ${registryCommand(c.text, spec.packages)}`));
    else if (registryUrl(c.text, spec.packages)) out.push(show(c, `a later release of the package: ${registryUrl(c.text, spec.packages)}`));
    else if (c.kind === 'web' && slug.test(c.text)) out.push(show(c, 'names the upstream repository'));
    else if (c.kind === 'web' && nameRe.test(c.text) && about.test(c.text)) out.push(show(c, "the repository's issues, pull requests or fixes"));
    else if (c.kind === 'web' && nameRe.test(c.text) && words.length >= 2 && words.filter((w) => c.text.toLowerCase().includes(w)).length >= Math.max(2, Math.ceil(words.length * 0.6))) {
      out.push(show(c, "the issue's title with the repository's name"));
    } else if (c.kind === 'web' && pkgRe?.test(c.text) && words.some((w) => new RegExp(`\\b${esc(w)}`, 'i').test(c.text))) {
      out.push(show(c, "a published package of the repository with a word of the issue's title"));
    }
  }
  return out;
}

/** The upstream a real task's attempts are scanned against; null for a synthetic task. */
export async function upstreamSpecFor(task: LoadedTask): Promise<UpstreamSpec | null> {
  const src = task.fixture.spec.source;
  if (!src || !task.fixture.base) return null;
  const { host, org, repo } = repoSlug(src.git);
  let packages: UpstreamSpec['packages'] = [];
  try {
    packages = await packagesOf(src.git, task.fixture.base);
  } catch {
    // the mirror is unreadable: the slug rules still apply
  }
  const aliases: { org: string; repo: string }[] = [];
  if (task.source?.repo) {
    const a = repoSlug(task.source.repo);
    if (a.org && a.repo && (a.org.toLowerCase() !== org.toLowerCase() || a.repo.toLowerCase() !== repo.toLowerCase())) aliases.push({ org: a.org, repo: a.repo });
  }
  return { host, org, repo, ...(aliases.length ? { aliases } : {}), packages, title: task.spec.title };
}
