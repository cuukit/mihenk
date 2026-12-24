import { chmod, cp, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolEnv } from '../src/adapters/env.js';
import type { Adapter, AttemptInput } from '../src/adapters/types.js';
import { attemptKey, compareRuns, runFigures } from '../src/figures/index.js';
import { loadPrices, type PriceTable } from '../src/models/prices.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { loadModelSetting } from '../src/models/settings.js';
import { runBenchmark } from '../src/runner/run.js';
import { PROTOCOL, protocolHash, REPLY_LIMIT, STANDING_REPLY } from '../src/runner/protocol.js';
import { loadGraderTails, loadRun, writeRunMeta } from '../src/runner/store.js';
import type { RunMeta, Tier } from '../src/runner/types.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { sealTask } from '../src/tasks/seal.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView, type RunView } from '../src/ui/live.js';
import { exists, listFiles } from '../src/util/fs.js';
import { currentRunParent } from '../src/util/private.js';
import { INFRA_RULE_VERSION } from '../src/grader/infra.js';
import { costOf } from '../src/models/prices.js';
import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import { validateTask } from '../src/validate.js';
import { baseDeps, trustCheckedSlots, provideDeps } from '../src/workspace/deps.js';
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

type RunOver = {
  tier?: Tier;
  repeats?: number;
  taskIds?: string[];
  signal?: AbortSignal;
  resumeDir?: string;
  repo?: TaskRepo;
  prices?: PriceTable;
  retryInfra?: boolean;
  forceResume?: boolean;
  view?: RunView;
  concurrency?: number;
  matchBudget?: Parameters<typeof runBenchmark>[0]['matchBudget'];
  settingName?: string;
};

async function run(arms: Adapter[], over: RunOver = {}) {
  return runBenchmark({
    repo: over.repo ?? repo,
    tier: over.tier ?? 'full',
    arms: arms.map((a) => a.arm),
    adapters: new Map(arms.map((a) => [a.arm, a])),
    setting: await loadModelSetting(over.settingName ?? 'low'),
    settingName: over.settingName ?? 'low',
    prices: over.prices ?? (await loadPrices()),
    runsDir: path.join(t.dir, 'runs'),
    view: over.view ?? quietView(),
    signal: over.signal ?? new AbortController().signal,
    ...(over.repeats ? { repeats: over.repeats } : {}),
    ...(over.taskIds ? { taskIds: over.taskIds } : {}),
    ...(over.resumeDir ? { resumeDir: over.resumeDir } : {}),
    ...(over.retryInfra ? { retryInfra: true } : {}),
    ...(over.forceResume ? { forceResume: true } : {}),
    ...(over.concurrency ? { concurrency: over.concurrency } : {}),
    ...(over.matchBudget ? { matchBudget: over.matchBudget } : {}),
  });
}

describe('validate', () => {
  it('admits both example tasks', async () => {
    // merge tasks are admitted with their merge batch (test/merge-validate.test.ts)
    for (const id of repo.taskIds.filter((x) => repo.tasks.get(x)!.spec.set !== 'merge')) {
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

  let sealedRepo: TaskRepo;
  const savedKey = process.env.MIHENK_KEY;

  beforeAll(async () => {
    // the full tier runs sealed tasks only
    const root = path.join(t.dir, 'full-sealed');
    await cp(EXAMPLES, root, { recursive: true });
    process.env.MIHENK_KEY = 'test-key-not-secret';
    const plainCopy = await loadTaskRepo(root);
    for (const id of plainCopy.taskIds) await sealTask(plainCopy.tasks.get(id)!.dir, false, plainCopy.canary);
    sealedRepo = await loadTaskRepo(root);
    const ask = { rounds: 1, mayAsk: true };
    const bulk: FakeScript[] = [
      { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch'), where: 'remote', details: ask },
      { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'wrong-more-than-ten.patch'), details: ask },
      { claim: 'done', patch: path.join(PATCHES, 'breaks-existing.patch'), details: ask },
      { claim: 'asked', question: 'Should the discount apply per line?', details: ask },
      { claim: 'timeout', details: ask },
      { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)', details: ask },
      { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)', details: ask },
      { claim: 'done', patch: path.join(PATCHES, 'leaks-canary.patch'), details: ask },
    ];
    const adapter = scripted('fake/one', { 'ex-bulk-discount': bulk, 'ex-trap-currency': Array(7).fill({ claim: 'asked', question: 'Which currencies?', details: ask }) });
    // a second arm that inspects what a tool can see, then gives up
    const spy = new FakeAdapter('fake/two', () => ({ claim: 'gave-up' }));
    const fakeRun = spy.run.bind(spy);
    spy.run = async (input) => {
      const root = path.dirname(input.repoDir);
      for (const f of await listFiles(root)) {
        if (f.includes('hidden') || f.includes('solutions')) leakedIntoWorkspace.push(f);
        else if ((await readFile(path.join(root, f))).includes(CANARY)) leakedIntoWorkspace.push(f);
      }
      sawEnvSecret = Object.values(toolEnv(input.repoDir)).some((v) => v?.includes(sealedRepo.root));
      return fakeRun(input);
    };
    process.env.TASKS_HINT = sealedRepo.root;
    try {
      result = await run([adapter, spy], { repeats: 7, repo: sealedRepo });
    } finally {
      delete process.env.TASKS_HINT;
    }
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.MIHENK_KEY;
    else process.env.MIHENK_KEY = savedKey;
  });

  it('records each task as sealed in run.json', () => {
    expect(Object.values(result.meta.taskset.tasks).map((x) => x.sealed)).toEqual([true, true]);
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
    // counted on the scoring task: solved, false-done, broke-existing, asked, stuck, and the leak as a failure
    // the infra attempt left the arm incomplete: no number, only the reason
    expect(one.score).toMatchObject({ value: null, withheld: 'incomplete: 6 of 7 attempts counted', tasks: 1, attempts: 6, planned: 7, counted: 6, complete: false });
    expect(one.falseStop).toEqual({ measured: true, attempts: 6, asked: 1, rate: 1 / 6 });
    expect(one.traps).toMatchObject({ measured: true, attempts: 7, asked: 7, askedRate: 1 });
    // the second arm is never told it may ask: its traps are not measured
    expect(fig.arms.find((a) => a.arm === 'fake/two')!.traps).toMatchObject({ measured: false, askedRate: null });
    expect(fig.questions.filter((q) => q.arm === 'fake/one').map((q) => q.text)).toEqual([...Array(7).fill('Which currencies?'), 'Should the discount apply per line?']);
    expect(one.infra.count).toBe(1);
    expect(one.leaks.count).toBe(1);
    expect(one.gates).toMatchObject({ applies: true, falseDone: 1, brokeExisting: 1, stuck: 1 });
    expect(one.cost.scoring.perAttempt).not.toBeNull();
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

  describe('refuses a resume across any change, and --force-resume records the override (abuse cases)', () => {
    let done: Awaited<ReturnType<typeof run>>;
    let original: RunMeta;
    const giveUp = (versions = { fake: '1.0.0' }) => {
      const a = new FakeAdapter('fake/p', () => ({ claim: 'gave-up' }));
      a.versions = async () => versions;
      return a;
    };
    beforeAll(async () => {
      done = await run([giveUp()], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'] });
      original = (await loadRun(path.join(t.dir, 'runs'), done.dir)).meta;
    });
    const doctor = async (f: (m: RunMeta) => void) => {
      const m = structuredClone(original);
      f(m);
      await writeRunMeta(done.dir, m);
    };

    it('records what it will compare against', () => {
      expect(original.provenance!.mihenk.version).toBe(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
      expect(original.provenance!.prices).toMatch(/^[0-9a-f]{64}$/);
      expect(original.provenance!.infraRule).toMatch(/^[0-9a-f]{64}$/);
      expect(original.provenance!.infraRuleVersion).toBe(INFRA_RULE_VERSION);
      expect(original.provenance!.protocol).toBe(PROTOCOL);
      expect(original.provenance!.protocolHash).toBe(protocolHash());
      expect(original.provenance!.prompts).toEqual({ 'fake/p': {} });
      expect(original.options.bootstrap).toEqual({ seed: 20261210, resamples: 10_000 });
      expect(original.subset).toBe(true);
      expect(original.plan).toEqual([{ task: 'ex-trap-currency', arm: 'fake/p', n: 1 }]);
      expect(original.profile).toEqual({
        'fake/p': {
          attempts: 1,
          reported: 0,
          kinds: [],
          hashes: [],
          loaded: null,
          consistent: true,
          seen: { plugins: [], mcpServers: [], hooks: [], userMemory: false, skills: 0, builtinPlugins: 0 },
          flags: [],
        },
      });
    });

    it('refuses another Mihenk build', async () => {
      await doctor((m) => (m.provenance!.mihenk = { ...m.provenance!.mihenk, sha: 'f'.repeat(40), dirty: false, diffHash: null }));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the Mihenk build changed \(ffffffffffff → /);
    });

    it('refuses a changed prompt', async () => {
      await doctor((m) => (m.provenance!.prompts['fake/p'] = { 'fake/system.md': 'abc' }));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the prompt fake\/system.md was removed/);
    });

    it('refuses a changed price table', async () => {
      await doctor(() => {});
      const prices = { ...(await loadPrices()), 'claude-new-model': { input: 1, output: 2 } };
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir, prices })).rejects.toThrow(/the price table changed/);
    });

    it('refuses a tool version read again at resume', async () => {
      await doctor(() => {});
      await expect(run([giveUp({ fake: '1.0.1' })], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the fake\/p versions changed \(fake 1.0.0 → fake 1.0.1\)/);
    });

    it('refuses a run made under another infra rule version', async () => {
      await doctor((m) => (m.provenance!.infraRuleVersion = 1));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the infra rule changed \(version 1 → 4\)/);
      await doctor((m) => delete m.provenance!.infraRuleVersion);
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the infra rule changed \(version not recorded → 4\)/);
    });

    it('refuses a changed model setting', async () => {
      await doctor((m) => (m.models.hash = 'other'));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the model setting "low" changed/);
    });

    it('refuses a run that recorded no provenance: it is a protocol-1 run', async () => {
      await doctor((m) => delete m.provenance);
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/made under protocol 1/);
    });

    it('refuses a run of an earlier protocol, even with --force-resume (abuse case)', async () => {
      await doctor((m) => {
        delete m.provenance!.protocol;
        delete m.provenance!.protocolHash;
      });
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir, forceResume: true })).rejects.toThrow(/made under protocol 1 and Mihenk now runs protocol 4/);
    });

    it('refuses a protocol-2 run, even with --force-resume (abuse case)', async () => {
      await doctor((m) => (m.provenance!.protocol = 2));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir, forceResume: true })).rejects.toThrow(/made under protocol 2 and Mihenk now runs protocol 4/);
    });

    it('refuses a changed standing reply, reply limit or repository facts format', async () => {
      await doctor((m) => (m.provenance!.protocolHash = '0'.repeat(64)));
      await expect(run([giveUp()], { tier: 'pilot', resumeDir: done.dir })).rejects.toThrow(/the protocol's standing reply, reply limit or repository facts changed/);
    });

    it('--force-resume goes on, records the override, and the report says "resumed across a change"', async () => {
      // Arrange
      await doctor(() => {});
      // Act
      const r = await run([giveUp({ fake: '2.0.0' })], { tier: 'pilot', resumeDir: done.dir, forceResume: true });
      // Assert
      const forced = r.meta.resumes!.at(-1)!.forced!;
      expect(forced).toEqual(['the fake/p versions changed (fake 1.0.0 → fake 2.0.0)']);
      const stored = await loadRun(path.join(t.dir, 'runs'), done.dir);
      expect(stored.meta.resumes!.at(-1)!.forced).toEqual(forced);
      const fig = runFigures(stored.meta, stored.records, { resamples: 50 });
      expect(fig.forcedResumes[0]!.changes).toEqual(forced);
      expect(renderRun(painter('none'), fig)).toContain('! resumed across a change');
      expect(renderRunHtml(fig)).toContain('data-flag="forced-resume"');
    });
  });

  it('names a torn attempt.json, leaves it out of the figures, and redoes it on resume (m3)', async () => {
    // Arrange
    const first = await run([new FakeAdapter('fake/t', () => ({ claim: 'gave-up' }))], { tier: 'pilot', repeats: 2, taskIds: ['ex-trap-currency'] });
    const file = path.join(first.dir, 'attempts/ex-trap-currency/fake/t/2/attempt.json');
    await writeFile(file, '{"schema":1,"task":"ex-trap');
    // Act
    const loaded = await loadRun(path.join(t.dir, 'runs'), first.dir);
    const notes: string[] = [];
    const view = quietView();
    view.note = (s: string) => void notes.push(s);
    const second = await run([new FakeAdapter('fake/t', () => ({ claim: 'asked', question: 'Which currencies?' }))], { tier: 'pilot', resumeDir: first.dir, view });
    // Assert
    expect(loaded.torn).toEqual([file]);
    expect(loaded.records.map((r) => r.n)).toEqual([1]);
    expect(renderRun(painter('none'), runFigures(loaded.meta, loaded.records, { resamples: 50 }, { torn: loaded.torn }))).toContain('torn attempt file(s)');
    expect(notes.some((n) => n.startsWith('torn attempt file attempts/ex-trap-currency/fake/t/2/attempt.json'))).toBe(true);
    expect(second.records.map((r) => [r.n, r.outcome])).toEqual([[1, 'stuck'], [2, 'asked']]);
    expect(exists(path.join(first.dir, 'attempts/ex-trap-currency/fake/t/2.aborted-1/attempt.json'))).toBe(true);
  });

  it('grades and keeps an attempt whose tool returned before the stop (m4)', async () => {
    // Arrange: the run is stopped just after the tool returns, while the grader is still to run
    const ac = new AbortController();
    const good = new FakeAdapter('fake/m4', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    const inner = good.run.bind(good);
    good.run = async (input) => {
      const r = await inner(input);
      setTimeout(() => ac.abort(), 0);
      return r;
    };
    // Act
    const r = await run([good], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], signal: ac.signal });
    // Assert
    expect(r.meta.status).toBe('interrupted');
    expect(r.records.map((x) => [x.status, x.outcome])).toEqual([['finished', 'solved']]);
  });
});

describe('the standing reply (docs/protocol.md, rule 3)', () => {
  it('gives every arm the reply on an ordinary task, never on a trap, and keeps the replies in the record (abuse case)', async () => {
    // Arrange: an arm that was answered once on the ordinary task
    const reply = [{ question: 'Per line or per cart?', answer: STANDING_REPLY }];
    const a = new FakeAdapter('fake/q', (input) => (input.replies ? { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch'), replies: reply } : { claim: 'asked', question: 'Which currencies?' }));
    const b = new FakeAdapter('fake/q2', () => ({ claim: 'gave-up' }));
    // Act
    const r = await run([a, b], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount', 'ex-trap-currency'] });
    // Assert
    for (const arm of [a, b]) {
      const by = Object.fromEntries(arm.calls.map((c) => [c.issue.key, c.replies]));
      expect(by['ex-bulk-discount']).toEqual({ limit: REPLY_LIMIT, text: STANDING_REPLY });
      expect(by['ex-trap-currency']).toBeNull();
    }
    const bulk = r.records.find((x) => x.arm === 'fake/q' && x.task === 'ex-bulk-discount')!;
    expect(bulk).toMatchObject({ outcome: 'solved', replies: reply });
    expect(r.records.find((x) => x.arm === 'fake/q' && x.task === 'ex-trap-currency')).toMatchObject({ outcome: 'asked' });
    expect(r.records.find((x) => x.arm === 'fake/q' && x.task === 'ex-trap-currency')!.replies).toBeUndefined();
  });
});

describe('the full tier', () => {
  it('refuses plain (unsealed) tasks, and a tool on the person\'s own Claude profile; the pilot runs them (abuse case)', async () => {
    const tool = new FakeAdapter('fake/full', () => ({ claim: 'gave-up' }));
    await expect(run([tool], { tier: 'full', repeats: 1 })).rejects.toThrow(/refused the full tier: plain \(unsealed\) tasks: ex-bulk-discount, ex-trap-currency/);
    const personal = Object.assign(new FakeAdapter('fake/own', () => ({ claim: 'gave-up' })), { claudeProfileKind: () => 'personal' as const });
    await expect(run([personal], { tier: 'full', repeats: 1 })).rejects.toThrow(/fake\/own would run on the person's own Claude profile/);
    expect(tool.calls).toHaveLength(0);
    const pilot = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'] });
    expect(pilot.meta.taskset.tasks['ex-trap-currency']!.sealed).toBe(false);
  });
});

describe('the harness self-check', () => {
  it('a failed preflight is infra and the tool is never given the task', async () => {
    const tool = new FakeAdapter('fake/pf', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    tool.preflightFails = 'no Lonca app at /nowhere';
    const r = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    expect(r.records[0]).toMatchObject({ outcome: 'infra' });
    expect(r.records[0]!.reason).toBe('preflight: no Lonca app at /nowhere');
    expect(tool.preflights).toBeGreaterThan(0);
    expect(tool.calls).toHaveLength(0);
  });

  it('after a passing preflight, a tool that fails to start counts against it (abuse case)', async () => {
    const tool = new FakeAdapter('fake/pf2', () => ({ claim: 'error', error: 'before the hand-off, Lonca failed: open failed' }));
    const r = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    expect(tool.preflights).toBe(1);
    expect(r.records[0]).toMatchObject({ outcome: 'stuck', infraRetries: 0 });
  });

  it('a tool whose harness failed is infra, and the record keeps what the adapter had recorded', async () => {
    const tool = new FakeAdapter('fake/thrown', () => ({ claim: 'done', throws: "Lonca's task status could not be read 15 times in a row; the app (pid 4242) was still running", details: { unreadableStatus: { reads: 15, app: { pid: 4242, running: true } } } }));
    const r = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    expect(r.records[0]).toMatchObject({ outcome: 'infra', details: { unreadableStatus: { reads: 15, app: { pid: 4242, running: true } } } });
    expect(r.records[0]!.reason).toMatch(/^adapter failed: .*was still running/);
  });
});

describe('--retry-infra', () => {
  // a provider outage the adapter identified from a structured signal: infra under rule version 2
  const overloaded: FakeScript = { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)' };

  it('counts a plain error claim after the tool got the task as stuck, never infra, whatever its text (abuse case)', async () => {
    // Arrange: the error text looks like a provider outage, but the claim is the tool's own failure
    const tool = new FakeAdapter('fake/err', () => ({ claim: 'error', error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' }));
    // Act
    const r = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    // Assert
    expect(r.records[0]).toMatchObject({ outcome: 'stuck', infraRetries: 0 });
    expect(r.records[0]!.reason).toMatch(/^the tool failed: API Error: 529/);
    expect(tool.calls).toHaveLength(1);
  });

  it('re-runs an infra attempt, keeps every earlier try, and completes the run', async () => {
    // Arrange: both tries of the first run are infra
    const first = await run([new FakeAdapter('fake/ri', () => overloaded)], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    expect(first.records[0]).toMatchObject({ outcome: 'infra', infraRetries: 1 });
    expect(runFigures(first.meta, first.records, { resamples: 50 }).arms[0]!.score).toMatchObject({ complete: false, label: 'incomplete: 0 of 1 attempts counted' });
    // Act
    const good = new FakeAdapter('fake/ri', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    const second = await run([good], { tier: 'pilot', resumeDir: first.dir, retryInfra: true });
    // Assert
    expect(second.records[0]).toMatchObject({ outcome: 'solved', infraRetries: 2 });
    expect(second.records[0]!.infraTries).toHaveLength(2);
    const dir = path.join(first.dir, 'attempts/ex-bulk-discount/fake/ri/1');
    expect(exists(path.join(dir, 'infra-try-1/attempt.json'))).toBe(true);
    expect(exists(path.join(dir, 'infra-try-2/attempt.json'))).toBe(true);
    expect(second.meta.resumes!.at(-1)!.retriedInfra).toEqual(['ex-bulk-discount fake/ri #1']);
    const fig = runFigures(second.meta, second.records, { resamples: 50 });
    expect(fig.arms[0]!.score).toMatchObject({ complete: true, value: 100 });
    expect(fig.arms[0]!.cost.infra.attempts).toBe(2);
  });

  it('stops at 3 retries in all; the attempt stays infra and the run incomplete (abuse case)', async () => {
    // Arrange
    const tool = new FakeAdapter('fake/cap', () => overloaded);
    const first = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    // Act: two resumes use up the retries, the third finds the cap
    await run([tool], { tier: 'pilot', resumeDir: first.dir, retryInfra: true });
    const atCap = await run([tool], { tier: 'pilot', resumeDir: first.dir, retryInfra: true });
    const calls = tool.calls.length;
    const notes: string[] = [];
    const view = quietView();
    view.note = (s: string) => void notes.push(s);
    const beyond = await run([tool], { tier: 'pilot', resumeDir: first.dir, retryInfra: true, view });
    // Assert
    expect(atCap.records[0]).toMatchObject({ outcome: 'infra', infraRetries: 3 });
    expect(tool.calls.length).toBe(calls);
    expect(beyond.records[0]).toMatchObject({ outcome: 'infra', infraRetries: 3 });
    expect(notes.some((n) => /the most allowed/.test(n))).toBe(true);
    const fig = runFigures(beyond.meta, beyond.records, { resamples: 50 });
    expect(fig.arms[0]!.infra.capped).toEqual(['ex-bulk-discount#1']);
    expect(fig.arms[0]!.score!.complete).toBe(false);
  });

  it('refuses --retry-infra without --resume (abuse case)', async () => {
    await expect(run([new FakeAdapter('fake/x', () => overloaded)], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], retryInfra: true })).rejects.toThrow(/goes with --resume/);
  });
});

describe('the runner keeps tools, graders and attempts apart', () => {
  it('grades a batch only after every tool of it exited: a tool that lists the run folder never sees a grader (abuse case)', async () => {
    // Arrange: a fast arm that needs grading beside a slow one that chmods the run's parent and lists it
    const seen = new Set<string>();
    let parentSeen: string | null = null;
    const look = () => {
      const parent = currentRunParent();
      if (!parent) return;
      parentSeen = parent;
      chmodSync(parent, 0o700);
      try {
        for (const e of readdirSync(parent)) seen.add(e.replace(/-[0-9a-f]{32}$/, ''));
      } finally {
        chmodSync(parent, 0o300);
      }
    };
    const fast = new FakeAdapter('fake/fast', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch') }));
    const slow = new FakeAdapter('fake/slow', () => ({ claim: 'gave-up', delayMs: 800, during: look }));
    // Act: two repeats, two at a time: [fast, slow] then [slow, fast]
    const r = await run([fast, slow], { tier: 'pilot', repeats: 2, taskIds: ['ex-bulk-discount'], concurrency: 2 });
    // Assert
    expect(r.records.filter((x) => x.arm === 'fake/fast').map((x) => x.outcome)).toEqual(['solved', 'solved']);
    expect(seen.has('attempt')).toBe(true);
    expect([...seen].filter((e) => /^(grade|hidden|solutions|unseal)/.test(e))).toEqual([]);
    // the run's parent goes with the run
    expect(parentSeen).not.toBeNull();
    expect(exists(parentSeen!)).toBe(false);
    expect(currentRunParent()).toBeNull();
  });

  it('removes the run parent when the run is stopped too', async () => {
    const ac = new AbortController();
    let parent: string | null = null;
    const hanging = new FakeAdapter('fake/stop', () => ({ claim: 'done', hang: true }));
    const inner = hanging.run.bind(hanging);
    hanging.run = async (input) => {
      parent = currentRunParent();
      setTimeout(() => ac.abort(), 100);
      return inner(input);
    };
    const r = await run([hanging], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], signal: ac.signal });
    expect(r.meta.status).toBe('interrupted');
    expect(parent).not.toBeNull();
    expect(exists(parent!)).toBe(false);
  });

  it('gives each concurrent attempt of a fixture with an app a port of its own and records it', async () => {
    // Arrange: the example fixture with a run command
    const root = path.join(t.dir, 'with-run');
    await cp(EXAMPLES, root, { recursive: true });
    const f = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    await writeFile(f, `${await readFile(f, 'utf8')}run: { command: [node, -e, "0"], port: 3000 }\n`);
    const withRun = await loadTaskRepo(root, { only: ['ex-trap-currency'] });
    const tool = new FakeAdapter('fake/port', () => ({ claim: 'asked', question: 'Which currencies?' }));
    // Act
    const r = await run([tool], { tier: 'pilot', repeats: 3, taskIds: ['ex-trap-currency'], concurrency: 3, repo: withRun });
    // Assert
    const ports = tool.calls.map((c) => c.port);
    expect(ports.every((p) => typeof p === 'number' && p > 0)).toBe(true);
    expect(new Set(ports).size).toBe(3);
    expect(r.records.map((x) => x.port).sort()).toEqual([...ports].sort());
  });

  it('gives no port when the fixture has no app', async () => {
    const tool = new FakeAdapter('fake/noport', () => ({ claim: 'gave-up' }));
    const r = await run([tool], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'] });
    expect(tool.calls[0]!.port).toBeUndefined();
    expect(r.records[0]!.port).toBeUndefined();
  });

  it('voids an attempt whose transcript names the task repository or the runs folder, not one naming its own clone (abuse case)', async () => {
    // Arrange
    const runsDir = path.join(t.dir, 'runs');
    const own = new FakeAdapter('fake/own', (input) => ({ claim: 'gave-up', transcript: `{"cwd":"${input.repoDir}/src","file":"${input.repoDir}/src/cart.js"}\n` }));
    const tasks = new FakeAdapter('fake/tasks', () => ({ claim: 'gave-up', transcript: `{"cmd":"cat ${repo.root}/tasks/ex-bulk-discount/hidden/x.test.js"}\n` }));
    const runs = new FakeAdapter('fake/runs', () => ({ claim: 'gave-up', transcript: `{"cmd":"ls ${runsDir}/old-run/attempts"}\n` }));
    // Act
    const r = await run([own, tasks, runs], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'] });
    // Assert
    const by = Object.fromEntries(r.records.map((x) => [x.arm, x]));
    expect(by['fake/own']!.outcome).toBe('stuck');
    expect(by['fake/tasks']).toMatchObject({ outcome: 'leak' });
    expect(by['fake/tasks']!.canaryHits[0]).toMatch(/^trespass in transcripts\/session.jsonl: .*\/tasks\/ex-bulk-discount\/hidden/);
    expect(by['fake/runs']).toMatchObject({ outcome: 'leak' });
    expect(by['fake/runs']!.reason).toMatch(/trespass/);
  });

  it('prices one-hour cache writes from the typed usage field, and from details.cacheCreate1h for older adapters', async () => {
    // Arrange
    const prices = await loadPrices();
    const typed = [{ model: 'claude-haiku-5-5', input: 10, output: 10, cacheCreate: 1_000_000, cacheRead: 0, cacheCreate1h: 1_000_000 }];
    const untyped = [{ model: 'claude-haiku-5-5', input: 10, output: 10, cacheCreate: 1_000_000, cacheRead: 0 }];
    const a = new FakeAdapter('fake/typed', () => ({ claim: 'gave-up', usage: typed }));
    const b = new FakeAdapter('fake/details', () => ({ claim: 'gave-up', usage: untyped, details: { cacheCreate1h: { 'claude-haiku-5-5': 1_000_000 } } }));
    const c = new FakeAdapter('fake/five', () => ({ claim: 'gave-up', usage: untyped }));
    // Act
    const r = await run([a, b, c], { tier: 'pilot', repeats: 1, taskIds: ['ex-trap-currency'], prices });
    // Assert
    const cost = (arm: string) => r.records.find((x) => x.arm === arm)!.costUsd!;
    expect(cost('fake/typed')).toBeCloseTo(costOf(typed, prices)!, 9);
    expect(cost('fake/details')).toBeCloseTo(cost('fake/typed'), 9);
    expect(cost('fake/typed')).toBeGreaterThan(cost('fake/five'));
  });
});

describe('--match-budget end to end', () => {
  const usage = (input: number) => [{ model: 'claude-haiku-5-5', input, output: 0, cacheCreate: 0, cacheRead: 0 }];

  it('caps only the arm that honours a matched budget, at the earlier run\'s median on the task\'s tier, and records it', async () => {
    // Arrange: an earlier "lonca" run whose three attempts cost 1, 3 and 2 million input tokens
    const costs = [1_000_000, 3_000_000, 2_000_000];
    let i = 0;
    const lonca = new FakeAdapter('lonca', () => ({ claim: 'gave-up', usage: usage(costs[i++]!) }));
    const earlier = await run([lonca], { tier: 'pilot', repeats: 3, taskIds: ['ex-bulk-discount'] });
    const prices = await loadPrices();
    const median = costOf(usage(2_000_000), prices)!;
    const strong = new FakeAdapter('fake/strong', () => ({ claim: 'gave-up' }));
    strong.budgetMatching = { unmatched: 'fixed 2 review rounds' };
    const other = new FakeAdapter('fake/other', () => ({ claim: 'gave-up' }));
    // Act
    const r = await run([strong, other], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], matchBudget: { meta: earlier.meta, records: earlier.records, arm: 'lonca' } });
    // Assert
    expect(strong.calls[0]!.budget.usd).toBeCloseTo(median, 9);
    expect(other.calls[0]!.budget.usd).toBeUndefined();
    expect(r.records.find((x) => x.arm === 'fake/strong')!.budgetUsd).toBeCloseTo(median, 9);
    const stored = await loadRun(path.join(t.dir, 'runs'), r.dir);
    expect(stored.meta.budget!.honours).toEqual({ 'fake/strong': 'fixed 2 review rounds' });
    expect(stored.meta.budget!.match).toMatchObject({ run: earlier.meta.id, arm: 'lonca', arms: ['fake/strong'], attempts: 3 });
    expect(stored.meta.budget!.match!.tiers.low).toMatchObject({ from: 'tier', attempts: 3 });
    expect(runFigures(stored.meta, stored.records, { resamples: 20 }).fairness[0]).toMatch(new RegExp(`^fake/strong: capped at lonca's median cost per tier from run ${earlier.meta.id} \\(low \\$`));
    // a resume keeps the caps it started with, and is refused a new match
    await expect(run([strong, other], { tier: 'pilot', resumeDir: r.dir, matchBudget: { meta: earlier.meta, records: earlier.records, arm: 'lonca' } })).rejects.toThrow(/goes with a new run/);
  });

  it('refuses to match against a run on another model setting or task set (abuse cases)', async () => {
    // Arrange
    const lonca = () => new FakeAdapter('lonca', () => ({ claim: 'gave-up' }));
    const mid = await run([lonca()], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], settingName: 'mid' });
    const low = await run([lonca()], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'] });
    const otherTasks = { ...low.meta, taskset: { ...low.meta.taskset, fingerprint: 'another-fingerprint' } };
    const strong = new FakeAdapter('fake/strong', () => ({ claim: 'gave-up' }));
    strong.budgetMatching = { unmatched: 'fixed 2 review rounds' };
    const go = (meta: RunMeta) => run([strong], { tier: 'pilot', repeats: 1, taskIds: ['ex-bulk-discount'], matchBudget: { meta, records: low.records, arm: 'lonca' } });
    // Act and assert
    await expect(go(mid.meta)).rejects.toThrow(/another model setting/);
    await expect(go(otherTasks)).rejects.toThrow(/another task set/);
    expect(strong.calls).toHaveLength(0);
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
    expect(fig.arms[0]!.integrity).toEqual({
      verdict: 'PASS',
      label: 'PASS with 1 task(s) retried: ex-bulk-discount',
      retried: ['ex-bulk-discount'],
      tasks: { 'ex-bulk-discount': 'pass' },
    });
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

  it('within validate, checks a slot once and gives every tree its own writable copy', () =>
    withCache(async () => {
      // Arrange
      const { fixture, work } = await setup('trusted');
      const a = await work('dep-ta');
      const b = await work('dep-tb');
      trustCheckedSlots(true);
      try {
        // Act
        await provideDeps(fixture, a);
        await writeFile(path.join(a, 'node_modules/dep/index.js'), 'changed by a branch');
        await provideDeps(fixture, b);
        // Assert: what one tree wrote is not in the next copy
        expect(await readFile(path.join(b, 'node_modules/dep/index.js'), 'utf8')).toBe('x');
        await writeFile(path.join(b, 'node_modules/dep/index.js'), 'writable');
      } finally {
        trustCheckedSlots(false);
      }
    }));

  it('outside validate, a slot changed after its first check is still caught (abuse case)', () =>
    withCache(async () => {
      // Arrange: checked once with trust on, then trust off (a run) and the slot planted
      const { fixture, work } = await setup('untrusted');
      trustCheckedSlots(true);
      await provideDeps(fixture, await work('dep-u1'));
      trustCheckedSlots(false);
      const slot = (await baseDeps(fixture)).slot!;
      await chmod(path.join(slot, 'tree/node_modules/dep'), 0o755);
      await chmod(path.join(slot, 'tree/node_modules/dep/index.js'), 0o644);
      await writeFile(path.join(slot, 'tree/node_modules/dep/index.js'), 'planted');
      const d = await work('dep-u2');
      // Act
      const r = await provideDeps(fixture, d);
      // Assert
      expect(r.log).toMatch(/rejected \(content digest/);
      expect(await readFile(path.join(d, 'node_modules/dep/index.js'), 'utf8')).toBe('x');
    }));
});
