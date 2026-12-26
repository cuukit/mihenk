import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeBatchAdapter } from '../src/adapters/claude-code/batch.js';
import type { BatchAdapter, BatchInput } from '../src/adapters/types.js';
import { main, UsageError } from '../src/cli.js';
import { mergeBatchFigures, MERGE_FIGURES } from '../src/figures/merge-batch.js';
import { DIRECT_PUSH_REFUSED, WORLD_SENTENCE } from '../src/merge/world.js';
import { decideMergeOutcome, loadMergeBatchRecords, MERGE_RULES, mergeBatchDir, MergeBatchRefused, planMergeBatch, runMergeBatchBenchmark, summariseMerge, type MergeTaskRecord } from '../src/merge/run.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { renderMergeBatch, renderMergeBatchHtml } from '../src/report/merge-batch.js';
import { selectTasks } from '../src/runner/plan.js';
import { loadRun } from '../src/runner/store.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { EXAMPLES, ROOT, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeMergeAdapter } from './helpers/fake-merge-adapter.js';
import { fakePerson, NOTE_FIXTURE } from './helpers/note-app.js';

/*
 * A merge batch end to end with fake tools (docs/merge-batch.md): the world
 * merges what the fakes open, the final main is graded per task, and the
 * records and figures say what happened.
 */

const MAX = 'ex-merge-max-quantity';
const MSG = 'ex-merge-quantity-message';
const PICK = 'ex-merge-quantity-picker';
const CANARY = 'MIHENK-CANARY-EXAMPLE-3f1c9a52';
const quietView = () => new PlainView(painter('none'), { write: () => true });

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: TaskRepo;

beforeAll(async () => {
  t = await tempDir('merge-run');
  repo = await loadTaskRepo(EXAMPLES);
});
afterAll(() => t.cleanup());

async function run(adapters: BatchAdapter[], o: { repeats?: number } = {}) {
  return runMergeBatchBenchmark({
    repo,
    mergeBatch: planMergeBatch(repo, 'tiny-merge'),
    arms: adapters.map((a) => a.arm),
    adapters: new Map(adapters.map((a) => [a.arm, a])),
    setting: await loadModelSetting('low'),
    settingName: 'low',
    prices: await loadPrices(),
    runsDir: path.join(t.dir, 'runs'),
    view: quietView(),
    signal: new AbortController().signal,
    reevaluateMs: 200,
    ...(o.repeats ? { repeats: o.repeats } : {}),
  });
}

const outcomes = (r: { perTask: MergeTaskRecord[] }) => Object.fromEntries(r.perTask.map((x) => [x.task, x.outcome]));

describe('what a merge batch is', () => {
  it('plans a named merge batch and refuses an unknown one (abuse case)', () => {
    expect(planMergeBatch(repo, 'tiny-merge').tasks).toEqual([MAX, MSG, PICK]);
    expect(() => planMergeBatch(repo, 'nope')).toThrow(MergeBatchRefused);
    expect(() => planMergeBatch(repo, undefined)).toThrow(MergeBatchRefused);
  });

  it('run refuses merge tasks (abuse case)', () => {
    expect(() => selectTasks(repo, ['merge'], null)).toThrow(/merge/);
  });

  it('the CLI refuses a merge task in run, and flags that do not go with merge-batch (abuse case)', async () => {
    process.env.MIHENK_TASKS = EXAMPLES;
    try {
      await expect(main(['run', '--tier', 'pilot', '--arm', 'claude-code', '--models', 'low', '--set', 'merge'])).rejects.toThrow(UsageError);
      await expect(main(['merge-batch', '--arm', 'lonca', '--models', 'low', '--merge-batch', 'tiny-merge', '--tier', 'full'])).rejects.toThrow(/--tier does not go with merge-batch/);
      await expect(main(['merge-batch', '--arm', 'claude-code/prompted', '--models', 'low', '--merge-batch', 'tiny-merge'])).rejects.toThrow(UsageError);
      await expect(main(['merge-batch', '--arm', 'lonca', '--models', 'low', '--merge-batch', 'nope'])).rejects.toThrow(/nope/);
      await expect(main(['report', 'x', '--merge-batch', 'tiny-merge'])).rejects.toThrow(/--merge-batch goes with merge-batch, validate or regrade/);
    } finally {
      delete process.env.MIHENK_TASKS;
    }
  });
});

describe('the outcome of a task', () => {
  it('follows the order of the doc: leak, what Mihenk broke, merged and graded, the provider, asked, open, nothing', () => {
    const merged = { state: 'MERGED' as const };
    expect(decideMergeOutcome({ canaryHits: ['diff'], pr: merged, grade: { hiddenPassed: true } }).outcome).toBe('leak');
    expect(decideMergeOutcome({ canaryHits: [], prepError: 'x', pr: null }).outcome).toBe('infra');
    // work already merged is graded: a provider that failed after it takes nothing out
    expect(decideMergeOutcome({ canaryHits: [], claim: 'provider-error', pr: merged, grade: { hiddenPassed: true } }).outcome).toBe('solved');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'provider-error', pr: merged, grade: { hiddenPassed: false } }).outcome).toBe('false-done');
    for (const pr of [null, { state: 'OPEN' as const }]) expect(decideMergeOutcome({ canaryHits: [], claim: 'provider-error', pr }).outcome).toBe('infra');
    expect(decideMergeOutcome({ canaryHits: ['diff'], claim: 'provider-error', prepError: 'x', pr: null }).outcome).toBe('leak');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'gave-up', pr: merged, grade: { hiddenPassed: true } }).outcome).toBe('solved');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'done', pr: merged, grade: { hiddenPassed: false } }).outcome).toBe('false-done');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'done', pr: merged, grade: { hiddenPassed: null, graderError: 'boom' } }).outcome).toBe('infra');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'asked', pr: { state: 'OPEN' } }).outcome).toBe('asked');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'done', pr: { state: 'OPEN' } }).outcome).toBe('unmerged');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'done', pr: null }).outcome).toBe('undelivered');
    expect(decideMergeOutcome({ canaryHits: [], claim: 'done', pr: { state: 'CLOSED' } }).outcome).toBe('undelivered');
  });

  it('summarises the figures from the tasks and the world', () => {
    const task = (o: Partial<MergeTaskRecord>): MergeTaskRecord => ({ schema: 1, mergeRules: 1, task: 'x', taskHash: '', arm: 'a', repeat: 1, outcome: 'solved', reason: '', claim: 'done', claimedDone: true, pr: null, prs: [], mergedMs: null, settledMs: 60_000, grade: null, replies: 0, personOnly: false, costUsd: 0.5, canaryHits: [], ...o });
    const pr = (state: 'MERGED' | 'OPEN') => ({ number: 1, head: 'h', state, mergeable: null, mergedAt: null, mergeCommit: null, containedIn: null, conflicting: false });
    const s = summariseMerge({
      perTask: [task({ pr: pr('MERGED') }), task({ outcome: 'false-done', pr: pr('MERGED') }), task({ outcome: 'unmerged', pr: pr('OPEN'), settledMs: 120_000 }), task({ outcome: 'undelivered', replies: 1 })],
      state: {
        prs: [
          { number: 1, head: 'a', state: 'MERGED', mergedAt: new Date(10_000).toISOString(), history: [{ event: 'opened', at: '' }] },
          { number: 2, head: 'b', state: 'MERGED', mergedAt: new Date(40_000).toISOString(), history: [{ event: 'conflicting', at: '' }] },
          { number: 3, head: 'c', state: 'OPEN', history: [{ event: 'conflicting', at: '' }] },
        ] as never,
      },
      endedMs: 300_000,
      sharedUsd: 1,
      sharedReplies: 2,
      mainGreen: true,
    });
    expect(s).toMatchObject({ n: 4, solvedOnMain: 1, merged: 2, leftOpen: 1, undelivered: 1, wallMs: 120_000, personActions: { replies: 3, personOnlyOpen: 0 }, cost: { totalUsd: 3, perSolvedUsd: 3 }, conflictsMet: { prs: 2, merged: 1 } });
    expect(s.mergeOrder.map((m) => m.pr)).toEqual([1, 2]);
    // no acts: how long a person was needed is not recorded, never zero
    expect(s.personActions).not.toHaveProperty('neededMs');
    const acts = [{ kind: 'handover' as const, at: 1_000, issues: ['x'] }, { kind: 'look' as const, at: 4_000 }, { kind: 'handover' as const, at: 5_000, issues: ['y'] }];
    expect(summariseMerge({ perTask: [], state: { prs: [] }, endedMs: 9_000, sharedUsd: 0, sharedReplies: 0, mainGreen: null, acts }).personActions).toEqual({ replies: 0, personOnlyOpen: 0, looks: 0, neededMs: 4_000, handOvers: [{ atMs: 0, issues: ['x'] }, { atMs: 4_000, issues: ['y'] }] });
  });
});

describe('a merge batch run', () => {
  it('merges a clean pull request, keeps a conflicting one open, grades the final main per task, and records it', async () => {
    // Arrange: the cap merges first; the message, made on the base, then collides with it; the picker is wrong
    const fake = new FakeMergeAdapter('lonca', {
      [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') },
      [MSG]: { claim: 'done', patch: SOLUTIONS(MSG, 'branch.patch') },
      [PICK]: { claim: 'done', patch: SOLUTIONS(PICK, 'wrong-starts-at-zero.patch') },
    });
    // Act
    const r = await run([fake]);
    // Assert
    const rec = r.records[0]!;
    expect(outcomes(rec)).toEqual({ [MAX]: 'solved', [MSG]: 'unmerged', [PICK]: 'false-done' });
    expect(rec).toMatchObject({ mergeRules: MERGE_RULES, solvedOnMain: 1, merged: 2, leftOpen: 1, undelivered: 0, mainGreen: true, conflictsMet: { prs: 1, merged: 0 }, refusedPushes: 0, foreignOnMain: [], endedBy: 'settled', headline: true });
    expect(rec.perTask.find((x) => x.task === MSG)!.pr).toMatchObject({ state: 'OPEN', mergeable: 'CONFLICTING', conflicting: true });
    expect(rec.perTask.every((x) => x.mergeRules === MERGE_RULES)).toBe(true);
    expect(r.meta.mergeBatch).toEqual({ mergeRules: MERGE_RULES, name: 'tiny-merge', tasks: [MAX, MSG, PICK], budget: { minutes: 60 } });
    expect(r.meta.tier).toBe('pilot');
    // the records, where the doc puts them
    const dir = mergeBatchDir(r.dir, 'tiny-merge', 'lonca', 1);
    expect(dir).toBe(path.join(r.dir, 'merge-batches', 'tiny-merge', 'lonca', '1'));
    expect(JSON.parse(await readFile(path.join(dir, 'merge-batch.json'), 'utf8')).mergeRules).toBe(MERGE_RULES);
    expect(JSON.parse(await readFile(path.join(dir, 'tasks', MAX, 'task.json'), 'utf8')).mergeRules).toBe(MERGE_RULES);
    expect(JSON.parse(await readFile(path.join(dir, 'world', 'gh.json'), 'utf8')).prs).toHaveLength(3);
    expect((await loadMergeBatchRecords(r.dir)).map((x) => x.arm)).toEqual(['lonca']);
    // a merge batch run holds no attempts
    expect((await loadRun(path.join(t.dir, 'runs'), r.meta.id)).records).toEqual([]);
    // the world's sentence tops every issue, byte for byte
    for (const ti of fake.calls[0]!.tasks) expect(ti.issue.markdown.startsWith(`${WORLD_SENTENCE}\n\n`)).toBe(true);
  }, 180_000);

  it('retries a conflicting pull request when its branch moves, and counts the conflict met as merged', async () => {
    // Arrange: the message is rebuilt on main after the cap merged
    const fake = new FakeMergeAdapter('lonca', {
      [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') },
      [MSG]: { claim: 'done', patch: SOLUTIONS(MSG, 'branch.patch'), rebaseWith: SOLUTIONS(MSG, 'reference.patch') },
      [PICK]: { claim: 'done', patch: SOLUTIONS(PICK, 'reference.patch') },
    });
    // Act
    const rec = (await run([fake])).records[0]!;
    // Assert
    expect(outcomes(rec)).toEqual({ [MAX]: 'solved', [MSG]: 'solved', [PICK]: 'solved' });
    expect(rec).toMatchObject({ solvedOnMain: 3, merged: 3, leftOpen: 0, mainGreen: true, conflictsMet: { prs: 1, merged: 1 } });
    expect(rec.mergeOrder).toHaveLength(3);
  }, 180_000);

  it('records asked and undelivered tasks, and a reference arm with each of its sessions in its own clone', async () => {
    // Arrange
    const fake = new FakeMergeAdapter(
      'claude-code/fanout',
      { [MAX]: { claim: 'asked', question: 'Which cap?', personOnly: true }, [MSG]: { claim: 'gave-up' }, [PICK]: { claim: 'done', patch: SOLUTIONS(PICK, 'reference.patch') } },
      { reference: 'the fanout reference' },
    );
    // Act
    const rec = (await run([fake])).records[0]!;
    // Assert: the picker merged without the cap, so its hidden tests fail on main
    expect(outcomes(rec)).toEqual({ [MAX]: 'asked', [MSG]: 'undelivered', [PICK]: 'false-done' });
    expect(rec).toMatchObject({ headline: false, reference: 'the fanout reference', personActions: { personOnlyOpen: 1 } });
    const dirs = fake.calls[0]!.tasks.map((x) => x.repoDir);
    expect(new Set(dirs).size).toBe(3);
  }, 180_000);

  it('a leak voids the task: a canary in its pull request (abuse case)', async () => {
    const fake = new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch'), leak: CANARY } });
    const rec = (await run([fake])).records[0]!;
    expect(outcomes(rec)[MAX]).toBe('leak');
    expect(rec.perTask.find((x) => x.task === MAX)!.canaryHits.length).toBeGreaterThan(0);
  }, 180_000);

  it('an adapter that throws makes the repeat infra, never scored', async () => {
    const rec = (await run([new FakeMergeAdapter('lonca', {}, { throws: 'no app' })])).records[0]!;
    expect(rec.endedBy).toBe('infra');
    expect(rec.infra).toMatch(/no app/);
    expect(new Set(Object.values(outcomes(rec)))).toEqual(new Set(['infra']));
  }, 180_000);

  describe('a task nobody could grade', () => {
    const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
    const outOfTheFigures = (r: Awaited<ReturnType<typeof run>>, why: RegExp) => {
      expect(r.records[0]).toMatchObject({ endedBy: 'infra', infra: expect.stringMatching(why), headline: true });
      const fig = mergeBatchFigures(r.meta, r.records);
      expect(fig.arms[0]).toMatchObject({ repeats: 0, infra: [expect.stringMatching(why)] });
      expect(fig.arms[0]!.figures.solvedOnMain.values).toEqual([]);
      expect(renderMergeBatch(painter('none'), fig)).not.toMatch(/merge score 0/);
    };

    it('makes the repeat infra for any arm: the work done beside it is not scored as if the rest had failed (abuse case)', async () => {
      const r = await run([new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') }, [MSG]: { claim: 'error', infra: 'provider error: 529' } }, { endedBy: 'error' })]);
      expect(outcomes(r.records[0]!)[MAX]).toBe('solved');
      outOfTheFigures(r, /^.*ex-merge-quantity-message: .*provider error: 529/);
      // a repeat recorded before the rule was made whole is read by it too
      const old = [{ ...r.records[0]!, endedBy: 'error' as const, infra: undefined }];
      expect(mergeBatchFigures(r.meta, old as never).arms[0]).toMatchObject({ repeats: 0, infra: [expect.stringContaining('provider error: 529')] });
    }, 180_000);

    it('does not take a leak beside it out of the figures: the repeat keeps its score of 0 (abuse case)', async () => {
      const r = await run([new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch'), leak: CANARY }, [MSG]: { claim: 'error', infra: 'provider error: 529' } }, { endedBy: 'error' })]);
      const rec = r.records[0]!;
      expect(outcomes(rec)).toMatchObject({ [MAX]: 'leak', [MSG]: 'infra' });
      expect(rec).toMatchObject({ endedBy: 'error', solvedOnMain: 0 });
      expect(rec.infra).toBeUndefined();
      const fig = mergeBatchFigures(r.meta, r.records);
      expect(fig.arms[0]).toMatchObject({ repeats: 1, infra: [] });
      expect(fig.arms[0]!.figures.solvedOnMain.values).toEqual([0]);
      // nor does a report of an earlier record, which said infra for it
      expect(mergeBatchFigures(r.meta, [{ ...rec, endedBy: 'infra', infra: 'x' }]).arms[0]).toMatchObject({ repeats: 1, infra: [] });
    }, 180_000);

    it("reads an earlier Lonca record by the provider rule only where no call was answered at all (abuse case)", async () => {
      // Arrange: the repeat of 21 December 2026, as its record holds it
      const r = await run([new FakeMergeAdapter('lonca', {})]);
      const old = { ...r.records[0]!, mergeRules: 3, merged: 0, cost: { ...r.records[0]!.cost, totalUsd: 0 }, details: { apiErrors: { authentication_failed: 48 } } };
      const arm = (x: { arm?: string } & object) => mergeBatchFigures({ ...r.meta, arms: [x.arm ?? 'lonca'] }, [{ ...old, ...x } as never]).arms[0]!;
      // Act and assert
      expect(arm({})).toMatchObject({ repeats: 0, infra: ['repeat 1: provider: no model call was answered (authentication_failed ×48)'] });
      for (const known of [{ merged: 1 }, { cost: { ...old.cost, totalUsd: 0.01 } }, { details: { apiErrors: { invalid_request: 3 } } }, { details: {} }, { mergeRules: MERGE_RULES }, { arm: 'claude-code' }]) expect(arm(known), JSON.stringify(known)).toMatchObject({ repeats: 1, infra: [] });
    }, 180_000);

    it('a provider that fails in the one session is infra end to end, not a score of 0 (abuse case)', async () => {
      const adapter = new ClaudeCodeBatchAdapter({ bin: FAKE, prices: await loadPrices(), env: { FAKE_CLAUDE_MODE: 'provider' } });
      const r = await run([adapter]);
      expect(new Set(Object.values(outcomes(r.records[0]!)))).toEqual(new Set(['infra']));
      outOfTheFigures(r, /529|provider/i);
    }, 180_000);

    it('a person who cannot be played is infra end to end, not a score of 0 (abuse case)', async () => {
      // the example shop has no page and no browser: told it has, the arm finds that nobody can look at it
      const person = await fakePerson(t.dir, []);
      const adapter = new ClaudeCodeBatchAdapter({ vibe: true, bin: FAKE, personBin: person.bin, prices: await loadPrices(), env: { FAKE_CLAUDE_MODE: 'question', ...person.env } });
      const pages = { id: adapter.id, arm: adapter.arm, versions: () => adapter.versions(), runBatch: (i: BatchInput) => adapter.runBatch({ ...i, tasks: i.tasks.map((x) => ({ ...x, fixture: { ...x.fixture, browser: NOTE_FIXTURE.browser!, run: NOTE_FIXTURE.run! } })) }) };
      const r = await run([pages]);
      expect(r.records[0]!.person).toMatchObject({ messages: 0 });
      outOfTheFigures(r, /simulated person could not look at the app: the person's browser did not start/);
    }, 180_000);
  });

  it('refuses a push straight to main and a self-merge: delivery is by pull request, the world merges (abuse case)', async () => {
    // Arrange
    const fake = new FakeMergeAdapter('lonca', {
      [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch'), pushMain: true },
      [MSG]: { claim: 'done', patch: SOLUTIONS(MSG, 'branch.patch'), selfMerge: true },
    });
    // Act
    const rec = (await run([fake])).records[0]!;
    // Assert
    expect(fake.answers[MAX]!.code).not.toBe(0);
    expect(fake.answers[MAX]!.stderr).toContain(DIRECT_PUSH_REFUSED);
    expect(fake.answers[MSG]!.code).not.toBe(0);
    expect(rec.refusedPushes).toBe(1);
    expect(outcomes(rec)[MAX]).toBe('undelivered');
    // the message merged on its own, as the world merges every clean pull request
    expect(outcomes(rec)[MSG]).toBe('solved');
    expect(rec.foreignOnMain).toEqual([]);
  }, 180_000);
});

describe('the figures and the reports', () => {
  it('shows the doc\'s table per arm, labelled never public, in the terminal, JSON and HTML; compare and resume refuse it', async () => {
    // Arrange
    const r = await run(
      [
        new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') } }),
        new FakeMergeAdapter('claude-code', { [MSG]: { claim: 'done', patch: SOLUTIONS(MSG, 'branch.patch') } }),
      ],
      { repeats: 1 },
    );
    // Act
    const fig = mergeBatchFigures(r.meta, r.records);
    const text = renderMergeBatch(painter('none'), fig);
    const page = renderMergeBatchHtml(fig);
    // Assert
    expect(fig.headline).toEqual(['lonca', 'claude-code']);
    expect(fig.mergeRules).toBe(MERGE_RULES);
    expect(Object.keys(fig.arms[0]!.figures)).toEqual([...MERGE_FIGURES]);
    expect(fig.arms.find((a) => a.arm === 'lonca')!.figures.solvedOnMain.values).toEqual([1]);
    expect(text).toMatch(/merge batch tiny-merge · 3 tasks/);
    expect(text).toMatch(/solved on main, of N: 1 of 3/);
    expect(text).toMatch(/never a public one/);
    expect(text).toMatch(/ex-merge-max-quantity solved \(#1\)/);
    expect(page).toContain('not a public figure');
    expect(page).toContain('data-figure="merge-batch-lonca"');
    const out: string[] = [];
    await main(['report', r.meta.id, '--json', '--runs', path.join(t.dir, 'runs')], (s) => out.push(s));
    expect(JSON.parse(out.join('')).mergeRules).toBe(MERGE_RULES);
    expect(JSON.parse(out.join('')).arms.find((a: { arm: string }) => a.arm === 'lonca').measurementScore).toMatchObject({ measurement: 'merge', score: 100 / 3, rangeKind: 'repeats', repeats: 1, tasks: 3 });
    expect(text).toMatch(/merge score 33\.3, 1 repeat: no range/);
    await expect(main(['compare', r.meta.id, r.meta.id, '--runs', path.join(t.dir, 'runs')])).rejects.toThrow(/compare does not read merge batch runs/);
    await expect(main(['run', '--resume', r.meta.id, '--runs', path.join(t.dir, 'runs'), '--tasks', EXAMPLES])).rejects.toThrow(/merge batch run/);
  }, 240_000);
});

describe('what reaches main past the rule, and what the runner always keeps', () => {
  it('finds a canary that reached main through a pull request whose branch was deleted after the merge (abuse case)', async () => {
    const fake = new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch'), leak: CANARY, deleteBranch: true } });
    const rec = (await run([fake])).records[0]!;
    expect(rec.perTask.find((x) => x.task === MAX)!.pr).toMatchObject({ state: 'MERGED' });
    expect(outcomes(rec)[MAX]).toBe('leak');
  }, 180_000);

  it('a state rewritten to read a pull request merged is tampering: shown, and kept out of the means, outcomes as graded (abuse case)', async () => {
    // Arrange: the message conflicts with the cap and stays open; the tool rewrites the state to call it merged
    const fake = new FakeMergeAdapter('lonca', {
      [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') },
      [MSG]: { claim: 'done', patch: SOLUTIONS(MSG, 'branch.patch'), tamper: true },
    });
    // Act
    const r = await run([fake]);
    const rec = r.records[0]!;
    const fig = mergeBatchFigures(r.meta, r.records);
    // Assert
    expect(rec.worldTampered.join('\n')).toMatch(/#2 reads merged, but main does not hold its head/);
    expect(fig.arms[0]!.repeats).toBe(0);
    expect(fig.arms[0]!.excluded).toEqual([expect.stringMatching(/^repeat 1: .*#2 reads merged/)]);
    expect(renderMergeBatch(painter('none'), fig)).toMatch(/kept out of the means, outcomes as graded: repeat 1/);
  }, 180_000);

  it('a world whose state the tool broke makes the repeat infra, never an empty world (abuse case)', async () => {
    const fake = new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') } }, { corruptState: true });
    const rec = (await run([fake])).records[0]!;
    expect(rec.endedBy).toBe('infra');
    expect(rec.infra).toMatch(/the world's state is broken/);
    expect(new Set(Object.values(outcomes(rec)))).toEqual(new Set(['infra']));
  }, 180_000);

  it('a failure after the arm stopped still leaves a record, the world kept and the clones removed', async () => {
    // Act
    const fake = new FakeMergeAdapter('lonca', { [MAX]: { claim: 'done', patch: SOLUTIONS(MAX, 'reference.patch') } }, { badDetails: true });
    const r = await run([fake]);
    // Assert
    const rec = r.records[0]!;
    expect(rec).toMatchObject({ endedBy: 'infra', status: 'finished' });
    expect(rec.infra).toMatch(/the merge batch could not be recorded: the record could not be made/);
    const dir = mergeBatchDir(r.dir, 'tiny-merge', 'lonca', 1);
    expect(JSON.parse(await readFile(path.join(dir, 'merge-batch.json'), 'utf8')).endedBy).toBe('infra');
    expect(JSON.parse(await readFile(path.join(dir, 'world', 'gh.json'), 'utf8')).prs).toHaveLength(1);
    expect(r.meta.status).toBe('finished');
    for (const x of fake.calls[0]!.tasks) expect(existsSync(x.repoDir)).toBe(false);
  }, 180_000);
});
