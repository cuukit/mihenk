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
 */
import { execFileSync } from 'node:child_process';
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

/** Read, change and write gh.json under a lock: Lonca may run two gh calls at once. */
function withState<T>(dir: string, work: (state: Obj) => T): T {
  const lock = join(dir, 'gh.lock');
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone meanwhile
      }
      if (Date.now() > deadline) throw new Error('mihenk fake gh: the state lock is stuck');
      sleepSync(5);
    }
  }
  try {
    const file = join(dir, 'gh.json');
    let state: Obj;
    try {
      state = { ...EMPTY, ...JSON.parse(readFileSync(file, 'utf8')) };
    } catch {
      state = structuredClone(EMPTY);
    }
    const result = work(state);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, file);
    return result;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function flag(name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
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

function remoteHead(state: Obj, branch: string): string | null {
  if (!state.remote) return null;
  try {
    return execFileSync('git', ['--git-dir', state.remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function prJson(state: Obj, pr: Obj, fields: string[]): Obj {
  const full: Obj = {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft ?? false,
    mergeable: pr.mergeable ?? 'MERGEABLE',
    mergeStateStatus: pr.mergeStateStatus ?? 'CLEAN',
    reviewDecision: pr.reviewDecision ?? '',
    latestReviews: pr.reviews ?? [],
    statusCheckRollup: pr.checks ?? [],
    updatedAt: pr.updatedAt ?? pr.createdAt,
    headRefOid: remoteHead(state, pr.head) ?? '',
    headRefName: pr.head,
    baseRefName: pr.base,
    body: pr.body,
  };
  return Object.fromEntries(fields.map((f) => [f, full[f] ?? null]));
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

function answer(state: Obj): Outcome {
  const joined = argv.join(' ');
  const fault = state.faults.find((f: Obj) => f.times > 0 && joined.startsWith(f.match));
  if (fault) {
    fault.times -= 1;
    return { log: { argv, cwd, fault: fault.match }, stderr: fault.stderr, code: fault.exitCode ?? 1 };
  }
  const [group, verb] = argv;
  if (group === 'pr' && verb === 'view') {
    const branch = currentBranch();
    const pr = [...state.prs].reverse().find((p: Obj) => p.head === branch && !p.hidden);
    if (!pr) return { log: { argv, cwd, branch, found: false }, stderr: `no pull requests found for branch "${branch}"`, code: 1 };
    const fields = (flag('--json') ?? 'number,url,state').split(',');
    return { log: { argv, cwd, branch, found: pr.number }, stdout: `${JSON.stringify(prJson(state, pr, fields))}\n` };
  }
  if (group === 'pr' && verb === 'create') {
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
    const now = new Date().toISOString();
    state.prs.push({ number, url, head, base, title, body: readFileSync(bodyFile, 'utf8'), state: 'OPEN', hidden: false, checks: [], reviews: [], createdAt: now, updatedAt: now });
    return { log: { argv: argv.map((a, i) => (argv[i - 1] === '--body-file' ? '<body>' : a)), cwd, created: number }, stdout: `Creating pull request for ${head} into ${base}\n\n${url}\n` };
  }
  if (group === 'pr' && verb === 'ready') {
    const url = argv.find((a, i) => i > 1 && !a.startsWith('--'));
    const pr = state.prs.find((p: Obj) => p.url === url && !p.hidden);
    if (!pr || pr.state !== 'OPEN') return { log: { argv, cwd }, stderr: `GraphQL: Could not resolve to a PullRequest (${url})`, code: 1 };
    pr.isDraft = argv.includes('--undo');
    pr.updatedAt = new Date().toISOString();
    return { log: { argv, cwd, draft: pr.isDraft }, stdout: '' };
  }
  if (group === 'pr' && verb === 'list') {
    const head = flag('--head');
    const wanted = (flag('--state') ?? 'open').toUpperCase();
    const prs = state.prs.filter((p: Obj) => (head === undefined || p.head === head) && (wanted === 'ALL' || p.state === wanted));
    const fields = (flag('--json') ?? 'number').split(',');
    const limit = Number(flag('--limit') ?? 30);
    return { log: { argv, cwd, found: prs.length }, stdout: `${JSON.stringify(prs.slice(0, limit).map((p: Obj) => prJson(state, p, fields)))}\n` };
  }
  if (group === 'repo' && verb === 'view') {
    const [owner, name] = String(state.repo).split('/');
    const fields = (flag('--json') ?? 'name').split(',');
    const full: Obj = { owner: { login: owner }, name, url: `https://github.com/${state.repo}` };
    return { log: { argv, cwd }, stdout: `${JSON.stringify(Object.fromEntries(fields.map((k) => [k, full[k] ?? null])))}\n` };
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
    const comment = { id: state.nextCommentId, author: VIEWER, body: field('body') ?? '', createdAt: new Date().toISOString() };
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
  return { log: { argv, cwd, unknown: true }, stderr: `mihenk fake gh: no fake for \`gh ${joined}\``, code: 2 };
}

const dir = stateDir();
const outcome = withState(dir, answer);
appendFileSync(join(dir, 'gh-calls.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...outcome.log, code: outcome.code ?? 0 })}\n`);
if (outcome.stdout) process.stdout.write(outcome.stdout);
if (outcome.code) {
  process.stderr.write(`${outcome.stderr ?? ''}\n`);
  process.exitCode = outcome.code;
}
