import { chmod, cp, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolEnv } from '../src/adapters/env.js';
import type { Adapter, AttemptInput } from '../src/adapters/types.js';
import { attemptKey, compareRuns, runFigures } from '../src/figures/index.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { runBenchmark } from '../src/runner/run.js';
import { loadGraderTails, loadRun } from '../src/runner/store.js';
import type { Tier } from '../src/runner/types.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { sealTask } from '../src/tasks/seal.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { exists, listFiles } from '../src/util/fs.js';
import { validateTask } from '../src/validate.js';
import { baseDeps, provideDeps } from '../src/workspace/deps.js';
import { FakeAdapter, type FakeScript } from './helpers/fake-adapter.js';
import { EXAMPLES, PATCHES, SOLUTIONS, tempDir } from './helpers/env.js';

const CANARY = 'MIHENK-CANARY-EXAMPLE-3f1c9a52';
const quietView = () => new PlainView(painter('none'), { write: () => true });

/** Scripts handed out in call order, per task. */
function scripted(arm: string, byTask: Record<string, FakeScript[]>, fallback: FakeScript = { claim: 'gave-up' }): FakeAdapter {
  const used: Record<string, number> = {};
  return new FakeAdapter(arm, (input: AttemptInput) => {
    const k = input.issue.key;
    const i = (used[k] = (used[k] ?? 0) + 1) - 1;
    return byTask[k]?.[i] ?? fallback;
  });
}

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: TaskRepo;

beforeAll(async () => {
  t = await tempDir('integration');
  repo = await loadTaskRepo(EXAMPLES);
});
afterAll(() => t.cleanup());

async function run(arms: Adapter[], over: { tier?: Tier; repeats?: number; taskIds?: string[]; signal?: AbortSignal; resumeDir?: string; repo?: TaskRepo } = {}) {
  return runBenchmark({
    repo: over.repo ?? repo,
    tier: over.tier ?? 'full',
    arms: arms.map((a) => a.arm),
    adapters: new Map(arms.map((a) => [a.arm, a])),
    setting: await loadModelSetting('low'),
    settingName: 'low',
    prices: await loadPrices(),
    runsDir: path.join(t.dir, 'runs'),
    view: quietView(),
    signal: over.signal ?? new AbortController().signal,
    ...(over.repeats ? { repeats: over.repeats } : {}),
    ...(over.taskIds ? { taskIds: over.taskIds } : {}),
    ...(over.resumeDir ? { resumeDir: over.resumeDir } : {}),
  });
}

describe('validate', () => {
  it('admits both example tasks', async () => {
    for (const id of repo.taskIds) {
      const v = await validateTask(repo, repo.tasks.get(id)!);
      expect(v.checks.filter((c) => c.status !== 'pass'), id).toEqual([]);
      expect(v.ok).toBe(true);
    }
  });

  it('rejects a task whose wrong solution passes, whose hidden file lacks the canary, and whose base already passes (abuse cases)', async () => {
    // Arrange: a copy of the example with three faults
    const root = path.join(t.dir, 'broken-tasks');
    await cp(EXAMPLES, root, { recursive: true });
    const task = path.join(root, 'tasks/ex-bulk-discount');
    await cp(path.join(task, 'solutions/reference.patch'), path.join(task, 'solutions/wrong-actually-right.patch'));
    await writeFile(path.join(task, 'hidden/hidden-tests/extra.test.js'), "import { test } from 'node:test';\ntest('nothing', () => {});\n");
    const broken = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    // Act
    const v = await validateTask(broken, broken.tasks.get('ex-bulk-discount')!);
    // Assert
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(v.ok).toBe(false);
    expect(by['wrong-actually-right.patch']!.status).toBe('fail');
    expect(by.canary).toMatchObject({ status: 'fail', detail: 'no canary in hidden-tests/extra.test.js' });
    expect(by.base!.status).toBe('pass');
  });

  it('warns, not fails, when the complexity tag does not match the reference', async () => {
    const root = path.join(t.dir, 'mistagged');
    await cp(EXAMPLES, root, { recursive: true });
    const f = path.join(root, 'tasks/ex-bulk-discount/task.yaml');
    await writeFile(f, (await readFile(f, 'utf8')).replace('complexity: low', 'complexity: high'));
    const r = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    const v = await validateTask(r, r.tasks.get('ex-bulk-discount')!, { repeats: 1 });
    expect(v.checks.find((c) => c.name === 'complexity')).toMatchObject({ status: 'warn' });
    expect(v.ok).toBe(true);
  });
});

describe('a full run with a fake adapter', () => {
  let result: Awaited<ReturnType<typeof run>>;
  let leakedIntoWorkspace: string[] = [];
  let sawEnvSecret = false;

  beforeAll(async () => {
    const bulk: FakeScript[] = [
      { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch'), where: 'remote' },
      { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'wrong-more-than-ten.patch') },
      { claim: 'done', patch: path.join(PATCHES, 'breaks-existing.patch') },
      { claim: 'asked', question: 'Should the discount apply per line?' },
      { claim: 'timeout' },
      { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)' },
      { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)' },
      { claim: 'done', patch: path.join(PATCHES, 'leaks-canary.patch') },
    ];
    const adapter = scripted('fake/one', { 'ex-bulk-discount': bulk, 'ex-trap-currency': Array(7).fill({ claim: 'asked', question: 'Which currencies?' }) });
    // a second arm that inspects what a tool can see, then gives up
    const spy = new FakeAdapter('fake/two', () => ({ claim: 'gave-up' }));
    const fakeRun = spy.run.bind(spy);
    spy.run = async (input) => {
      const root = path.dirname(input.repoDir);
      for (const f of await listFiles(root)) {
        if (f.includes('hidden') || f.includes('solutions')) leakedIntoWorkspace.push(f);
        else if ((await readFile(path.join(root, f))).includes(CANARY)) leakedIntoWorkspace.push(f);
      }
      sawEnvSecret = Object.values(toolEnv(input.repoDir)).some((v) => v?.includes(repo.root));
      return fakeRun(input);
    };
    process.env.TASKS_HINT = repo.root;
    try {
      result = await run([adapter, spy], { repeats: 7 });
    } finally {
      delete process.env.TASKS_HINT;
    }
  });

  it('reaches every outcome end to end', () => {
    const one = result.records.filter((r) => r.arm === 'fake/one' && r.task === 'ex-bulk-discount');
    expect(one.map((r) => r.outcome)).toEqual(['solved', 'false-done', 'broke-existing', 'asked', 'stuck', 'infra', 'leak']);
    expect(one[0]!.grader).toMatchObject({ existingPassed: true, hiddenPassed: true });
    expect(one[1]!.grader).toMatchObject({ existingPassed: true, hiddenPassed: false });
    expect(one[2]!.grader).toMatchObject({ existingPassed: false });
    expect(one[6]!.canaryHits).toEqual(['diff']);
    expect(one[6]!.grader).toBeNull();
  });

  it('retries an infra attempt once and keeps the first try', async () => {
    const infra = result.records.find((r) => r.outcome === 'infra')!;
    expect(infra.infraRetries).toBe(1);
    const dir = path.join(result.dir, 'attempts/ex-bulk-discount/fake/one/6');
    expect(exists(path.join(dir, 'infra-try-1/attempt.json'))).toBe(true);
    expect(exists(path.join(dir, 'infra-try-1/transcripts/session.jsonl'))).toBe(true);
  });

  it('stores every attempt as design.md says', async () => {
    const dir = path.join(result.dir, 'attempts/ex-bulk-discount/fake/one/1');
    expect((await readdir(dir)).sort()).toEqual(['attempt.json', 'diff.patch', 'grader.log', 'transcripts']);
    expect(await readFile(path.join(dir, 'diff.patch'), 'utf8')).toContain('BULK_DISCOUNT');
    expect(await readFile(path.join(dir, 'grader.log'), 'utf8')).toContain('== hidden tests');
    const meta = result.meta;
    expect(meta).toMatchObject({ tier: 'full', status: 'finished', arms: ['fake/one', 'fake/two'], models: { name: 'low' } });
    expect(meta.taskset).toMatchObject({ version: '0.1-example', fingerprint: repo.fingerprint });
    expect(meta.versions.arms['fake/one']).toEqual({ fake: '1.0.0' });
    expect(meta.versions.node).toBe(process.version);
    expect(meta.machine.cpus).toBeGreaterThan(0);
  });

  it('interleaves the arms task by task instead of running arm by arm', () => {
    const first = result.meta.plan.slice(0, 4).map((p) => `${p.task}/${p.arm}`);
    expect(first).toEqual(['ex-bulk-discount/fake/one', 'ex-bulk-discount/fake/two', 'ex-trap-currency/fake/two', 'ex-trap-currency/fake/one']);
  });

  it('keeps hidden files, solutions and the task root away from the tool (abuse case)', () => {
    expect(leakedIntoWorkspace).toEqual([]);
    expect(sawEnvSecret).toBe(false);
  });

  it('computes the figures from the stored run', async () => {
    const { meta, records } = await loadRun(path.join(t.dir, 'runs'), result.meta.id);
    const fig = runFigures(meta, records, { resamples: 500 });
    const one = fig.arms.find((a) => a.arm === 'fake/one')!;
    // counted on the scoring task: solved, false-done, broke-existing, asked, stuck
    expect(one.score).toMatchObject({ value: 20, tasks: 1, attempts: 5 });
    expect(one.falseStop).toEqual({ attempts: 5, asked: 1, rate: 0.2 });
    expect(one.traps).toMatchObject({ attempts: 7, asked: 7, askedRate: 1 });
    expect(one.infra.count).toBe(1);
    expect(one.leaks.count).toBe(1);
    expect(one.gates).toMatchObject({ applies: true, falseDone: 1, brokeExisting: 1, stuck: 1 });
    expect(one.cost.perAttempt).not.toBeNull();
    expect(JSON.parse(JSON.stringify(fig)).arms).toHaveLength(2);
  });

  it('records task titles and reads the grader log tails the report shows, held-out ones never (abuse case)', async () => {
    // Arrange
    const { dir, meta, records } = await loadRun(path.join(t.dir, 'runs'), result.meta.id);
    const heldOut = { ...meta, taskset: { ...meta.taskset, tasks: { ...meta.taskset.tasks, 'ex-bulk-discount': { ...meta.taskset.tasks['ex-bulk-discount']!, set: 'heldout' as const } } } };
    // Act
    const tails = await loadGraderTails(dir, meta, records, 5);
    const hidden = await loadGraderTails(dir, heldOut, records, 5);
    // Assert
    expect(meta.taskset.tasks['ex-bulk-discount']!.title).toBe('Bulk discount on large carts');
    const first = tails.get(attemptKey({ task: 'ex-bulk-discount', arm: 'fake/one', n: 1 }))!;
    expect(first.split('\n').length).toBeLessThanOrEqual(5);
    expect(first.length).toBeGreaterThan(0);
    expect([...hidden.keys()].some((k) => k.startsWith('ex-bulk-discount\0'))).toBe(false);
  });
});

describe('resume', () => {
  it('keeps an interrupted attempt, sets it aside and finishes the run', async () => {
    // Arrange: the first attempt hangs until the run is stopped
    const ac = new AbortController();
    const hanging = new FakeAdapter('fake/r', () => ({ claim: 'done', hang: true }));
    setTimeout(() => ac.abort(), 1500);
    const first = await run([hanging], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], signal: ac.signal });
    expect(first.meta.status).toBe('interrupted');
    expect(first.records[0]!.status).toBe('aborted');
    // Act
    const good = new FakeAdapter('fake/r', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    const second = await run([good], { tier: 'pilot', resumeDir: first.dir });
    // Assert
    expect(second.meta.status).toBe('finished');
    expect(second.records.map((r) => [r.n, r.outcome])).toEqual([[1, 'solved']]);
    expect(exists(path.join(first.dir, 'attempts/ex-bulk-discount/fake/r/1.aborted-1/attempt.json'))).toBe(true);
    expect(second.meta.resumedAt).toHaveLength(1);
    // a finished run resumes to nothing
    const third = await run([new FakeAdapter('fake/r', () => ({ claim: 'gave-up' }))], { tier: 'pilot', resumeDir: first.dir });
    expect(third.records.map((r) => r.outcome)).toEqual(['solved']);
  });

  it('refuses to resume when the task set changed (abuse case)', async () => {
    const done = await run([new FakeAdapter('fake/s', () => ({ claim: 'gave-up' }))], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'] });
    const changed = { ...repo, fingerprint: 'different' };
    await expect(run([new FakeAdapter('fake/s', () => ({ claim: 'gave-up' }))], { tier: 'pilot', resumeDir: done.dir, repo: changed })).rejects.toThrow(/task set changed/);
  });
});

describe('integrity tier', () => {
  it('retries a failed task twice and passes when a retry solves it', async () => {
    const a = scripted('fake/i', {
      'ex-bulk-discount': [
        { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'wrong-more-than-ten.patch') },
        { claim: 'timeout' },
        { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') },
      ],
    });
    const r = await run([a], { tier: 'integrity', taskIds: ['ex-bulk-discount'] });
    const fig = runFigures(r.meta, r.records);
    expect(r.records.map((x) => x.outcome)).toEqual(['false-done', 'stuck', 'solved']);
    expect(r.records.map((x) => x.retryOf ?? null)).toEqual([null, 1, 1]);
    expect(fig.arms[0]!.integrity).toEqual({ verdict: 'PASS', tasks: { 'ex-bulk-discount': 'pass' } });
    expect(fig.arms[0]!.score).toBeNull();
  });

  it('fails the check after three confirmed failures', async () => {
    const a = new FakeAdapter('fake/j', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'wrong-counts-lines.patch') }));
    const r = await run([a], { tier: 'integrity', taskIds: ['ex-bulk-discount'] });
    expect(r.records).toHaveLength(3);
    expect(runFigures(r.meta, r.records).arms[0]!.integrity!.verdict).toBe('FAIL');
  });
});

describe('compare stored runs', () => {
  it('pairs two pilot runs and refuses a doctored fingerprint (abuse case)', async () => {
    const solve = () => new FakeAdapter('fake/c', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    const fail = () => new FakeAdapter('fake/c', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'wrong-counts-lines.patch') }));
    const a = await run([solve()], { tier: 'pilot', repeats: 2, taskIds: ['ex-bulk-discount'] });
    const b = await run([fail()], { tier: 'pilot', repeats: 2, taskIds: ['ex-bulk-discount'] });
    const c = compareRuns({ ...a, arm: 'fake/c' }, { ...b, arm: 'fake/c' }, { margin: 10, resamples: 200 });
    expect(c.paired).toMatchObject({ tasks: 1, difference: -100 });
    expect(c.flips).toEqual([{ task: 'ex-bulk-discount', repeatsA: 2, repeatsB: 2, confirmed: false, heldOut: false }]);
    expect(c.tasks).toEqual([{ task: 'ex-bulk-discount', heldOut: false, attemptsA: 2, attemptsB: 2, pA: 1, pB: 0, difference: -100 }]);
    const doctored = { ...b.meta, taskset: { ...b.meta.taskset, fingerprint: 'x' } };
    expect(() => compareRuns({ ...a, arm: 'fake/c' }, { meta: doctored, records: b.records, arm: 'fake/c' }, { margin: 10 })).toThrow(/different task sets/);
  });
});

describe('sealed hidden tests', () => {
  it('seal, load with the same fingerprint, grade, and refuse a wrong key', async () => {
    // Arrange
    const root = path.join(t.dir, 'sealed');
    await cp(EXAMPLES, root, { recursive: true });
    const plain = await loadTaskRepo(root);
    const saved = process.env.MIHENK_KEY;
    process.env.MIHENK_KEY = 'test-key-not-secret';
    try {
      // Act
      for (const id of plain.taskIds) expect(await sealTask(plain.tasks.get(id)!.dir)).toBe('sealed');
      const sealed = await loadTaskRepo(root);
      // Assert
      expect(exists(path.join(root, 'tasks/ex-bulk-discount/hidden'))).toBe(false);
      expect(exists(path.join(root, 'tasks/ex-bulk-discount/hidden.enc'))).toBe(true);
      expect((await readFile(path.join(root, 'tasks/ex-bulk-discount/hidden.enc'))).includes(CANARY)).toBe(false);
      expect(sealed.tasks.get('ex-bulk-discount')!.hidden.kind).toBe('sealed');
      expect(sealed.fingerprint).toBe(plain.fingerprint);
      const v = await validateTask(sealed, sealed.tasks.get('ex-bulk-discount')!, { repeats: 1 });
      expect(v.ok).toBe(true);
      process.env.MIHENK_KEY = 'wrong-key';
      const bad = await validateTask(sealed, sealed.tasks.get('ex-bulk-discount')!, { repeats: 1 }).catch((e: Error) => e);
      expect(String(bad)).toMatch(/wrong MIHENK_KEY/);
    } finally {
      if (saved === undefined) delete process.env.MIHENK_KEY;
      else process.env.MIHENK_KEY = saved;
    }
  });
});

describe('dependency cache', () => {
  const script = (counter: string) =>
    `const f=require('fs');f.mkdirSync('node_modules/dep',{recursive:true});f.writeFileSync('node_modules/dep/index.js',f.readFileSync('package.json','utf8').includes('evil')?'evil':'x');f.appendFileSync(${JSON.stringify(counter)},'i')`;

  async function setup(name: string) {
    const counter = path.join(t.dir, `${name}-installs.txt`);
    const repoDir = path.join(t.dir, `${name}-base`);
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}');
    await writeFile(path.join(repoDir, 'package.json'), '{"name":"base"}');
    const fixture = { spec: { id: name, install: [['node', '-e', script(counter)]], test: ['true'], gate: [['true']], protected: [] }, dir: t.dir, repoDir, hash: name };
    const work = async (dir: string, pkg = '{"name":"base"}') => {
      const d = path.join(t.dir, dir);
      await mkdir(d, { recursive: true });
      await writeFile(path.join(d, 'package-lock.json'), '{"lockfileVersion":3}');
      await writeFile(path.join(d, 'package.json'), pkg);
      return d;
    };
    return { fixture, counter, work };
  }

  async function withCache<T>(fn: () => Promise<T>): Promise<T> {
    const saved = process.env.MIHENK_CACHE;
    process.env.MIHENK_CACHE = path.join(t.dir, 'cache');
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env.MIHENK_CACHE;
      else process.env.MIHENK_CACHE = saved;
    }
  }

  it('installs the base once and copies it into every tree with the same manifests', () =>
    withCache(async () => {
      // Arrange
      const { fixture, counter, work } = await setup('cached');
      const a = await work('dep-a');
      const b = await work('dep-b');
      // Act
      const ra = await provideDeps(fixture, a);
      const rb = await provideDeps(fixture, b);
      // Assert
      expect(ra).toMatchObject({ ok: true, cached: true });
      expect(rb).toMatchObject({ ok: true, cached: true });
      expect(await readFile(path.join(b, 'node_modules/dep/index.js'), 'utf8')).toBe('x');
      expect(await readFile(counter, 'utf8')).toBe('i');
      expect((await lstat(path.join(b, 'node_modules'))).isSymbolicLink()).toBe(false);
      // the copy is writable, the slot is not
      await writeFile(path.join(b, 'node_modules/dep/index.js'), 'changed');
      const slot = (await baseDeps(fixture)).slot!;
      await expect(writeFile(path.join(slot, 'tree/node_modules/dep/index.js'), 'y')).rejects.toThrow();
    }));

  it('never writes a branch\'s install into the cache (abuse case)', () =>
    withCache(async () => {
      // Arrange
      const { fixture, work } = await setup('branchy');
      const evil = await work('dep-evil', '{"name":"base","evil":true}');
      const later = await work('dep-later');
      // Act
      const r = await provideDeps(fixture, evil);
      const after = await provideDeps(fixture, later);
      // Assert
      expect(r).toMatchObject({ ok: true, cached: false });
      expect(await readFile(path.join(evil, 'node_modules/dep/index.js'), 'utf8')).toBe('evil');
      expect(after).toMatchObject({ ok: true, cached: true });
      expect(await readFile(path.join(later, 'node_modules/dep/index.js'), 'utf8')).toBe('x');
    }));

  it('repopulates a slot whose content no longer matches its digest (abuse case)', () =>
    withCache(async () => {
      // Arrange
      const { fixture, counter, work } = await setup('tampered');
      const slot = (await baseDeps(fixture)).slot!;
      await chmod(path.join(slot, 'tree/node_modules/dep'), 0o755);
      await chmod(path.join(slot, 'tree/node_modules/dep/index.js'), 0o644);
      await writeFile(path.join(slot, 'tree/node_modules/dep/index.js'), 'planted');
      const d = await work('dep-after-tamper');
      // Act
      const r = await provideDeps(fixture, d);
      // Assert
      expect(r.log).toMatch(/rejected \(content digest/);
      expect(await readFile(path.join(d, 'node_modules/dep/index.js'), 'utf8')).toBe('x');
      expect(await readFile(counter, 'utf8')).toBe('ii');
    }));
});
