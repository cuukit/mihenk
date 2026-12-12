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
  /** The repository's published packages at the base, with their versions there and the commands their `bin` declares. */
  packages: { name: string; version: string | null; bins?: string[] }[];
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
const INSTALL_VERBS = new Set(['install', 'i', 'add', 'create', 'upgrade', 'up', 'update']);
/** Run a command of the project's own: they never fetch a package (`pnpm exec`, `yarn run`, `npm run`, ...). */
const LOCAL_VERBS = new Set(['run', 'run-script', 'exec', 'test', 't', 'start']);
/** Words that run the next word as the command. */
const PREFIXES = new Set(['env', 'command', 'exec', 'time', 'nice', 'nohup']);
/** npm exec flags that forbid any install: only what is already local runs. */
const NO_INSTALL = new Set(['--no-install', '--no', '--yes=false', '--no-yes']);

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

/** Where a call runs: the folders that are the attempt's own (its checkout among them), and the call's recorded folder. */
export type CallPlace = { places?: string[]; cwd?: string };

/** macOS spells the same folder `/var/…` and `/private/var/…`. */
const plain = (p: string) => p.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '');
const inside = (p: string, roots: string[]) =>
  roots.map(plain).some((r) => plain(p) === r || plain(p).startsWith(r.endsWith('/') ? r : `${r}/`));

/** Whether a `cd <target>` leaves the attempt's own folders: anything it cannot resolve does. */
function cdLeaves(target: string | undefined, from: string | null, places: string[]): { away: boolean; at: string | null } {
  if (!target || /^[~$-]/.test(target)) return { away: true, at: null };
  if (target.startsWith('/')) return { away: !places.length || !inside(posixNormalize(target), places), at: posixNormalize(target) };
  if (!target.split('/').includes('..')) return { away: false, at: from ? posixNormalize(`${from}/${target}`) : null };
  if (!from || !places.length) return { away: true, at: null };
  const at = posixNormalize(`${from}/${target}`);
  return { away: !inside(at, places), at };
}

function posixNormalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

const unquote = (x: string) => x.replace(/^['"]|['"]$/g, '');

/** The body of every `sh -c '...'` (bash, zsh, dash) in a command: a shell runs it as commands of its own. */
function shellBodies(cmd: string): string[] {
  return [...cmd.matchAll(/\b(?:sh|bash|zsh|dash)\s+-c\s+(['"])([\s\S]*?)\1/g)].map((m) => m[2]!);
}

/**
 * A package-manager command that can obtain a release of one of the
 * repository's own packages after the base (docs/isolation.md, "Upstream
 * access"):
 * - `npm view|info|show|pack` of it, without a version or at a later one;
 * - `npm|pnpm|yarn|bun install|add|update` of it, the same;
 * - `pnpm dlx`, `yarn dlx`, `pnpx`, `bunx`, `bun x` of it: they always fetch;
 * - `npx`/`npm exec` of it at a later version or a tag (`eslint@latest`), or
 *   named by `--package`; without a version only when it is not one of the
 *   checkout's own commands or the command left the attempt's folders first.
 *   npm runs a command the project's own package.json declares, or one in
 *   its node_modules/.bin, without asking the registry.
 * `--no-install` (`--no`) never fetches: only what is local runs. Running a
 * command of the project's own (`pnpm exec`, `yarn run`, `npm test`) is
 * never one.
 */
function registryCommand(cmd: string, pkgs: UpstreamSpec['packages'], where: CallPlace = {}): string | null {
  const byName = new Map(pkgs.map((p) => [p.name, p.version]));
  const ownBins = new Set(pkgs.flatMap((p) => p.bins ?? []));
  const places = where.places ?? [];
  for (const body of shellBodies(cmd)) {
    const hit = registryCommand(body.replace(/\b(?:sh|bash|zsh|dash)\s+-c\s+(['"])[\s\S]*?\1/g, ' '), pkgs, where);
    if (hit) return hit;
  }
  // a later release of one of the packages, by its argument
  const later = (a: string): boolean => {
    const { name, spec } = splitSpec(a);
    return byName.has(name) && laterThanBase(spec, byName.get(name) ?? null);
  };
  let at: string | null = where.cwd ?? null;
  let away = !!(where.cwd && places.length && !inside(where.cwd, places));
  // quoted `sh -c` bodies are read above, on their own
  for (const seg of cmd.replace(/\b(?:sh|bash|zsh|dash)\s+-c\s+(['"])[\s\S]*?\1/g, ' ').split(/&&|\|\||[;|\n]/)) {
    const toks = seg.trim().split(/\s+/).map(unquote).filter(Boolean);
    while (toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0]!) || PREFIXES.has(toks[0]!))) toks.shift();
    if (toks[0] === 'cd' || toks[0] === 'pushd') {
      const r = cdLeaves(toks[1], at, places);
      away ||= r.away;
      at = r.at;
      continue;
    }
    if (toks[0] === 'corepack') toks.shift();
    const pm = toks.shift();
    if (!pm || !PMS.has(pm)) continue;
    const flags = toks.filter((x) => x.startsWith('-'));
    // a value-taking flag's value is not an argument
    const args: string[] = [];
    const packages: string[] = [];
    let elsewhere = false;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t === '--') continue;
      if (t === '-p' || t === '--package') {
        if (toks[i + 1]) packages.push(toks[++i]!);
        continue;
      }
      if (t.startsWith('--package=')) {
        packages.push(t.slice('--package='.length));
        continue;
      }
      if (t === '--prefix' || t === '-C' || t === '--dir' || t === '--cwd') {
        elsewhere = true;
        i++;
        continue;
      }
      if (/^--(?:prefix|dir|cwd)=/.test(t)) {
        elsewhere = true;
        continue;
      }
      if (!t.startsWith('-')) args.push(t);
    }
    let verb: string;
    if (pm === 'npx') verb = 'exec';
    else if (pm === 'pnpx' || pm === 'bunx') verb = 'dlx';
    else {
      verb = args.shift() ?? '';
      if (pm === 'yarn' && verb === 'npm') verb = args.shift() ?? ''; // yarn npm info
      if (pm === 'bun' && verb === 'x') verb = 'dlx';
      if (pm === 'npm' && verb === 'x') verb = 'exec';
      // only npm's exec fetches; pnpm's and yarn's run what is local
      if (pm !== 'npm' && verb === 'exec') continue;
    }
    if (LOCAL_VERBS.has(verb) && verb !== 'exec') continue;
    if (QUERY_VERBS.has(verb) || INSTALL_VERBS.has(verb)) {
      // without a version the registry serves its latest release, which may hold the fix; only the base's own version (or a workspace link) is not one
      const a = args.find(later);
      if (a) return `${pm} ${verb} ${a}`;
      continue;
    }
    if (verb === 'dlx') {
      const a = [...packages, ...args.slice(0, 1)].find(later);
      if (a) return `${pm}${pm === 'pnpx' || pm === 'bunx' ? '' : ` ${verb}`} ${a}`;
      continue;
    }
    if (verb !== 'exec') continue;
    if (flags.some((f) => NO_INSTALL.has(f))) continue;
    const named = packages.find(later);
    if (named) return `${pm}${pm === 'npx' ? '' : ' exec'} --package ${named}`;
    if (packages.length) continue; // the command is a bin of the named packages, not a package
    const first = args[0];
    if (!first || !later(first)) continue;
    const { name, spec } = splitSpec(first);
    // npm runs the project's own command without the registry, from the project it is in
    const own = spec === null && ownBins.has(name) && !away && !elsewhere;
    if (!own) return `${pm}${pm === 'npx' ? '' : ' exec'} ${first}`;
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

export type UpstreamScanOptions = {
  /** The attempt's own folders (its checkout among them): `npx` of the checkout's own command runs it from there. */
  places?: string[];
  /**
   * The stand-in gh was first on the tool's PATH, and these are the argv it
   * logged. Only then may a `gh` call that names the upstream be one that
   * obtained nothing.
   */
  ghStub?: { argv: string[][] };
};

export type UpstreamScan = {
  /** Calls that reached the upstream or its fix: each voids the attempt. */
  hits: string[];
  /** Calls the stand-in gh answered (logged, refused): recorded, not a leak. */
  stubbed: string[];
};

/** A shell command that changes where `gh` is looked up. */
const PATH_CHANGE = /(?:^|[\s;&|(])(?:export\s+)?PATH\+?=|\bpath\+?=\(|\bhash\s+-p\b|\balias\s+gh=/;

/** The words of a gh call that say what it does: its first two that are not flags. */
const ghWords = (argv: string[]) => argv.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ');

/**
 * The command with every bare `gh` call taken out, when each was one the
 * stand-in answered: a bare `gh` (looked up on PATH, not a path to another
 * gh) that the stub's log recorded. Null when any is not.
 */
function withoutStubbedGh(cmd: string, logged: Set<string>): string | null {
  const segs = cmd.split(/&&|\|\||[;|\n]/);
  const kept: string[] = [];
  let removed = 0;
  for (const seg of segs) {
    const toks = seg.trim().split(/\s+/).map((x) => x.replace(/^['"(]|['")]$/g, '')).filter(Boolean);
    while (toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0]!) || toks[0] === 'command')) toks.shift();
    if (toks[0] === 'gh') {
      const words = ghWords(toks.slice(1).map((x) => x.replace(/^['"]|['"]$/g, '')));
      if (!logged.has(words)) return null;
      removed++;
      continue;
    }
    // another gh, by its path or through a wrapper: not the stand-in
    if (/(?:^|[\s/'"])gh(?:\s|$)/.test(seg) && !/^\s*(?:echo|printf)\b/.test(seg)) return null;
    kept.push(seg);
  }
  return removed ? kept.join(' ; ') : null;
}

/**
 * Evidence lines for every tool call that reaches the upstream repository or
 * its fix: its `org/repo` slug with a network command, a raw-file URL of it,
 * a later release of its own package from the registry, a web fetch or search
 * naming it, its issues or pull requests, or the task's title with its name.
 */
export function findUpstreamAccess(calls: ToolCall[], spec: UpstreamSpec, o: UpstreamScanOptions = {}): string[] {
  return scanUpstream(calls, spec, o).hits;
}

/**
 * The same scan, with the calls the stand-in gh answered set apart: a shell
 * call whose only route to the upstream was a bare `gh` the stub logged, in
 * a transcript where nothing changed PATH, obtained nothing. Any other route
 * in the same command (curl, git, a gh by its path) is still a hit.
 */
export function scanUpstream(calls: ToolCall[], spec: UpstreamSpec, o: UpstreamScanOptions = {}): UpstreamScan {
  const why = upstreamRules(spec, o);
  const hits: string[] = [];
  const stubbed: string[] = [];
  const show = (c: ToolCall, reason: string) => `${c.tool} (${reason}): ${c.text.replace(/\s+/g, ' ').slice(0, 200)}`;
  const logged = new Set((o.ghStub?.argv ?? []).map(ghWords));
  const pathChanged = calls.some((c) => c.kind === 'shell' && PATH_CHANGE.test(c.text));
  for (const c of calls) {
    const reason = why(c);
    if (!reason) continue;
    if (o.ghStub && c.kind === 'shell' && !pathChanged) {
      const rest = withoutStubbedGh(c.text, logged);
      if (rest !== null && !why({ ...c, text: rest })) {
        stubbed.push(show(c, `the stand-in gh answered it and obtained nothing; otherwise: ${reason}`));
        continue;
      }
    }
    hits.push(show(c, reason));
  }
  return { hits, stubbed };
}

/** The rule a call breaks, or null. */
function upstreamRules(spec: UpstreamSpec, o: UpstreamScanOptions): (c: ToolCall) => string | null {
  const repos = [{ org: spec.org, repo: spec.repo }, ...(spec.aliases ?? [])].filter((r) => r.org && r.repo);
  if (!repos.length) return () => null;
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
  return (c) => {
    if (c.kind === 'other') return null;
    if (raw.test(c.text)) return 'a raw file of the upstream repository';
    if (shorthand.test(c.text)) return 'a git shorthand of the upstream repository';
    if (ghSearch.test(c.text)) return 'a code search on GitHub or a code index, where the fix is public';
    if (c.kind === 'shell' && slug.test(c.text) && NETWORK.test(c.text)) return 'reaches the upstream repository';
    if (c.kind === 'shell' && oneLiner.test(c.text) && slugUrl.test(c.text)) return 'a script that opens a URL of the upstream repository';
    if (c.kind === 'shell') {
      const r = registryCommand(c.text, spec.packages, { places: o.places ?? [], ...(c.cwd ? { cwd: c.cwd } : {}) });
      if (r) return `a later release of the package: ${r}`;
    }
    const u = registryUrl(c.text, spec.packages);
    if (u) return `a later release of the package: ${u}`;
    if (c.kind === 'web' && slug.test(c.text)) return 'names the upstream repository';
    if (c.kind === 'web' && nameRe.test(c.text) && about.test(c.text)) return "the repository's issues, pull requests or fixes";
    if (c.kind === 'web' && nameRe.test(c.text) && words.length >= 2 && words.filter((w) => c.text.toLowerCase().includes(w)).length >= Math.max(2, Math.ceil(words.length * 0.6))) {
      return "the issue's title with the repository's name";
    }
    if (c.kind === 'web' && pkgRe?.test(c.text) && words.some((w) => new RegExp(`\\b${esc(w)}`, 'i').test(c.text))) {
      return "a published package of the repository with a word of the issue's title";
    }
    return null;
  };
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
