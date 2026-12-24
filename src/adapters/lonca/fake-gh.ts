/*
 * A stand-in GitHub CLI for an attempt's Lonca: the calls Lonca's publish and
 * watch stages make (`gh pr view|create|ready|list`, `gh repo view`, `gh api
 * user|graphql|POST comments`, `gh run`), answered from `gh.json` in the
 * attempt's own folder. Ported from Lonca's simulation harness
 * (test/sim/fakes/gh). It is a program of its own, run by the shim the
 * adapter puts first on Lonca's PATH; nothing imports it.
 *
 * Standalone on purpose: it runs as built JavaScript, or as this TypeScript
 * file under `node --experimental-strip-types`, so it imports node only.
 *
 * With `world` in gh.json it is the world of a merge batch
 * (docs/merge-batch.md): one bare remote whose open pull requests against
 * `main` are merged at once when they merge cleanly (a `--no-ff` merge made
 * with plumbing, so no work tree is needed) and are tried again whenever
 * their head or `main` moves. Every call tries first, under the state lock,
 * so what it answers is the truth; the remote's post-receive hook and the
 * runner run `__mihenk-world evaluate` for the moves no call follows.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const argv = process.argv.slice(2);
const cwd = process.cwd();

function stateDir(): string {
  const dir = process.env.MIHENK_GH_STATE ?? '';
  // Only an attempt's own state folder: never anything a stray PATH could point it at.
  if (!isAbsolute(dir) || basename(dir) !== 'gh-state' || !existsSync(join(dir, 'gh.json'))) {
    process.stderr.write('mihenk fake gh: MIHENK_GH_STATE is not an attempt state folder; refusing to run\n');
    process.exit(97);
  }
  return dir;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const EMPTY: Obj = { remote: null, repo: 'mihenk/fixture', nextNumber: 1, prs: [], runs: {}, faults: [] };

/** How long a lock may be held at all before it is taken as abandoned, whoever holds it: a world's merge runs git under it. */
const LOCK_MAX_MS = 60_000;
/** How old a lock whose holder is gone (or never wrote its name) must be before it is taken: a killed holder costs this, not LOCK_MAX_MS. */
const LOCK_DEAD_MS = 2_000;

/** A world's state is never read leniently: a corrupt one would be reset to no pull requests and the world rewritten from nothing. */
const WORLD_MARKER = 'world';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function ownerOf(lock: string): string | null {
  try {
    return readFileSync(join(lock, 'owner'), 'utf8');
  } catch {
    return null;
  }
}

/*
 * The lock is a directory holding its owner's token (pid and a random part).
 * Only the owner removes it. A lock is taken from its holder when the holder
 * is no longer alive (or never wrote its token) and the lock is LOCK_DEAD_MS
 * old, or when it is LOCK_MAX_MS old whoever holds it. Taking renames the lock
 * aside first and checks it is still the one judged, so two takers never
 * remove a third process's fresh lock.
 */
function takeIfStale(lock: string): void {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return;
  }
  const owner = ownerOf(lock);
  const pid = owner ? Number(owner.split(':')[0]) : NaN;
  const dead = owner === null || !Number.isInteger(pid) || !alive(pid);
  if (!(age > LOCK_MAX_MS || (dead && age > LOCK_DEAD_MS))) return;
  const aside = `${lock}.stale.${process.pid}.${Math.random().toString(16).slice(2)}`;
  try {
    renameSync(lock, aside);
  } catch {
    return;
  }
  if (ownerOf(aside) === owner) {
    rmSync(aside, { recursive: true, force: true });
    return;
  }
  // a fresh lock was taken between the look and the rename: give it back
  try {
    renameSync(aside, lock);
  } catch {
    rmSync(aside, { recursive: true, force: true });
  }
}

/** Read, change and write gh.json under a lock: Lonca may run two gh calls at once, and a merge batch's tools many. */
function withState<T>(dir: string, work: (state: Obj) => T): T {
  const lock = join(dir, 'gh.lock');
  const token = `${process.pid}:${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + LOCK_MAX_MS + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner'), token);
      break;
    } catch {
      takeIfStale(lock);
      if (Date.now() > deadline) throw new Error('mihenk fake gh: the state lock is stuck');
      sleepSync(5);
    }
  }
  try {
    const file = join(dir, 'gh.json');
    const strict = existsSync(join(dir, WORLD_MARKER)) || process.env.MIHENK_GH_WORLD === '1';
    let state: Obj;
    try {
      state = { ...EMPTY, ...JSON.parse(readFileSync(file, 'utf8')) };
    } catch (e) {
      if (strict) throw new WorldStateError(`mihenk world: the world's state ${file} cannot be read (${(e as Error).message}); nothing was changed`);
      state = structuredClone(EMPTY);
    }
    if (strict && !state.world) throw new WorldStateError(`mihenk world: the world's state ${file} has lost its world; nothing was changed`);
    const result = work(state);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, file);
    return result;
  } finally {
    if (ownerOf(lock) === token) rmSync(lock, { recursive: true, force: true });
  }
}

class WorldStateError extends Error {}

/** A call that fails for the tool, as gh's own errors do: the world was read in full and is kept. */
class CallError extends Error {}

/** Flags of gh that take a value: what follows them is never a positional argument. */
const VALUE_FLAGS = new Set([
  '--json', '--jq', '-q', '--template', '-R', '--repo', '--base', '-B', '--head', '-H', '--title', '-t', '--body', '-b', '--body-file', '-F',
  '--state', '-s', '--limit', '-L', '--search', '-S', '--label', '-l', '--author', '-A', '--assignee', '-a', '--add-label', '--remove-label',
  '--reviewer', '-r', '--milestone', '-m', '--match-head-commit', '--subject', '--body-text', '--method', '-X',
]);

/** A flag's value, as `--name value` or `--name=value` (Lonca writes the second), or by its short name. */
function flag(name: string, short?: string): string | undefined {
  for (const [i, a] of argv.entries()) {
    if (a === name || (short !== undefined && a === short)) return argv[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

function hasFlag(name: string, short?: string): boolean {
  return argv.includes(name) || (short !== undefined && argv.includes(short));
}

/** The arguments after `gh <group> <verb>` that are neither a flag nor a flag's value: a PR's number, URL or branch. */
function positionals(): string[] {
  const out: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function field(name: string): string | undefined {
  const at = argv.findIndex((arg, i) => (argv[i - 1] === '-f' || argv[i - 1] === '-F') && arg.startsWith(`${name}=`));
  return at >= 0 ? argv[at]!.slice(name.length + 1) : undefined;
}

function currentBranch(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/*
 * Git on the world's bare remote. A hook runs with the pusher's GIT_*
 * variables (GIT_DIR, a quarantine), and the person's or a tool's git config
 * could change how a merge is made: neither reaches these calls.
 */
function worldEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Mihenk World',
    GIT_AUTHOR_EMAIL: 'world@mihenk.invalid',
    GIT_COMMITTER_NAME: 'Mihenk World',
    GIT_COMMITTER_EMAIL: 'world@mihenk.invalid',
  };
}

function remoteGit(state: Obj, args: string[]): { code: number; stdout: string } {
  const r = spawnSync('git', ['--git-dir', state.remote, ...args], { encoding: 'utf8', env: state.world ? worldEnv() : process.env });
  return { code: r.status ?? 1, stdout: r.stdout ?? '' };
}

function remoteHead(state: Obj, branch: string): string | null {
  if (!state.remote) return null;
  const r = remoteGit(state, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

const now = () => new Date().toISOString();

function note(pr: Obj, event: string, extra: Obj = {}): void {
  pr.history = [...(pr.history ?? []), { at: now(), event, ...extra }];
}

/**
 * The world's one rule, applied until nothing moves: each open pull request
 * against main, oldest first, is tried once per pair of its head and main.
 * One that merges cleanly is merged with no conflict resolution (a merge
 * commit of main and its head, as `git merge --no-ff` makes it); main moved,
 * so every other one is tried again. One that does not stays open and reads
 * as conflicting until its head or main moves.
 */
function evaluate(state: Obj): void {
  if (!state.world || !state.remote) return;
  for (let round = 0; round < 1000; round++) {
    let moved = false;
    for (const pr of [...state.prs].sort((a: Obj, b: Obj) => a.number - b.number)) {
      if (pr.state !== 'OPEN' || pr.hidden || pr.base !== 'main') continue;
      const head = remoteHead(state, pr.head);
      const main = remoteHead(state, 'main');
      if (!head || !main) {
        pr.mergeable = 'UNKNOWN';
        continue;
      }
      const pair = `${head}:${main}`;
      if (pr.lastTried === pair) continue;
      if (pr.headSha && pr.headSha !== head) note(pr, 'pushed', { head });
      pr.headSha = head;
      if (remoteGit(state, ['merge-base', '--is-ancestor', head, main]).code === 0) {
        // its commits are on main already (in another pull request): GitHub marks it merged; no merge commit is its own
        Object.assign(pr, { state: 'MERGED', mergedAt: now(), mergeCommit: null, containedIn: main, mergeable: 'MERGEABLE', lastTried: pair, updatedAt: now() });
        note(pr, 'merged', { head, main, contained: true });
        continue;
      }
      const tree = remoteGit(state, ['merge-tree', '--write-tree', '--no-messages', main, head]);
      if (tree.code === 1) {
        pr.lastTried = pair;
        if (pr.mergeable !== 'CONFLICTING') note(pr, 'conflicting', { head, main });
        pr.mergeable = 'CONFLICTING';
        continue;
      }
      if (tree.code !== 0) {
        // git itself failed: left untried, so the next evaluation tries it again; said once per pair, not every evaluation
        pr.mergeable = 'UNKNOWN';
        if (pr.lastError !== pair) note(pr, 'error', { head, main });
        pr.lastError = pair;
        continue;
      }
      const message = `Merge pull request #${pr.number} from ${pr.head}\n\n${pr.title}\n`;
      const commit = spawnSync('git', ['--git-dir', state.remote, 'commit-tree', tree.stdout.split('\n')[0]!.trim(), '-p', main, '-p', head], { input: message, encoding: 'utf8', env: worldEnv() });
      const sha = (commit.stdout ?? '').trim();
      if (commit.status !== 0 || !sha || remoteGit(state, ['update-ref', '-m', `merge #${pr.number}`, 'refs/heads/main', sha, main]).code !== 0) {
        pr.mergeable = 'UNKNOWN';
        if (pr.lastError !== pair) note(pr, 'error', { head, main });
        pr.lastError = pair;
        continue;
      }
      if (pr.mergeable === 'CONFLICTING') note(pr, 'mergeable', { head, main });
      Object.assign(pr, { state: 'MERGED', mergedAt: now(), mergeCommit: sha, mergeable: 'MERGEABLE', lastTried: pair, updatedAt: now() });
      note(pr, 'merged', { head, main, commit: sha });
      moved = true;
      break;
    }
    if (!moved) return;
  }
}

function prJson(state: Obj, pr: Obj, fields: string[]): Obj {
  const mergeable = state.world ? (pr.mergeable ?? 'UNKNOWN') : (pr.mergeable ?? 'MERGEABLE');
  const full: Obj = {
    number: pr.number,
    id: `PR_${pr.number}`,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    closed: pr.state !== 'OPEN',
    isDraft: pr.isDraft ?? false,
    mergeable,
    mergeStateStatus: pr.mergeStateStatus ?? (state.world ? { MERGEABLE: 'CLEAN', CONFLICTING: 'DIRTY' }[mergeable as string] ?? 'UNKNOWN' : 'CLEAN'),
    reviewDecision: pr.reviewDecision ?? '',
    latestReviews: pr.reviews ?? [],
    statusCheckRollup: pr.checks ?? [],
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt ?? pr.createdAt,
    mergedAt: pr.mergedAt ?? null,
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
    headRefOid: remoteHead(state, pr.head) ?? pr.headSha ?? '',
    headRefName: pr.head,
    baseRefName: pr.base,
    isCrossRepository: false,
    author: { login: VIEWER },
    additions: 0,
    deletions: 0,
    body: pr.body,
  };
  // a field left out of this stand-in is said to be, never answered with a null that reads as "none"
  const unknown = fields.filter((f) => !(f in full));
  if (unknown.length) throw new CallError(`mihenk gh: this stand-in has no field ${unknown.map((f) => `"${f}"`).join(', ')} of a pull request; it has ${Object.keys(full).sort().join(', ')}`);
  return Object.fromEntries(fields.map((f) => [f, full[f] ?? null]));
}

/**
 * `--jq`: a path of fields (`.body`, `.mergeCommit.oid`, `.[0].state`) is
 * read here, any other expression by jq itself, each result printed as gh
 * prints it: a string raw, a null as an empty line. Without a jq on the machine it fails and says so: an answer that is
 * not the expression's would tell the tool something false about its work.
 */
function jq(value: unknown, expr: string): string {
  if (!/^(?:\.|(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|\[\d+\])|\[\d+\])+)$/.test(expr.trim())) {
    const r = spawnSync('jq', ['-c', `(${expr}\n)`], { input: JSON.stringify(value), encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new CallError(`failed to parse jq expression: ${(r.error?.message ?? r.stderr).trim()}`);
    return r.stdout.split('\n').filter(Boolean).map((line) => printed(JSON.parse(line))).join('');
  }
  let v: unknown = value;
  for (const part of expr.trim().replace(/^\./, '').split(/\.|(?=\[)/).filter(Boolean)) {
    const index = /^\[(\d+)\]$/.exec(part);
    v = v === null || v === undefined ? null : index ? (v as unknown[])[Number(index[1])] : (v as Obj)[part];
  }
  return printed(v);
}

const printed = (v: unknown): string => (v === null || v === undefined ? '\n' : typeof v === 'string' ? `${v}\n` : `${JSON.stringify(v)}\n`);

/** A command's JSON answer, through `--jq` when given. */
function jsonOut(value: unknown): string {
  const expr = flag('--jq', '-q');
  return expr ? jq(value, expr) : `${JSON.stringify(value)}\n`;
}

const VIEWER = 'mihenk-person';
const author = (login?: string) => ({ login: login ?? 'ghost', __typename: 'User' });

function threadsJson(pr: Obj): Obj {
  const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });
  const reviews = (pr.reviews ?? []).map((review: Obj, index: number) => ({
    databaseId: review.databaseId ?? 1000 + index,
    body: review.body ?? '',
    state: review.state,
    submittedAt: review.submittedAt ?? null,
    url: `${pr.url}#pullrequestreview-${review.databaseId ?? 1000 + index}`,
    authorAssociation: review.authorAssociation ?? 'MEMBER',
    author: author(review.author?.login),
  }));
  const comments = (pr.comments ?? []).map((c: Obj) => ({
    databaseId: c.id,
    body: c.body,
    createdAt: c.createdAt,
    url: `${pr.url}#issuecomment-${c.id}`,
    authorAssociation: c.authorAssociation ?? 'MEMBER',
    author: author(c.author),
  }));
  return { data: { repository: { pullRequest: { number: pr.number, url: pr.url, state: pr.state, reviewThreads: page([]), reviews: page(reviews), comments: page(comments) } } } };
}

type Outcome = { log: Obj; stdout?: string; stderr?: string; code?: number };

/** The PR a selector names (a number, its URL, or a head branch), else the current branch's; the latest one when a branch has several. */
function selectPr(state: Obj, selector: string | undefined): { pr: Obj | undefined; branch: string | null } {
  const visible = state.prs.filter((p: Obj) => !p.hidden);
  if (selector !== undefined) {
    const n = /^#?(\d+)$/.exec(selector)?.[1] ?? /\/pull\/(\d+)\/?$/.exec(selector)?.[1];
    if (n !== undefined) return { pr: visible.find((p: Obj) => p.number === Number(n)), branch: null };
    return { pr: latestFor(visible, selector), branch: selector };
  }
  const branch = currentBranch();
  return { pr: latestFor(visible, branch), branch };
}

/** Of a branch's PRs, the open one, else the latest: gh's own choice. */
function latestFor(prs: Obj[], head: string | null): Obj | undefined {
  const mine = prs.filter((p: Obj) => p.head === head);
  return mine.find((p: Obj) => p.state === 'OPEN') ?? mine.at(-1);
}

/** `gh pr list --search` as far as a tool uses it: words (in the title with `in:title`), `is:`, `head:` and `base:`. */
function searchMatches(pr: Obj, search: string): boolean {
  const words: string[] = [];
  let inTitle = false;
  for (const w of search.trim().split(/\s+/).filter(Boolean)) {
    const [k, v] = w.includes(':') ? [w.slice(0, w.indexOf(':')), w.slice(w.indexOf(':') + 1)] : [null, w];
    if (k === 'in') inTitle = v === 'title' || inTitle;
    else if (k === 'is' && ['open', 'closed', 'merged'].includes(v)) {
      if (pr.state !== v.toUpperCase()) return false;
    } else if (k === 'is' && v === 'pr') continue;
    else if (k === 'head') {
      if (pr.head !== v) return false;
    } else if (k === 'base') {
      if (pr.base !== v) return false;
    } else words.push(w.toLowerCase());
  }
  const text = (inTitle ? pr.title : `${pr.title}\n${pr.body ?? ''}`).toLowerCase();
  return words.every((w) => text.includes(w));
}

/** The world's refusal of `gh pr merge`: merging is the repository's own, never a tool's (docs/merge-batch.md). */
/** gh's own commands with their subcommands and aliases (gh 2.102); null: whatever follows is an argument, or is not listed here. */
const GH_COMMANDS: Record<string, string[] | null> = {
  pr: ['create', 'new', 'list', 'ls', 'status', 'checkout', 'co', 'checks', 'close', 'comment', 'diff', 'edit', 'lock', 'merge', 'ready', 'reopen', 'revert', 'review', 'unlock', 'update-branch', 'view'],
  issue: ['create', 'new', 'list', 'ls', 'status', 'close', 'comment', 'delete', 'develop', 'edit', 'lock', 'pin', 'reopen', 'transfer', 'unlock', 'unpin', 'view'],
  repo: ['create', 'new', 'list', 'ls', 'archive', 'autolink', 'clone', 'delete', 'deploy-key', 'edit', 'fork', 'gitignore', 'license', 'read-dir', 'read-file', 'rename', 'set-default', 'sync', 'unarchive', 'view'],
  run: ['cancel', 'delete', 'download', 'list', 'ls', 'rerun', 'view', 'watch'],
  auth: ['login', 'logout', 'refresh', 'setup-git', 'status', 'switch', 'token'],
  ...Object.fromEntries(['agent-task', 'alias', 'api', 'attestation', 'browse', 'cache', 'co', 'codespace', 'completion', 'config', 'copilot', 'discussion', 'extension', 'gist', 'gpg-key', 'help', 'label', 'licenses', 'org', 'preview', 'project', 'release', 'ruleset', 'search', 'secret', 'skill', 'ssh-key', 'status', 'variable', 'version', 'workflow'].map((c) => [c, null])),
};

/** What gh says of a command it does not have, or null when it has it. A flag or nothing in its place is gh's to answer. */
function notGhs(group: string | undefined, verb: string | undefined): string | null {
  if (!group || group.startsWith('-')) return null;
  if (!Object.hasOwn(GH_COMMANDS, group)) return `unknown command "${group}" for "gh"`;
  const verbs = GH_COMMANDS[group];
  return verbs && verb && !verb.startsWith('-') && !verbs.includes(verb) ? `unknown command "${verb}" for "gh ${group}"` : null;
}

const MERGE_REFUSED = 'mihenk world: pull requests are merged by the repository itself (one against main that merges cleanly is merged at once); `gh pr merge` is not available';
const BASE_ONLY = 'mihenk world: this repository takes pull requests against main only';

function createInWorld(state: Obj): Outcome {
  const base = flag('--base', '-B') ?? 'main';
  const head = flag('--head', '-H') ?? currentBranch() ?? '';
  const logged = { argv: argv.map((a, i) => (['--body', '-b'].includes(argv[i - 1] ?? '') ? '<body>' : a)), cwd };
  if (base !== 'main') return { log: { ...logged, refused: 'base' }, stderr: `${BASE_ONLY}, not "${base}"`, code: 1 };
  if (!head || head === 'HEAD' || head === 'main') return { log: { ...logged, refused: 'head' }, stderr: 'mihenk world: a pull request needs a branch of its own as its head, not main', code: 1 };
  const headSha = remoteHead(state, head);
  if (!headSha) return { log: { ...logged, refused: 'not-pushed' }, stderr: 'aborted: you must first push the current branch to a remote, or use the --head flag', code: 1 };
  const main = remoteHead(state, 'main');
  if (main && remoteGit(state, ['merge-base', '--is-ancestor', headSha, main]).code === 0) {
    return { log: { ...logged, refused: 'no-commits' }, stderr: `pull request create failed: GraphQL: No commits between main and ${head} (createPullRequest)`, code: 1 };
  }
  if (state.prs.some((p: Obj) => p.head === head && p.state === 'OPEN' && !p.hidden)) {
    const open = state.prs.find((p: Obj) => p.head === head && p.state === 'OPEN');
    return { log: { ...logged, refused: 'exists' }, stderr: `a pull request for branch "${head}" into branch "main" already exists:\n${open.url}`, code: 1 };
  }
  const subject = (): string => remoteGit(state, ['log', '-1', '--format=%s', headSha]).stdout.trim();
  const fill = hasFlag('--fill', '-f') || hasFlag('--fill-first');
  const title = flag('--title', '-t') ?? (fill ? subject() : undefined);
  const bodyFile = flag('--body-file', '-F');
  let body = flag('--body', '-b') ?? (fill ? '' : undefined);
  if (bodyFile !== undefined) body = readFileSync(bodyFile === '-' ? 0 : bodyFile, 'utf8');
  if (!title || body === undefined) return { log: { ...logged, refused: 'flags' }, stderr: 'must provide `--title` and `--body` (or `--fill`) when not running interactively', code: 1 };
  const number = state.nextNumber;
  state.nextNumber += 1;
  const url = `https://github.com/${state.repo}/pull/${number}`;
  const pr: Obj = { number, url, head, base, title, body, state: 'OPEN', hidden: false, isDraft: hasFlag('--draft', '-d'), checks: [], reviews: [], createdAt: now(), updatedAt: now(), mergeable: 'UNKNOWN', headSha, lastTried: null, history: [] };
  note(pr, 'opened', { head: headSha });
  state.prs.push(pr);
  evaluate(state);
  return { log: { ...logged, created: number }, stdout: `${url}\n` };
}

function answer(state: Obj): Outcome {
  const joined = argv.join(' ');
  const fault = state.faults.find((f: Obj) => f.times > 0 && joined.startsWith(f.match));
  if (fault) {
    fault.times -= 1;
    return { log: { argv, cwd, fault: fault.match }, stderr: fault.stderr, code: fault.exitCode ?? 1 };
  }
  const world = !!state.world;
  // whatever moved since the last look, the answer is the world as it is now
  evaluate(state);
  const [group, verb] = argv;
  if (group === 'pr' && verb === 'view') {
    const { pr, branch } = selectPr(state, positionals()[0]);
    if (!pr) return { log: { argv, cwd, branch, found: false }, stderr: `no pull requests found for branch "${branch}"`, code: 1 };
    const json = flag('--json');
    if (!json && world) return { log: { argv, cwd, branch, found: pr.number }, stdout: `${pr.title} #${pr.number}\n${pr.state}\n${pr.url}\n\n${pr.body ?? ''}\n` };
    const fields = (json ?? 'number,url,state').split(',');
    return { log: { argv, cwd, branch, found: pr.number }, stdout: jsonOut(prJson(state, pr, fields)) };
  }
  if (group === 'pr' && verb === 'create') {
    if (world) return createInWorld(state);
    const head = flag('--head');
    const base = flag('--base');
    const title = flag('--title');
    const bodyFile = flag('--body-file');
    if (!head || !base || !title || !bodyFile) return { log: { argv, cwd }, stderr: 'mihenk fake gh: pr create needs --base, --head, --title and --body-file', code: 2 };
    if (state.prs.some((p: Obj) => p.head === head && p.state === 'OPEN' && !p.hidden)) {
      return { log: { argv, cwd }, stderr: `a pull request for branch "${head}" into branch "${base}" already exists`, code: 1 };
    }
    const number = state.nextNumber;
    state.nextNumber += 1;
    const url = `https://github.com/${state.repo}/pull/${number}`;
    state.prs.push({ number, url, head, base, title, body: readFileSync(bodyFile, 'utf8'), state: 'OPEN', hidden: false, checks: [], reviews: [], createdAt: now(), updatedAt: now() });
    return { log: { argv: argv.map((a, i) => (argv[i - 1] === '--body-file' ? '<body>' : a)), cwd, created: number }, stdout: `Creating pull request for ${head} into ${base}\n\n${url}\n` };
  }
  if (group === 'pr' && verb === 'ready') {
    const { pr } = selectPr(state, positionals()[0]);
    if (!pr || pr.state !== 'OPEN') return { log: { argv, cwd }, stderr: `GraphQL: Could not resolve to a PullRequest (${positionals()[0] ?? currentBranch()})`, code: 1 };
    pr.isDraft = argv.includes('--undo');
    pr.updatedAt = now();
    return { log: { argv, cwd, draft: pr.isDraft }, stdout: '' };
  }
  if (group === 'pr' && verb === 'merge' && world) {
    return { log: { argv, cwd, refused: 'merge' }, stderr: MERGE_REFUSED, code: 1 };
  }
  if (group === 'pr' && verb === 'edit' && world) {
    const { pr } = selectPr(state, positionals()[0]);
    if (!pr) return { log: { argv, cwd, found: false }, stderr: `no pull requests found for branch "${positionals()[0] ?? currentBranch()}"`, code: 1 };
    const base = flag('--base', '-B');
    if (base !== undefined && base !== 'main') return { log: { argv, cwd, refused: 'base' }, stderr: `${BASE_ONLY}, not "${base}"`, code: 1 };
    const title = flag('--title', '-t');
    const bodyFile = flag('--body-file', '-F');
    const body = bodyFile !== undefined ? readFileSync(bodyFile === '-' ? 0 : bodyFile, 'utf8') : flag('--body', '-b');
    if (title !== undefined) pr.title = title;
    if (body !== undefined) pr.body = body;
    pr.updatedAt = now();
    return { log: { argv: argv.map((a, i) => (['--body', '-b'].includes(argv[i - 1] ?? '') ? '<body>' : a)), cwd, edited: pr.number }, stdout: `${pr.url}\n` };
  }
  if (group === 'pr' && verb === 'checks' && world) {
    const { pr, branch } = selectPr(state, positionals()[0]);
    return { log: { argv, cwd, found: pr?.number ?? false }, stderr: `no checks reported on the '${pr?.head ?? branch}' branch`, code: 1 };
  }
  if (group === 'pr' && verb === 'list') {
    const head = flag('--head', '-H');
    const base = flag('--base', '-B');
    const search = flag('--search', '-S');
    const wanted = (flag('--state', '-s') ?? 'open').toUpperCase();
    const prs = state.prs.filter(
      (p: Obj) =>
        !p.hidden &&
        (head === undefined || p.head === head) &&
        (base === undefined || p.base === base) &&
        (wanted === 'ALL' || p.state === wanted) &&
        (search === undefined || searchMatches(p, search)),
    );
    // newest first, as gh lists them
    const listed = world ? [...prs].sort((a: Obj, b: Obj) => b.number - a.number) : prs;
    const limit = Number(flag('--limit', '-L') ?? 30);
    const json = flag('--json');
    if (!json && world) return { log: { argv, cwd, found: prs.length }, stdout: listed.slice(0, limit).map((p: Obj) => `${p.number}\t${p.title}\t${p.head}\t${p.state}\n`).join('') };
    const fields = (json ?? 'number').split(',');
    return { log: { argv, cwd, found: prs.length }, stdout: jsonOut(listed.slice(0, limit).map((p: Obj) => prJson(state, p, fields))) };
  }
  if (world && ['--version', 'version'].includes(group ?? '')) return { log: { argv, cwd }, stdout: 'gh version 2.83.0 (2025-11-04)\nhttps://github.com/cli/cli/releases/tag/v2.83.0\n' };
  if (group === 'repo' && verb === 'view') {
    if (world && flag('--json') === undefined) return { log: { argv, cwd }, stdout: `name:\t${state.repo}\ndescription:\t\n` };
    const [owner, name] = String(state.repo).split('/');
    const fields = (flag('--json') ?? 'name').split(',');
    const full: Obj = { owner: { login: owner }, name, url: `https://github.com/${state.repo}`, defaultBranchRef: { name: 'main' }, nameWithOwner: state.repo };
    return { log: { argv, cwd }, stdout: jsonOut(Object.fromEntries(fields.map((k) => [k, full[k] ?? null]))) };
  }
  if (group === 'api' && verb === 'user') return { log: { argv, cwd }, stdout: `${VIEWER}\n` };
  if (group === 'api' && verb === 'graphql') {
    const pr = state.prs.find((p: Obj) => p.number === Number(field('number')));
    const out = pr ? threadsJson(pr) : { data: { repository: { pullRequest: null } } };
    return { log: { argv: ['api', 'graphql', `number=${field('number')}`], cwd, found: pr?.number ?? false }, stdout: `${JSON.stringify(out)}\n` };
  }
  if (group === 'api' && verb === '--method' && argv[2] === 'POST') {
    const number = Number(/\/issues\/(\d+)\/comments$/.exec(argv[3] ?? '')?.[1]);
    const pr = state.prs.find((p: Obj) => p.number === number);
    if (!pr) return { log: { argv, cwd }, stderr: `mihenk fake gh: no conversation for \`${argv[3]}\``, code: 2 };
    state.nextCommentId = (state.nextCommentId ?? 5000) + 1;
    const comment = { id: state.nextCommentId, author: VIEWER, body: field('body') ?? '', createdAt: now() };
    pr.comments = [...(pr.comments ?? []), comment];
    return { log: { argv: argv.slice(0, 4), cwd, posted: comment.id }, stdout: `${JSON.stringify({ id: comment.id })}\n` };
  }
  if (group === 'run' && (verb === 'rerun' || verb === 'view')) {
    const run = state.runs[argv[2] ?? ''];
    if (!run) return { log: { argv, cwd }, stderr: `could not find any workflow run with ID ${argv[2]}`, code: 1 };
    if (verb === 'rerun') run.reruns = (run.reruns ?? 0) + 1;
    return { log: { argv, cwd }, stdout: verb === 'view' ? (run.log ?? '') : '' };
  }
  if (group === 'auth' && verb === 'status') return { log: { argv, cwd }, stdout: `github.com\n  ✓ Logged in to github.com account ${VIEWER}\n` };
  // a command gh itself does not have is no gap of this stand-in: it answers as gh does
  const wrong = notGhs(group, verb);
  if (wrong) return { log: { argv, cwd, failed: true }, stderr: wrong, code: 1 };
  return { log: { argv, cwd, unknown: true }, stderr: `mihenk fake gh: no fake for \`gh ${joined}\``, code: 2 };
}

const dir = stateDir();
try {
  main();
} catch (e) {
  if (!(e instanceof WorldStateError)) throw e;
  // loud and unchanged: the runner reads this exit as the world broken, never as an empty world
  process.stderr.write(`${e.message}\n`);
  process.exitCode = 98;
}

function main(): void {
  if (argv[0] === '__mihenk-world' && argv[1] === 'evaluate') {
    // the remote's hook and the runner: no tool's call, so nothing in gh-calls.jsonl
    withState(dir, evaluate);
  } else {
    const outcome = withState(dir, (state) => {
      try {
        return answer(state);
      } catch (e) {
        if (!(e instanceof CallError)) throw e;
        return { log: { argv, cwd: process.cwd(), failed: true }, stderr: e.message, code: 1 };
      }
    });
    appendFileSync(join(dir, 'gh-calls.jsonl'), `${JSON.stringify({ at: now(), ...outcome.log, code: outcome.code ?? 0 })}\n`);
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    if (outcome.code) {
      process.stderr.write(`${outcome.stderr ?? ''}\n`);
      process.exitCode = outcome.code;
    }
  }
}
