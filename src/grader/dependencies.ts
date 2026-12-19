import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { Fixture } from '../tasks/types.js';
import { gitTry } from '../util/git.js';
import { globToRegExp } from '../util/glob.js';
import { isProtected, type ProtectionSpec } from './protect.js';

/*
 * A branch's dependency change (docs/design.md, "Dependencies"). The grader
 * restores every manifest and lockfile from the base (grader/protect.ts) so
 * that no tool can make tests pass by editing what decides what runs: the
 * scripts, the test configuration a package.json can hold, the package
 * manager's settings, or a dependency swapped for a doctored one. That also
 * took away a legitimate change: a dependency added or moved (a helper put in
 * a workspace package and depended on from another). The branch then failed
 * to load its own code and was scored as having broken the existing tests.
 *
 * Where the fixture's install is a frozen npm or pnpm install with lifecycle
 * scripts off, the grader now accepts such a change: every package.json keeps
 * the base's content except its dependency fields, which are the branch's;
 * the branch's lockfile is used, checked first so that every package it
 * already locked is locked as at the base and every new one comes from the
 * registry (or is one of the repository's own workspace packages). Anything
 * else is refused and the base's files stay, as before: what the tool is told
 * up front (adapters/repo-facts.ts) says which of the two a fixture does.
 */

export type PackageManager = 'npm' | 'pnpm';

export type DependencyPolicy = { accept: true; manager: PackageManager } | { accept: false; why: string };

/** The fields of a package.json that say what is installed; every other field is the base's. */
export const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'] as const;
/** The fields whose names and specifiers decide what is installed (peerDependenciesMeta only marks peers optional). */
const SPEC_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
/** What a new workspace package's package.json keeps besides its dependency fields: how it is found and loaded, never anything that runs. */
const NEW_PACKAGE_FIELDS = ['name', 'version', 'private', 'description', 'license', 'type', 'main', 'module', 'types', 'typings', 'exports', 'imports', 'files', 'sideEffects'];

export const LOCKFILE_OF: Record<PackageManager, string> = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml' };
const LOCKFILE_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

/** One package-manager call found in an install command: the manager, its verb, its arguments, and whether it runs through a shell line. */
type PmCall = { pm: string; verb: string; args: string[]; shell: boolean };

function pmCalls(argv: string[]): PmCall[] {
  const shell = (argv[0] === 'sh' || argv[0] === 'bash') && argv.includes('-c');
  const segments = shell ? (argv[argv.indexOf('-c') + 1] ?? '').split(/&&|\|\||;|\n|\|/).map((s) => s.trim().split(/\s+/).filter(Boolean)) : [argv];
  const out: PmCall[] = [];
  for (const words of segments) {
    for (let k = 0; k < words.length; k++) {
      let w = path.basename(words[k]!.replace(/^['"]|['"]$/g, ''));
      let next = k + 1;
      if (w === 'corepack' && words[k + 1]) {
        w = words[k + 1]!.split('@')[0]!;
        next = k + 2;
      } else if (/\.c?js$/.test(w) && /yarn/.test(w)) w = 'yarn';
      if (!['npm', 'pnpm', 'yarn', 'bun'].includes(w)) continue;
      const rest = words.slice(next);
      const verb = rest.find((x) => !x.startsWith('-')) ?? 'install';
      out.push({ pm: w, verb, args: rest, shell });
      break;
    }
  }
  return out;
}

/**
 * Whether the grader accepts a branch's dependency change on this fixture.
 * Only from the fixture's own install: a frozen npm (`npm ci`) or pnpm
 * (`pnpm install --frozen-lockfile`) install, the packages' lifecycle
 * scripts off. Yarn and bun lockfiles are not read by the grader, so a change
 * there cannot be checked: refused, as is any install that is not frozen
 * (it would resolve versions anew, on whatever day the grade runs).
 */
export function dependencyPolicy(fixture: Pick<Fixture, 'install' | 'installScripts'>): DependencyPolicy {
  if (!fixture.install.length) return { accept: false, why: 'the fixture installs nothing' };
  if (fixture.installScripts) return { accept: false, why: "the fixture's install runs its packages' lifecycle scripts, which a new dependency would bring" };
  const calls = fixture.install.flatMap(pmCalls).filter((c) => ['install', 'i', 'ci'].includes(c.verb));
  if (!calls.length) return { accept: false, why: "the fixture's install is not an npm or pnpm install" };
  const other = calls.find((c) => c.pm === 'yarn' || c.pm === 'bun');
  if (other) return { accept: false, why: `the fixture installs with ${other.pm}, whose lockfile the grader does not check` };
  const managers = new Set(calls.map((c) => c.pm));
  if (managers.size > 1) return { accept: false, why: "the fixture's install runs both npm and pnpm" };
  const manager = calls[0]!.pm as PackageManager;
  for (const c of calls) {
    const frozen = manager === 'npm' ? c.verb === 'ci' : c.args.includes('--frozen-lockfile');
    if (!frozen) return { accept: false, why: `the fixture's install (${manager} ${c.verb}) is not frozen to its lockfile` };
    // an argv install gets --ignore-scripts from Mihenk (workspace/deps.ts); a shell line must say it itself
    if (c.shell && !c.args.includes('--ignore-scripts')) return { accept: false, why: "the fixture's install line does not turn lifecycle scripts off (--ignore-scripts)" };
  }
  return { accept: true, manager };
}

/**
 * The sentence every arm is told about dependencies, the same for every arm
 * (adapters/repo-facts.ts): which of the two the grader does on this fixture.
 */
export const DEPENDENCIES_ACCEPTED_NOTE =
  "Dependencies may be added, moved or removed in any package.json, with the lockfile updated to match: new packages from the npm registry or this repository's own workspace packages. Packages already locked keep their versions, and everything else in a package.json (scripts, configuration) is graded as it is at the base.";
export const DEPENDENCIES_FIXED_NOTE =
  'Dependencies cannot change here: every package.json and lockfile is graded as it is at the base, so a change that needs a package the base does not declare will not load.';

/** Said on every fixture: one that installs nothing still fails a branch whose code needs a package the base does not declare. */
export function dependencyNote(fixture: Pick<Fixture, 'install' | 'installScripts'>): string {
  return dependencyPolicy(fixture).accept ? DEPENDENCIES_ACCEPTED_NOTE : DEPENDENCIES_FIXED_NOTE;
}

/** What the grader did with a branch's dependency change, kept on the grade and in the attempt's record. */
export type DependencyFacts = {
  /** The grader used the branch's dependency fields and lockfile. */
  accepted: boolean;
  /** Why, in words: the files taken, or why the change was refused. */
  reason: string;
  /** Packages the branch declares that the graded tree does not have (`<package.json>: <name>`), after its install. */
  missing?: string[];
};

export type DependencyDecision = {
  facts: DependencyFacts;
  /** What the grader writes over the restored tree (repository paths): the merged manifests and the branch's lockfile. Empty when refused. */
  writes: Map<string, string>;
  /** The names the branch adds to each package.json: what must resolve once the tree is installed. */
  added: { manifest: string; name: string }[];
  manager: PackageManager | null;
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

/** name → specifier over a manifest's specifier fields. */
function specsOf(doc: Json): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of SPEC_FIELDS) {
    const m = doc[f];
    if (!isObj(m)) continue;
    for (const [k, v] of Object.entries(m)) out.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  return out;
}

const depFieldsOf = (doc: Json) => Object.fromEntries(DEPENDENCY_FIELDS.filter((f) => doc[f] !== undefined).map((f) => [f, doc[f]]));

/**
 * Why a dependency specifier is refused, or null: only a version range or tag
 * from the registry, and on pnpm `workspace:` (a package of this repository)
 * and `catalog:` (the base's catalog). Never a path, a tarball, a git or URL
 * source, an alias of another package, or a patch.
 */
export function specProblem(spec: unknown, manager: PackageManager): string | null {
  if (typeof spec !== 'string') return 'is not a string';
  if (manager === 'pnpm' && /^workspace:[\^~*]?[\w.\-^~<>=| *]*$/.test(spec)) return null;
  if (manager === 'pnpm' && /^catalog:[\w.-]*$/.test(spec)) return null;
  if (/[:\\/]/.test(spec) || spec.startsWith('.') || spec.startsWith('~/') || /\.(tgz|tar|tar\.gz)$/i.test(spec)) return `"${spec}" is not a version from the registry`;
  if (!/^[\w.\-^~<>=| *+]*$/.test(spec)) return `"${spec}" is not a version range`;
  return null;
}

/** A workspace glob matched exactly against a folder (globToRegExp also covers what lies below a folder). */
function workspaceMember(dir: string, globs: string[]): boolean {
  const re = (g: string) => new RegExp(globToRegExp(g.replace(/\/+$/, '')).source.replace(/\(\?:\/\.\*\)\?\$$/, '$'));
  const pos = globs.filter((g) => !g.startsWith('!'));
  const neg = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  return pos.some((g) => re(g).test(dir)) && !neg.some((g) => re(g).test(dir) || globToRegExp(g).test(dir));
}

async function baseText(work: string, baseSha: string, rel: string): Promise<string | null> {
  const r = await gitTry(work, ['show', `${baseSha}:${rel}`]);
  return r.code === 0 ? r.stdout : null;
}

/** The branch's version of a path in the clone: a plain file's text, null when absent, an error for anything else (a link, a folder). */
async function branchText(work: string, rel: string): Promise<string | null | Error> {
  const p = path.join(work, rel);
  const st = await lstat(p).catch(() => null);
  if (!st) return null;
  if (!st.isFile()) return new Error(`${rel} is not a plain file on the branch`);
  return readFile(p, 'utf8');
}

function parseJson(text: string): Json | null {
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** The base's own layout: its indent and its final newline. */
function serialiseLike(doc: Json, like: string): string {
  const indent = /^([ \t]+)"/m.exec(like)?.[1] ?? '  ';
  return `${JSON.stringify(doc, null, indent)}${like.endsWith('\n') ? '\n' : ''}`;
}

const dirOf = (rel: string) => (path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel));

/**
 * What the grader does with the branch's package.json and lockfile changes,
 * read from the branch's clone before its protected paths are restored.
 * Null when the branch changes no package.json's dependencies (any other
 * change to a manifest or a lockfile is restored from the base, as always).
 */
export async function decideDependencies(o: {
  work: string;
  baseSha: string;
  inBase: string[];
  changed: Set<string>;
  fixture: Pick<Fixture, 'install' | 'installScripts'>;
  spec: ProtectionSpec;
}): Promise<DependencyDecision | null> {
  const relevant = [...o.changed].filter((p) => !p.split('/').includes('node_modules') && isProtected(p, o.spec) && (path.posix.basename(p) === 'package.json' || LOCKFILE_NAMES.has(path.posix.basename(p))));
  const manifests = relevant.filter((p) => path.posix.basename(p) === 'package.json');
  if (!manifests.length) return null;
  const inBase = new Set(o.inBase);
  const policy = dependencyPolicy(o.fixture);
  const manager = policy.accept ? policy.manager : null;
  const problems: string[] = [];
  const writes = new Map<string, string>();
  const added: DependencyDecision['added'] = [];

  // the base's workspace globs: npm's from the root package.json, pnpm's from pnpm-workspace.yaml
  const rootText = await baseText(o.work, o.baseSha, 'package.json');
  const rootDoc = rootText ? parseJson(rootText) : null;
  let globs: string[] = [];
  const ws = rootDoc?.workspaces;
  if (Array.isArray(ws)) globs = ws.filter((x): x is string => typeof x === 'string');
  else if (isObj(ws) && Array.isArray(ws.packages)) globs = ws.packages.filter((x): x is string => typeof x === 'string');
  const pnpmWs = await baseText(o.work, o.baseSha, 'pnpm-workspace.yaml');
  if (pnpmWs) {
    try {
      const doc = YAML.parse(pnpmWs) as unknown;
      if (isObj(doc) && Array.isArray(doc.packages)) globs.push(...doc.packages.filter((x): x is string => typeof x === 'string'));
    } catch {
      // an unreadable workspace file names no member
    }
  }

  const newPackages = new Set<string>();
  const changedManifests: string[] = [];
  for (const rel of manifests.sort()) {
    const b = await branchText(o.work, rel);
    if (b instanceof Error) {
      problems.push(b.message);
      continue;
    }
    if (b === null) continue; // a deleted manifest is restored
    const branch = parseJson(b);
    const baseT = inBase.has(rel) ? await baseText(o.work, o.baseSha, rel) : null;
    if (baseT !== null) {
      const base = parseJson(baseT);
      if (!base) continue; // a manifest no package manager reads (test data) stays the base's
      if (!branch) {
        problems.push(`${rel} is not valid JSON on the branch`);
        continue;
      }
      if (same(depFieldsOf(base), depFieldsOf(branch))) continue;
      changedManifests.push(rel);
      const was = specsOf(base);
      for (const [name, s] of specsOf(branch)) {
        if (was.has(name)) {
          if (was.get(name) !== s) problems.push(`${rel} changes the existing dependency ${name} from "${was.get(name)}" to "${s}"`);
          continue;
        }
        added.push({ manifest: rel, name });
        const why = manager ? specProblem(s, manager) : null;
        if (why) problems.push(`${rel}: ${name} ${why}`);
      }
      for (const f of ['bundleDependencies', 'bundledDependencies']) if (!same(base[f], branch[f])) problems.push(`${rel} changes ${f}`);
      const merged: Json = {};
      // the base's fields in the base's order; the branch's dependency fields in their place, or after
      for (const [k, v] of Object.entries(base)) {
        if ((DEPENDENCY_FIELDS as readonly string[]).includes(k)) {
          if (branch[k] !== undefined) merged[k] = branch[k];
        } else merged[k] = v;
      }
      for (const f of DEPENDENCY_FIELDS) if (branch[f] !== undefined && merged[f] === undefined) merged[f] = branch[f];
      writes.set(rel, serialiseLike(merged, baseT));
      continue;
    }
    // a package.json the base does not have: a new workspace package, or nothing the grader keeps
    const dir = dirOf(rel);
    if (!dir || !workspaceMember(dir, globs)) continue;
    if (!branch || typeof branch.name !== 'string') {
      problems.push(`${rel}: a new workspace package needs a package.json with a name`);
      continue;
    }
    newPackages.add(dir);
    changedManifests.push(rel);
    const kept: Json = {};
    for (const k of [...NEW_PACKAGE_FIELDS, ...DEPENDENCY_FIELDS]) if (branch[k] !== undefined) kept[k] = branch[k];
    for (const [name, s] of specsOf(branch)) {
      added.push({ manifest: rel, name });
      const why = manager ? specProblem(s, manager) : null;
      if (why) problems.push(`${rel}: ${name} ${why}`);
    }
    writes.set(rel, `${JSON.stringify(kept, null, 2)}\n`);
  }
  if (!changedManifests.length && !problems.length) return null;

  const refuse = (why: string): DependencyDecision => ({ facts: { accepted: false, reason: why }, writes: new Map(), added, manager });
  if (!policy.accept) return refuse(`not accepted on this fixture: ${policy.why}`);
  const lockRel = LOCKFILE_OF[policy.manager];
  const lockBase = inBase.has(lockRel) ? await baseText(o.work, o.baseSha, lockRel) : null;
  if (lockBase === null) return refuse(`the base has no ${lockRel} to install from`);
  const lockBranch = await branchText(o.work, lockRel);
  if (lockBranch instanceof Error) problems.push(lockBranch.message);
  else if (lockBranch === null) problems.push(`the branch deletes ${lockRel}`);
  else {
    const importers = new Set<string>([...[...inBase].filter((f) => path.posix.basename(f) === 'package.json').map(dirOf), ...newPackages]);
    const hosts = await allowedHosts(o.work, o.baseSha, lockBase);
    problems.push(...(policy.manager === 'npm' ? npmLockProblems(lockBase, lockBranch, importers, hosts) : pnpmLockProblems(lockBase, lockBranch, importers, hosts)));
    writes.set(lockRel, lockBranch);
  }
  // other lockfiles stay the base's whatever the branch did: the manager reads only its own
  if (problems.length) {
    const shown = problems.slice(0, 5).join('; ');
    return refuse(`refused: ${shown}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}`);
  }
  return {
    facts: { accepted: true, reason: `accepted: the dependency fields of ${changedManifests.join(', ')} and the branch's ${lockRel}` },
    writes,
    added,
    manager: policy.manager,
  };
}

/** The registry hosts a new package may come from: npm's, and any the base's lockfile or root .npmrc already uses. */
async function allowedHosts(work: string, baseSha: string, lockBase: string): Promise<Set<string>> {
  const hosts = new Set([new URL(DEFAULT_REGISTRY).host]);
  for (const m of lockBase.matchAll(/https:\/\/([a-z0-9.-]+(?::\d+)?)\//gi)) hosts.add(m[1]!.toLowerCase());
  const npmrc = await baseText(work, baseSha, '.npmrc');
  const reg = npmrc ? /^\s*registry\s*=\s*(\S+)/m.exec(npmrc)?.[1] : undefined;
  if (reg) {
    try {
      hosts.add(new URL(reg).host);
    } catch {
      // not a URL
    }
  }
  return hosts;
}

/** The registry URL the grader probes when a branch's accepted install fails: the base's .npmrc registry, else npm's. */
export async function registryOf(work: string, baseSha: string): Promise<string> {
  const npmrc = await baseText(work, baseSha, '.npmrc');
  return (npmrc ? /^\s*registry\s*=\s*(\S+)/m.exec(npmrc)?.[1] : undefined) ?? DEFAULT_REGISTRY;
}

function registryUrl(u: unknown, hosts: Set<string>): boolean {
  if (typeof u !== 'string') return false;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && hosts.has(url.host.toLowerCase());
  } catch {
    return false;
  }
}

/** A path relative to the repository's root that stays inside it, normalised; null when it leaves. */
function inside(rel: string): string | null {
  const n = path.posix.normalize(rel).replace(/\/$/, '');
  if (n === '.') return '';
  if (n.startsWith('..') || path.posix.isAbsolute(n)) return null;
  return n;
}

/**
 * npm's package-lock.json (lockfile versions 2 and 3): every installed path
 * the base locks is locked the same (version, source, integrity, link); every
 * new one is a link to a workspace package of the repository or a registry
 * tarball with an integrity; every package folder it names is a workspace
 * package.
 */
export function npmLockProblems(baseText: string, branchText: string, importers: Set<string>, hosts: Set<string>): string[] {
  const base = parseJson(baseText);
  const branch = parseJson(branchText);
  if (!base) return ["the base's package-lock.json cannot be read"];
  if (!branch) return ["the branch's package-lock.json is not valid JSON"];
  if (base.lockfileVersion !== 2 && base.lockfileVersion !== 3) return [`package-lock.json version ${String(base.lockfileVersion)} is not read by the grader`];
  if (branch.lockfileVersion !== base.lockfileVersion) return [`package-lock.json changes its lockfileVersion from ${String(base.lockfileVersion)} to ${String(branch.lockfileVersion)}`];
  const bp = isObj(base.packages) ? base.packages : {};
  const np = isObj(branch.packages) ? branch.packages : null;
  if (!np) return ["the branch's package-lock.json has no packages"];
  const out: string[] = [];
  for (const [key, raw] of Object.entries(np)) {
    if (!isObj(raw)) {
      out.push(`package-lock.json: ${key || '(root)'} is not an entry`);
      continue;
    }
    if (!key.split('/').includes('node_modules')) {
      if (key !== '' && !importers.has(key)) out.push(`package-lock.json names a package folder ${key} that is not a workspace package of the tree`);
      continue;
    }
    const was = bp[key];
    if (isObj(was)) {
      for (const f of ['version', 'resolved', 'integrity', 'link']) {
        if (!same(was[f], raw[f])) {
          out.push(`package-lock.json changes the locked ${key} (${f}: ${String(was[f] ?? 'none')} → ${String(raw[f] ?? 'none')})`);
          break;
        }
      }
      continue;
    }
    if (raw.link === true) {
      const to = typeof raw.resolved === 'string' ? inside(raw.resolved) : null;
      if (to === null || !importers.has(to)) out.push(`package-lock.json links ${key} to ${String(raw.resolved)}, which is not a workspace package of the tree`);
      continue;
    }
    if (raw.inBundle === true) continue;
    if (!registryUrl(raw.resolved, hosts) || typeof raw.integrity !== 'string' || !/^sha(256|384|512)-/.test(raw.integrity)) {
      out.push(`package-lock.json: ${key} is not a registry package with an integrity (${String(raw.resolved ?? 'no source')})`);
    }
  }
  return out;
}

/**
 * pnpm's pnpm-lock.yaml (lockfile versions 6 and 9): its settings and every
 * top-level key but the three below unchanged; every importer a package of
 * the tree, its dependencies the base already locks at the same versions,
 * its new links inside the tree; every package the base locks with the same
 * resolution (and, on 6, the same dependencies), every new one a registry
 * package with an integrity; every snapshot the base has unchanged.
 */
export function pnpmLockProblems(baseText: string, branchText: string, importers: Set<string>, hosts: Set<string>): string[] {
  let base: unknown;
  let branch: unknown;
  try {
    base = YAML.parse(baseText);
  } catch {
    return ["the base's pnpm-lock.yaml cannot be read"];
  }
  try {
    branch = YAML.parse(branchText);
  } catch {
    return ["the branch's pnpm-lock.yaml is not valid YAML"];
  }
  if (!isObj(base)) return ["the base's pnpm-lock.yaml cannot be read"];
  if (!isObj(branch)) return ["the branch's pnpm-lock.yaml is not a lockfile"];
  const version = String(base.lockfileVersion ?? '');
  if (!/^[69]\./.test(version)) return [`pnpm-lock.yaml version ${version || 'none'} is not read by the grader`];
  const out: string[] = [];
  for (const k of new Set([...Object.keys(base), ...Object.keys(branch)])) {
    if (k === 'importers' || k === 'packages' || k === 'snapshots') continue;
    if (!same(base[k], branch[k])) out.push(`pnpm-lock.yaml changes ${k}`);
  }
  const v6 = version.startsWith('6');
  const depFields = ['dependencies', 'devDependencies', 'optionalDependencies'];
  const bi = isObj(base.importers) ? base.importers : {};
  const ni = isObj(branch.importers) ? branch.importers : {};
  for (const [imp, raw] of Object.entries(ni)) {
    const dir = imp === '.' ? '' : inside(imp);
    if (dir === null || !importers.has(dir)) {
      out.push(`pnpm-lock.yaml names an importer ${imp} that is not a package of the tree`);
      continue;
    }
    if (!isObj(raw)) continue;
    const was = isObj(bi[imp]) ? (bi[imp] as Json) : {};
    const versions = (doc: Json) => {
      const m = new Map<string, string>();
      for (const f of depFields) if (isObj(doc[f])) for (const [n, e] of Object.entries(doc[f] as Json)) m.set(n, isObj(e) ? String(e.version) : String(e));
      return m;
    };
    const before = versions(was);
    for (const [name, ver] of versions(raw)) {
      if (before.has(name)) {
        if (before.get(name) !== ver) out.push(`pnpm-lock.yaml changes the locked ${name} of ${imp} (${before.get(name)} → ${ver})`);
        continue;
      }
      if (ver.startsWith('link:')) {
        const to = inside(path.posix.join(dir, ver.slice('link:'.length)));
        if (to === null || !importers.has(to)) out.push(`pnpm-lock.yaml links ${name} of ${imp} to ${ver}, which is not a workspace package of the tree`);
      } else if (/^(file:|git|https?:)|:\/\//.test(ver)) out.push(`pnpm-lock.yaml: ${name} of ${imp} is not from the registry (${ver})`);
    }
  }
  const bpk = isObj(base.packages) ? base.packages : {};
  const npk = isObj(branch.packages) ? branch.packages : {};
  for (const [key, raw] of Object.entries(npk)) {
    if (!isObj(raw)) continue;
    const was = bpk[key];
    if (isObj(was)) {
      const fields = v6 ? ['resolution', 'dependencies', 'optionalDependencies'] : ['resolution'];
      const f = fields.find((x) => !same(was[x], raw[x]));
      if (f) out.push(`pnpm-lock.yaml changes the locked ${key} (${f})`);
      continue;
    }
    const res = raw.resolution;
    const keys = isObj(res) ? Object.keys(res) : [];
    const ok = isObj(res) && typeof res.integrity === 'string' && keys.every((x) => x === 'integrity' || x === 'tarball') && (res.tarball === undefined || registryUrl(res.tarball, hosts));
    if (!ok) out.push(`pnpm-lock.yaml: ${key} is not a registry package with an integrity`);
  }
  const bs = isObj(base.snapshots) ? base.snapshots : {};
  const ns = isObj(branch.snapshots) ? branch.snapshots : {};
  for (const [key, raw] of Object.entries(ns)) {
    if (bs[key] !== undefined) {
      if (!same(bs[key], raw)) out.push(`pnpm-lock.yaml changes the snapshot of ${key}`);
      continue;
    }
    if (!isObj(raw)) continue;
    for (const f of ['dependencies', 'optionalDependencies']) {
      if (!isObj(raw[f])) continue;
      for (const [n, v] of Object.entries(raw[f] as Json)) if (typeof v === 'string' && /^(file:|link:|git)|:\/\//.test(v)) out.push(`pnpm-lock.yaml: ${key} depends on ${n} outside the registry (${v})`);
    }
  }
  return out;
}

/**
 * The names the branch added that the installed tree does not resolve: no
 * `node_modules/<name>` in the manifest's folder or any folder above it, up
 * to the root. Node's own lookup for a bare import, without running anything.
 */
export async function unresolved(root: string, added: DependencyDecision['added']): Promise<string[]> {
  const out: string[] = [];
  for (const a of added) {
    let dir = dirOf(a.manifest);
    let found = false;
    for (;;) {
      if (await lstat(path.join(root, dir, 'node_modules', a.name)).then(() => true, () => false)) {
        found = true;
        break;
      }
      if (!dir) break;
      dir = dirOf(dir);
    }
    if (!found) out.push(`${a.manifest}: ${a.name}`);
  }
  return out;
}

/**
 * Whether the registry answers at all: asked only when a branch's accepted
 * dependency change fails to install, so that a network down at grading time
 * is the machine's (infra), never the branch's. Any HTTP answer, even an
 * error status, is an answer. Replaceable for tests.
 */
async function defaultProbe(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    return true;
  } catch {
    return false;
  }
}
let probe = defaultProbe;
export function registryAnswers(url: string): Promise<boolean> {
  return probe(url);
}
export function setRegistryProbe(fn: ((url: string) => Promise<boolean>) | null): void {
  probe = fn ?? defaultProbe;
}
