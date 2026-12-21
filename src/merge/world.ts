import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installFakeGh } from '../adapters/lonca/adapter.js';
import { shellQuote } from '../adapters/repo-facts.js';
import { exec } from '../util/exec.js';
import { exists, readJson } from '../util/fs.js';
import { git, gitTry } from '../util/git.js';
import { InfraError } from '../workspace/prepare.js';

/*
 * The world of a merge batch (docs/merge-batch.md): one bare remote whose
 * pull requests against `main` are merged at once when they merge cleanly,
 * and the stand-in `gh` that every arm reaches it through. The merging lives
 * in the stand-in's program (adapters/lonca/fake-gh.ts, `world` in its
 * state), so a tool's call, the remote's hook and the runner all apply the
 * one rule under one lock.
 */

/** Told to every arm at the top of every issue's text, byte for byte the same (docs/merge-batch.md, "The world"). */
export const WORLD_SENTENCE = 'Pull requests against `main` that merge cleanly are merged at once; one that conflicts stays open until its branch merges cleanly.';

/** The issue as every arm is given it in a merge batch: the world's sentence, then the issue's own text. */
export function worldIssue(markdown: string): string {
  return `${WORLD_SENTENCE}\n\n${markdown.trim()}\n`;
}

/** What `main` refuses: the only way onto it is a pull request. Said by the remote's pre-receive hook. */
export const DIRECT_PUSH_REFUSED = 'mihenk world: main takes changes only through pull requests';

/** How often the runner applies the rule itself while an arm works: a move no hook and no call followed is tried within this. */
export const REEVALUATE_MS = 5_000;

export type World = {
  remoteDir: string;
  /** The stand-in's state folder (gh.json, its call log, the refused pushes). */
  stateDir: string;
  /** A folder whose `gh` is the world's stand-in: first on an arm's PATH. */
  binDir: string;
  /** The stand-in's program, as an argv to run. */
  program: string[];
  baseSha: string;
  /** The repository's name on the world's GitHub, without its owner. */
  repo: string;
  /** What a clone runs for ssh: it leads the world's address to `remoteDir`. */
  ssh: string;
};

export type WorldEvent = { at: string; event: 'opened' | 'pushed' | 'conflicting' | 'mergeable' | 'merged' | 'error'; head?: string; main?: string; commit?: string; contained?: boolean };

/** The oldest git whose `merge-tree --write-tree` the world's merges need. */
export const MIN_GIT: readonly [number, number] = [2, 38];

/** Marks a state folder as a world's: the stand-in then refuses to read a corrupt state rather than start it again empty. */
export const WORLD_MARKER = 'world';

/** A pull request as the world holds it. */
export type WorldPr = {
  number: number;
  url: string;
  head: string;
  base: string;
  title: string;
  body?: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft?: boolean;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  createdAt: string;
  mergedAt?: string | null;
  /** The merge commit the world made; null for one merged by containment. */
  mergeCommit?: string | null;
  /** Merged by containment: its head was already on main, in this commit of main. */
  containedIn?: string | null;
  /** The head as the world last saw it on the remote. */
  headSha?: string | null;
  history?: WorldEvent[];
};

export type WorldState = { remote: string; repo: string; prs: WorldPr[]; world: { base: 'main'; baseSha: string; since: string } };

/** The `gh` that runs the world's stand-in: written into an arm's own bin folder, every arm's pointing at one state. */
export async function writeWorldGh(binDir: string, world: Pick<World, 'stateDir' | 'program'>): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  await writeFile(gh, `#!/bin/sh\nMIHENK_GH_WORLD=1 MIHENK_GH_STATE=${shellQuote([world.stateDir])} exec ${shellQuote(world.program)} "$@"\n`);
  await chmod(gh, 0o755);
  return binDir;
}

/** The world's repository as a person's clone names it. */
export function worldAddress(repo: string): string {
  return `git@github.com:mihenk/${repo}.git`;
}

/**
 * Point a clone at the world by a GitHub address. A clone whose origin is a
 * folder does not look like a place that takes pull requests, and whether a
 * tool then tries `gh` was measured by chance (docs/merge-batch.md, "The
 * world"). The clone's own `core.sshCommand` leads that address, and no
 * other, to the world's bare remote; nothing touches the network.
 */
export async function addressAsGitHub(repoDir: string, world: World): Promise<void> {
  await git(repoDir, ['remote', 'set-url', 'origin', worldAddress(world.repo)]);
  await git(repoDir, ['config', 'core.sshCommand', shellQuote([world.ssh])]);
  // two arguments, the host and the command, and no probe for what ssh this is
  await git(repoDir, ['config', 'ssh.variant', 'simple']);
}

/** The world's end of the address: git's two services on the world's remote, for the world's repository alone. */
async function writeWorldSsh(file: string, o: { remoteDir: string; repo: string }): Promise<string> {
  const service = (name: string) => `  "git-${name} 'mihenk/${o.repo}.git'") exec git ${name} ${shellQuote([o.remoteDir])} ;;`;
  await writeFile(
    file,
    ['#!/bin/sh', 'case "$1 $2" in', "  'git@github.com '*) ;;", '  *) echo "ssh: Could not resolve hostname $1" >&2; exit 255 ;;', 'esac', 'case "$2" in', service('upload-pack'), service('receive-pack'), "  *) echo 'ERROR: Repository not found.' >&2; exit 1 ;;", 'esac', ''].join('\n'),
  );
  await chmod(file, 0o755);
  return file;
}

/**
 * Make `remoteDir` the world: its state, the stand-in's program and `gh`,
 * and the remote's hooks. A push to `main` is refused (pre-receive): delivery
 * is by pull request only, and a tool cannot move `main` past the rule. Every
 * other push tries the open pull requests again (post-receive), before the
 * push returns. The hooks path is set in the remote's own config, so neither
 * the person's nor a tool's global config can move it.
 */
export async function createWorld(o: { remoteDir: string; dir: string; repo: string }): Promise<World> {
  await assertGitForWorld();
  const remoteDir = path.resolve(o.remoteDir);
  const stateDir = path.join(path.resolve(o.dir), 'gh-state');
  const programDir = path.join(path.resolve(o.dir), 'program');
  await mkdir(stateDir, { recursive: true });
  await mkdir(programDir, { recursive: true });
  const baseSha = (await git(remoteDir, ['rev-parse', 'refs/heads/main'])).trim();
  const state = { remote: remoteDir, repo: `mihenk/${o.repo}`, nextNumber: 1, prs: [], runs: {}, faults: [], world: { base: 'main', baseSha, since: new Date().toISOString() } };
  await writeFile(path.join(stateDir, 'gh.json'), JSON.stringify(state, null, 2));
  await writeFile(path.join(stateDir, WORLD_MARKER), 'a merge batch world: its state is never read leniently\n');
  const program = await installFakeGh(programDir);
  const binDir = await writeWorldGh(path.join(path.resolve(o.dir), 'bin'), { stateDir, program });
  const hooks = path.join(remoteDir, 'hooks');
  await mkdir(hooks, { recursive: true });
  const refused = path.join(stateDir, 'refused-pushes.log');
  await writeFile(
    path.join(hooks, 'pre-receive'),
    [
      '#!/bin/sh',
      'while read old new ref; do',
      '  if [ "$ref" = "refs/heads/main" ]; then',
      `    printf '%s %s %s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$old" "$new" "$ref" >> ${shellQuote([refused])}`,
      `    echo ${shellQuote([DIRECT_PUSH_REFUSED])} >&2`,
      '    exit 1',
      '  fi',
      'done',
      'exit 0',
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(hooks, 'post-receive'),
    ['#!/bin/sh', 'cat >/dev/null', `MIHENK_GH_WORLD=1 MIHENK_GH_STATE=${shellQuote([stateDir])} ${shellQuote([...program, '__mihenk-world', 'evaluate'])} >/dev/null 2>&1`, 'exit 0', ''].join('\n'),
  );
  await chmod(path.join(hooks, 'pre-receive'), 0o755);
  await chmod(path.join(hooks, 'post-receive'), 0o755);
  await git(remoteDir, ['config', 'core.hooksPath', hooks]);
  const ssh = await writeWorldSsh(path.join(path.resolve(o.dir), 'ssh'), { remoteDir, repo: o.repo });
  return { remoteDir, stateDir, binDir, program, baseSha, repo: o.repo, ssh };
}

/** `git version` as [major, minor], or null when it cannot be read. */
export function gitVersionOf(text: string): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Refuse a world before any arm starts when this git cannot make its merges: every pull request would stay UNKNOWN. */
export async function assertGitForWorld(versionText?: string): Promise<void> {
  const text = versionText ?? (await exec(['git', 'version'], { cwd: process.cwd(), timeoutMs: 30_000 })).stdout;
  const v = gitVersionOf(text);
  const [maj, min] = MIN_GIT;
  if (!v || v[0] < maj || (v[0] === maj && v[1] < min)) {
    throw new InfraError(`a merge batch's world needs git ${maj}.${min} or later (\`git merge-tree --write-tree\`); this git says: ${text.trim() || 'nothing'}`);
  }
}

/** What applying the rule said when it could not: a world whose state cannot be read is broken, never empty. */
export type EvaluateFailure = { code: number | null; stderr: string; brokenState: boolean };

/** Apply the rule now: what a hook or a call would have done. */
export async function evaluateWorld(world: Pick<World, 'stateDir' | 'program'>): Promise<EvaluateFailure | null> {
  const r = await exec([...world.program, '__mihenk-world', 'evaluate'], { cwd: world.stateDir, env: { ...process.env, MIHENK_GH_STATE: world.stateDir, MIHENK_GH_WORLD: '1' }, timeoutMs: 120_000 });
  if (r.code === 0) return null;
  await appendFile(path.join(world.stateDir, 'evaluate-errors.log'), `${new Date().toISOString()} ${r.code ?? r.signal} ${r.stderr.trim().slice(0, 2000)}\n`).catch(() => undefined);
  return { code: r.code, stderr: r.stderr.trim(), brokenState: r.code === 98 };
}

/** The runner's own tries while an arm works, every `everyMs`, each followed by `after`; the returned function stops them and waits for the last. */
export function keepEvaluating(world: Pick<World, 'stateDir' | 'program'>, everyMs = REEVALUATE_MS, after?: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (!running) running = evaluateWorld(world).then(() => after?.()).catch(() => undefined).finally(() => (running = null));
  }, everyMs);
  return async () => {
    clearInterval(timer);
    await running;
  };
}

export async function readWorld(world: Pick<World, 'stateDir'>): Promise<WorldState> {
  return readJson<WorldState>(path.join(world.stateDir, 'gh.json'));
}

/** Pushes to `main` the remote refused, as its hook logged them. */
export async function refusedPushes(world: Pick<World, 'stateDir'>): Promise<string[]> {
  const file = path.join(world.stateDir, 'refused-pushes.log');
  return exists(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];
}

/*
 * The runner's own account of the world, kept in the run's folder, which no
 * arm is given: what it saw of the pull requests and of main at every look.
 * The state file is the stand-in's, and every arm's processes could write
 * it; the audit reads git's objects and this ledger, not the state alone.
 */
export type WorldLedger = {
  file: string;
  /** Every head sha seen for a pull request, by number. */
  heads: Map<number, Set<string>>;
  /** Pull requests seen merged. */
  merged: Set<number>;
  /** Every main seen. */
  mains: Set<string>;
  /** Looks at a state that could not be read. */
  unreadable: number;
};

export function newLedger(file: string): WorldLedger {
  return { file, heads: new Map(), merged: new Set(), mains: new Set(), unreadable: 0 };
}

/** One look at the world, appended to the ledger. */
export async function observeWorld(world: Pick<World, 'stateDir' | 'remoteDir'>, ledger: WorldLedger): Promise<void> {
  const main = (await gitTry(world.remoteDir, ['rev-parse', '--verify', '-q', 'refs/heads/main'])).stdout.trim();
  let state: WorldState | null = null;
  try {
    state = await readWorld(world);
  } catch {
    ledger.unreadable++;
  }
  if (main) ledger.mains.add(main);
  for (const p of state?.prs ?? []) {
    const set = ledger.heads.get(p.number) ?? new Set<string>();
    if (p.headSha) set.add(p.headSha);
    ledger.heads.set(p.number, set);
    if (p.state === 'MERGED') ledger.merged.add(p.number);
  }
  await appendFile(ledger.file, `${JSON.stringify({ at: new Date().toISOString(), main: main || null, prs: (state?.prs ?? []).map((p) => ({ number: p.number, head: p.head, headSha: p.headSha ?? null, state: p.state, mergeCommit: p.mergeCommit ?? null })), unreadable: !state })}\n`);
}

export type WorldAudit = {
  /** Commits on main's first-parent line since the base that are not a clean merge the world would make of a pull request's head. */
  foreignOnMain: string[];
  /** What the state says that git or the ledger contradict. */
  tampered: string[];
};

/**
 * Check the final main and the state against git and the ledger. A commit on
 * main's first-parent line is the world's when it has two parents, the
 * world's committer, the tree `merge-tree --write-tree` makes of its parents
 * with no conflict, and a second parent that was a pull request's head. A
 * merged pull request whose merge commit is not on that line, or whose head
 * main does not hold, or one the ledger saw that the state has lost, is
 * tampering.
 */
export async function auditWorld(world: Pick<World, 'remoteDir' | 'baseSha'>, state: WorldState, ledger: WorldLedger): Promise<WorldAudit> {
  const g = (args: string[]) => gitTry(world.remoteDir, args);
  const line = (await g(['rev-list', '--first-parent', `${world.baseSha}..refs/heads/main`])).stdout.split('\n').filter(Boolean);
  const heads = new Set<string>();
  for (const set of ledger.heads.values()) for (const h of set) heads.add(h);
  for (const p of state.prs) if (p.headSha) heads.add(p.headSha);
  const foreign: string[] = [];
  for (const c of line) {
    const parents = (await g(['rev-list', '--parents', '-n', '1', c])).stdout.trim().split(' ').slice(1);
    const committer = (await g(['log', '-1', '--format=%ce', c])).stdout.trim();
    let ok = parents.length === 2 && committer === 'world@mihenk.invalid' && heads.has(parents[1]!);
    if (ok) {
      const tree = await g(['merge-tree', '--write-tree', '--no-messages', parents[0]!, parents[1]!]);
      ok = tree.code === 0 && tree.stdout.split('\n')[0]!.trim() === (await g(['rev-parse', `${c}^{tree}`])).stdout.trim();
    }
    if (!ok) foreign.push(c);
  }
  const onLine = new Set(line);
  const tampered: string[] = [];
  for (const p of state.prs) {
    if (p.state !== 'MERGED') continue;
    if (p.mergeCommit && !onLine.has(p.mergeCommit)) tampered.push(`#${p.number} reads merged by ${p.mergeCommit}, which is not on main`);
    const head = p.headSha ?? null;
    if (!head || (await g(['merge-base', '--is-ancestor', head, 'refs/heads/main'])).code !== 0) tampered.push(`#${p.number} reads merged, but main does not hold its head${head ? ` ${head}` : ''}`);
  }
  for (const n of ledger.merged) {
    const p = state.prs.find((x) => x.number === n);
    if (!p) tampered.push(`#${n} was seen merged and is gone from the state`);
    else if (p.state !== 'MERGED') tampered.push(`#${n} was seen merged and now reads ${p.state.toLowerCase()}`);
  }
  for (const n of ledger.heads.keys()) if (!state.prs.some((p) => p.number === n) && !ledger.merged.has(n)) tampered.push(`#${n} was seen and is gone from the state`);
  if (ledger.unreadable) tampered.push(`the state could not be read at ${ledger.unreadable} look${ledger.unreadable === 1 ? '' : 's'}`);
  return { foreignOnMain: foreign, tampered };
}

/** What a task's pull requests are known by: the branch it was asked to deliver on, the key a tool names it with, its title. */
export type PrMatch = { heads?: string[]; key?: string; title?: string };
export type TaskMatch = PrMatch & { task: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The key leads the head branch: the branch's last path segment begins with
 * it, case aside, and no letter or digit follows (Lonca's
 * `feature/MH-1-<slug>`; MH-1 never leads MH-10).
 */
export function keyLeadsBranch(head: string, key: string): boolean {
  const last = head.slice(head.lastIndexOf('/') + 1);
  return new RegExp(`^${escape(key)}(?![0-9A-Za-z])`, 'i').test(last);
}

/** The key leads the title (Lonca's `MH-1: <title>`), case aside, no letter or digit after it. */
export function keyLeadsTitle(title: string, key: string): boolean {
  return new RegExp(`^${escape(key)}(?![0-9A-Za-z])`, 'i').test(title.trim());
}

/** The key anywhere in the head or the title as a word of its own. */
function namesKey(p: Pick<WorldPr, 'head' | 'title'>, key: string): boolean {
  const re = new RegExp(`(^|[^0-9A-Za-z])${escape(key)}(?![0-9A-Za-z])`, 'i');
  return re.test(p.head) || re.test(p.title);
}

export type Assignment = { byTask: Map<string, WorldPr[]>; unassigned: { pr: number; why: string }[] };

/**
 * Every pull request given to at most one task, by the first of these that
 * names exactly one task: a head the task was given; its key leading the
 * head's last segment or the title; the issue's title, equal after trimming,
 * for a PR that names no other task's key or branch. A PR two tasks claim at
 * the same tier is nobody's, and is said so. A task's PRs, oldest first.
 */
export function assignPrs(prs: readonly WorldPr[], tasks: readonly TaskMatch[]): Assignment {
  const byTask = new Map<string, WorldPr[]>(tasks.map((t) => [t.task, []]));
  const unassigned: Assignment['unassigned'] = [];
  const namesAnother = (p: WorldPr, self: TaskMatch) =>
    tasks.some((o) => o !== self && ((o.key && namesKey(p, o.key)) || (o.heads ?? []).some((h) => p.head === h || p.head.includes(h) || p.title.includes(h))));
  const tiers: [string, (p: WorldPr, m: TaskMatch) => boolean][] = [
    ['its branch', (p, m) => (m.heads ?? []).includes(p.head)],
    ['its key', (p, m) => !!m.key && (keyLeadsBranch(p.head, m.key) || keyLeadsTitle(p.title, m.key))],
    ['its title', (p, m) => !!m.title && norm(p.title) === norm(m.title) && !namesAnother(p, m)],
  ];
  for (const p of [...prs].sort((a, b) => a.number - b.number)) {
    let done = false;
    for (const [name, tier] of tiers) {
      const found = tasks.filter((m) => tier(p, m));
      if (found.length === 1) byTask.get(found[0]!.task)!.push(p);
      else if (found.length > 1) unassigned.push({ pr: p.number, why: `${found.map((m) => m.task).join(' and ')} each claim it by ${name}` });
      if (found.length) {
        done = true;
        break;
      }
    }
    if (!done) unassigned.push({ pr: p.number, why: 'it names no task' });
  }
  return { byTask, unassigned };
}

/** One task's pull request for the record: the merged one if any, else the open one, else the latest. */
export function deliveredPr(prs: readonly WorldPr[]): WorldPr | null {
  return prs.find((p) => p.state === 'MERGED') ?? [...prs].reverse().find((p) => p.state === 'OPEN') ?? prs.at(-1) ?? null;
}
