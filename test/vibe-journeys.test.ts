import { chmod, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeBatchAdapter } from '../src/adapters/claude-code/batch.js';
import type { BatchAdapter } from '../src/adapters/types.js';
import { mergeBatchFigures } from '../src/figures/merge-batch.js';
import { mergeBatchDir, planMergeBatch, runMergeBatchBenchmark } from '../src/merge/run.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { renderMergeBatch, renderMergeBatchHtml } from '../src/report/merge-batch.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { ROOT, tempDir } from './helpers/env.js';
import { FakeMergeAdapter } from './helpers/fake-merge-adapter.js';
import { fakePerson, makeNoteSet, type PersonStep } from './helpers/note-app.js';

/*
 * App delivery with a person in the session (docs/merge-batch.md, "App
 * delivery"; docs/vibe-coding.md, "A batch"): the runner, the world, the
 * person and the journeys together, on an app a browser can open. The agent,
 * the person and the browser are stand-ins.
 */

const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const right: PersonStep[] = [['open', {}], ['content', { tried: 'I opened the page.' }]];
const MORNING = 'note-morning';
const NIGHT = 'note-night';

let t: Awaited<ReturnType<typeof tempDir>>;
let set: Awaited<ReturnType<typeof makeNoteSet>>;
const saved = { ...process.env };
beforeAll(async () => {
  await chmod(FAKE, 0o755);
  t = await tempDir('vibe-journeys');
  process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  set = await makeNoteSet(path.join(t.dir, 'set'));
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

async function vibe(name: string, steps: object[], looks: PersonStep[][]) {
  const person = await fakePerson(t.dir, looks);
  const env = { FAKE_CLAUDE_MODE: 'script', FAKE_CLAUDE_STEPS: JSON.stringify(steps), FAKE_CLAUDE_COUNT: path.join(t.dir, `count-${name}`), ...person.env };
  return { person, adapter: new ClaudeCodeBatchAdapter({ vibe: true, bin: FAKE, personBin: person.bin, prices: await loadPrices(), env }) };
}

async function run(adapters: BatchAdapter[]) {
  const repo = await loadTaskRepo(set.root);
  return runMergeBatchBenchmark({
    repo,
    mergeBatch: planMergeBatch(repo, 'notes'),
    arms: adapters.map((a) => a.arm),
    adapters: new Map(adapters.map((a) => [a.arm, a])),
    setting: await loadModelSetting('low'),
    settingName: 'low',
    prices: await loadPrices(),
    runsDir: path.join(t.dir, 'runs'),
    view: new PlainView(painter('none'), { write: () => true }),
    signal: new AbortController().signal,
    reevaluateMs: 200,
  });
}
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

describe('app delivery by the vibe coding arm', () => {
  it('reports the journeys, the last look at main and what a person did side by side, for both arms by one definition', async () => {
    // Arrange: the person is content with the second issue, then sees on the final main what they had missed
    const v = await vibe(
      'both',
      [
        { pr: true, write: { 'page.txt': 'Good morning\n' }, say: 'Opened a pull request.' },
        { pr: true, write: { 'foot.txt': 'Good nigth\n' }, say: 'Opened a pull request.' },
        { pr: true, branch: `mihenk/${NIGHT}`, write: { 'foot.txt': 'Good night\n' }, say: 'Fixed.' },
      ],
      [right, right, [['open', {}], ['tell', { message: 'Below the heading it says "Good nigth". I expected "Good night".' }]], right],
    );
    const harness = new FakeMergeAdapter('lonca', { [MORNING]: { claim: 'done', patch: set.patch(MORNING) } }, { acts: true });
    // Act
    const r = await run([harness, v.adapter]);
    // Assert: what the last look found is what the journey needed
    const rec = (arm: string) => r.records.find((x) => x.arm === arm)!;
    expect(rec('claude-code/vibe')).toMatchObject({ solvedOnMain: 2, mainGreen: true, journeys: { appStarts: true, worked: 1, of: 1 }, person: { messages: 1, looks: 4 } });
    expect(rec('lonca')).toMatchObject({ solvedOnMain: 1, journeys: { appStarts: true, worked: 0, of: 1 } });
    // nobody told the person or the agent that main is walked
    expect((await v.person.calls()).map((c) => `${c.systemPrompt}${c.prompt}`).join('\n')).not.toMatch(/journey|hidden|greet-and-part/i);

    const fig = mergeBatchFigures(r.meta, r.records);
    expect(fig.arms.map((a) => [a.name, a.headline])).toEqual([['Lonca + Claude', true], ['Claude vibe coding', true]]);
    const [lonca, person] = [fig.arms[0]!, fig.arms[1]!];
    expect([lonca, person].map((a) => a.figures.journeysWorked!.values)).toEqual([[0], [1]]);
    expect([lonca, person].map((a) => a.figures.personLooks.values)).toEqual([[0], [4]]);
    expect([lonca, person].map((a) => a.figures.handOvers.values)).toEqual([[1], [2]]);
    expect(lonca.figures.personNeededMs.values).toEqual([0]);
    expect(person.figures.personNeededMs.values[0]).toBeGreaterThan(0);

    for (const text of [renderMergeBatch(painter('none'), fig), plain(renderMergeBatchHtml(fig))]) {
      const at = text.indexOf('Claude vibe coding', text.indexOf('journeys that work'));
      const [one, two] = [text.slice(0, at), text.slice(at)];
      expect(one).toMatch(/2 issues at once, at t0; nobody looked at the app/);
      expect(one).toMatch(/journeys that work on the final main, of M\W+0 of 1/);
      expect(one).toMatch(/repeat 1: greet-and-part fails on the final main/);
      expect(two).toMatch(/2 hand-overs one after another, 1 at t0, 1 at t0 \+ .*once more at the final main after the last issue/);
      expect(two).toMatch(/the app starts on the final main\W+yes/);
      expect(two).toMatch(/journeys that work on the final main, of M\W+1 of 1/);
      expect(two).toMatch(/repeat 1: greet-and-part works/);
      expect(two).toMatch(/content at the end of 3 of 3 talks/);
    }
  }, 240_000);

  it('a person who cannot be played leaves the journeys out with everything else (abuse case)', async () => {
    // Arrange: the first issue is delivered and looked at; at the second nobody can look any more
    const v = await vibe('unplayed', [{ pr: true, write: { 'page.txt': 'Good morning\n' } }, { pr: true, write: { 'foot.txt': 'Good night\n' } }], [right, [['say-nothing']]]);
    // Act
    const r = await run([v.adapter]);
    // Assert: main holds both issues, and is still neither walked nor counted
    expect(r.records[0]).toMatchObject({ endedBy: 'infra', journeys: { appStarts: null, worked: null, of: 1 } });
    const log = path.join(mergeBatchDir(r.dir, 'notes', 'claude-code/vibe', 1), 'journeys', 'greet-and-part');
    expect(JSON.parse(await readFile(path.join(log, 'journey.json'), 'utf8'))).toMatchObject({ works: null });
    await expect(readFile(path.join(log, 'grader.log'))).rejects.toThrow();
    const arm = mergeBatchFigures(r.meta, r.records).arms[0]!;
    expect(arm).toMatchObject({ repeats: 0, journeys: { of: 1, repeats: [] }, infra: [expect.stringMatching(/said nothing/)] });
    expect(arm.figures.journeysWorked!.values).toEqual([]);
  }, 180_000);
});
