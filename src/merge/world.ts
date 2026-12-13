import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installFakeGh } from '../adapters/lonca/adapter.js';
import { shellQuote } from '../adapters/repo-facts.js';
import { exec } from '../util/exec.js';
import { exists, readJson } from '../util/fs.js';
import { git, gitTry } from '../util/git.js';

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
};

export type WorldEvent = { at: string; event: 'opened' | 'pushed' | 'conflicting' | 'mergeable' | 'merged' | 'error'; head?: string; main?: string; commit?: string; contained?: boolean };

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
  mergeCommit?: string | null;
  history?: WorldEvent[];
};

export type WorldState = { remote: string; repo: string; prs: WorldPr[]; world: { base: 'main'; baseSha: string; since: string } };

/** The `gh` that runs the world's stand-in: written into an arm's own bin folder, every arm's pointing at one state. */
export async function writeWorldGh(binDir: string, world: Pick<World, 'stateDir' | 'program'>): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  await writeFile(gh, `#!/bin/sh\nMIHENK_GH_STATE=${shellQuote([world.stateDir])} exec ${shellQuote(world.program)} "$@"\n`);
  await chmod(gh, 0o755);
  return binDir;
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
  const remoteDir = path.resolve(o.remoteDir);
  const stateDir = path.join(path.resolve(o.dir), 'gh-state');
  const programDir = path.join(path.resolve(o.dir), 'program');
  await mkdir(stateDir, { recursive: true });
  await mkdir(programDir, { recursive: true });
  const baseSha = (await git(remoteDir, ['rev-parse', 'refs/heads/main'])).trim();
  const state = { remote: remoteDir, repo: `mihenk/${o.repo}`, nextNumber: 1, prs: [], runs: {}, faults: [], world: { base: 'main', baseSha, since: new Date().toISOString() } };
  await writeFile(path.join(stateDir, 'gh.json'), JSON.stringify(state, null, 2));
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
    ['#!/bin/sh', 'cat >/dev/null', `MIHENK_GH_STATE=${shellQuote([stateDir])} ${shellQuote([...program, '__mihenk-world', 'evaluate'])} >/dev/null 2>&1`, 'exit 0', ''].join('\n'),
  );
  await chmod(path.join(hooks, 'pre-receive'), 0o755);
  await chmod(path.join(hooks, 'post-receive'), 0o755);
  await git(remoteDir, ['config', 'core.hooksPath', hooks]);
  return { remoteDir, stateDir, binDir, program, baseSha };
}

/** Apply the rule now: what a hook or a call would have done. */
export async function evaluateWorld(world: Pick<World, 'stateDir' | 'program'>): Promise<void> {
  const r = await exec([...world.program, '__mihenk-world', 'evaluate'], { cwd: world.stateDir, env: { ...process.env, MIHENK_GH_STATE: world.stateDir }, timeoutMs: 120_000 });
  if (r.code !== 0) await appendFile(path.join(world.stateDir, 'evaluate-errors.log'), `${new Date().toISOString()} ${r.code ?? r.signal} ${r.stderr.trim().slice(0, 2000)}\n`).catch(() => undefined);
}

/** The runner's own tries while an arm works, every `everyMs`; the returned function stops them and waits for the last. */
export function keepEvaluating(world: Pick<World, 'stateDir' | 'program'>, everyMs = REEVALUATE_MS): () => Promise<void> {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (!running) running = evaluateWorld(world).finally(() => (running = null));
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

/**
 * Commits on `main`'s first-parent line since the base that the world did
 * not make: a tool that reached the bare remote past its hooks. Recorded,
 * never graded away: `main` is graded as it stands.
 */
export async function foreignOnMain(world: Pick<World, 'remoteDir' | 'baseSha'>, state: WorldState): Promise<string[]> {
  const line = (await gitTry(world.remoteDir, ['rev-list', '--first-parent', `${world.baseSha}..refs/heads/main`])).stdout.split('\n').filter(Boolean);
  const made = new Set(state.prs.map((p) => p.mergeCommit).filter((x): x is string => !!x));
  return line.filter((c) => !made.has(c));
}

/** What a task's pull requests are known by: the branch it was asked to deliver on, the key a tool names it with, its title. */
export type PrMatch = { heads?: string[]; key?: string; title?: string };

const words = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * A task's pull requests, by the first of these that finds any: a head it was
 * given; its key as a whole word in the head or the title (Lonca's MH-1 never
 * matches MH-10); the issue's title in the PR's title. Oldest first. The
 * order keeps one task's PR from being read as another's whose title it
 * happens to contain.
 */
export function prsFor(prs: readonly WorldPr[], m: PrMatch): WorldPr[] {
  const keyRe = m.key ? new RegExp(`(^|[^A-Za-z0-9])${m.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`) : null;
  const title = m.title ? words(m.title) : null;
  const tiers: ((p: WorldPr) => boolean)[] = [
    (p) => (m.heads ?? []).includes(p.head),
    (p) => !!keyRe && (keyRe.test(p.head) || keyRe.test(p.title)),
    (p) => !!title && words(p.title).includes(title),
  ];
  for (const tier of tiers) {
    const found = prs.filter(tier);
    if (found.length) return found.sort((a, b) => a.number - b.number);
  }
  return [];
}

/** One task's pull request for the record: the merged one if any, else the open one, else the latest. */
export function deliveredPr(prs: readonly WorldPr[]): WorldPr | null {
  return prs.find((p) => p.state === 'MERGED') ?? [...prs].reverse().find((p) => p.state === 'OPEN') ?? prs.at(-1) ?? null;
}
