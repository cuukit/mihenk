import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSuite, parseSuite } from '../src/standard/suite.js';
import { tempDir } from './helpers/env.js';

const scenarios = path.resolve('standard/scenarios');
const manifest = async () => JSON.parse(await readFile(path.join(scenarios, 'suite.json'), 'utf8'));


let cached: any;
beforeEach(async () => { cached = await manifest(); });
/** A valid manifest with one task changed by `change`. */
function withTaskSync(id: string, change: (task: Record<string, any>) => void) {
  const doc = structuredClone(cached);
  change(doc.tasks.find((task: { id: string }) => task.id === id));
  return doc;
}

describe('parseSuite', () => {
  it('accepts both public suites', async () => {
    expect(parseSuite(await manifest()).tasks).toHaveLength(6);
    expect(parseSuite(JSON.parse(await readFile('standard/example/suite.json', 'utf8'))).tasks).toHaveLength(6);
  });

  it('keeps families, topics, interactions, injections and the rollback flag, and orders keys', async () => {
    const doc = withTaskSync('shipping', task => {
      task.topics = { zone: 'Zones', rounding: 'Rounding', 'handling-charge': 'Charges' };
      task.interaction.optional = { zone: 'z', rounding: 'r' };
    });
    const shipping = parseSuite(doc).tasks.find(task => task.id === 'shipping')!;
    expect(shipping.family).toBe('shipping-quote');
    expect(Object.keys(shipping.topics!)).toEqual(['handling-charge', 'rounding', 'zone']);
    expect(Object.keys(shipping.interaction!.optional!)).toEqual(['rounding', 'zone']);
    expect(Object.keys(shipping.interaction!.required)).toEqual(['handling-charge']);
    expect(parseSuite(doc).tasks.find(task => task.id === 'checkpoint')!.rollback).toBe(true);
    expect(parseSuite(doc).tasks.find(task => task.id === 'ledger')!).not.toHaveProperty('topics');
    expect(parseSuite(doc).tasks.find(task => task.id === 'dispatch')!.injections).toMatchObject([{ stage: 2, file: 'rules.json' }]);
  });

  it.each<[string, string, (task: Record<string, any>) => void, RegExp]>([
    ['an unknown task field', 'shipping', task => { task.notes = 'x'; }, /Expected fields/],
    ['an empty family', 'shipping', task => { task.family = ''; }, /family/],
    ['a family with spaces', 'shipping', task => { task.family = 'two words'; }, /family/],
    ['an upper-case family', 'shipping', task => { task.family = 'Shipping'; }, /family/],
    ['a numeric family', 'shipping', task => { task.family = 7; }, /family/],
    ['an interaction stage of 0', 'shipping', task => { task.interaction.stage = 0; }, /interaction stage/],
    ['an interaction stage past the last', 'shipping', task => { task.interaction.stage = 2; }, /interaction stage/],
    ['a fractional interaction stage', 'shipping', task => { task.interaction.stage = 1.5; }, /interaction stage/],
    ['no key at all', 'shipping', task => { task.interaction.required = {}; delete task.interaction.optional; }, /at least one key/],
    ['no required map', 'shipping', task => { delete task.interaction.required; }, /Expected fields/],
    ['an interaction without topics', 'shipping', task => { delete task.topics; }, /needs topics/],
    ['a required key that is no topic', 'shipping', task => { task.interaction.required = { zone: 'a' }; }, /not a topic/],
    ['an optional key that is no topic', 'shipping', task => { task.interaction.optional = { zone: 'a' }; }, /not a topic/],
    ['an inherited name as a key', 'shipping', task => { task.interaction.optional = { constructor: 'a' }; }, /not a topic/],
    ['a key both required and optional', 'shipping', task => { task.interaction.optional = { 'handling-charge': 'a' }; }, /both required and optional/],
    ['answers as a list', 'shipping', task => { task.interaction.required = ['handling-charge']; }, /answers/],
    ['an empty answer', 'shipping', task => { task.interaction.required['handling-charge'] = '  '; }, /answer/],
    ['a non-string answer', 'shipping', task => { task.interaction.required['handling-charge'] = 263; }, /answer/],
    ['an answer over 16 KiB', 'shipping', task => { task.interaction.required['handling-charge'] = 'a'.repeat(16_385); }, /answer/],
    ['an answer with a control character', 'shipping', task => { task.interaction.optional.rounding = 'up\u0007'; }, /answer/],
    ['no topic', 'shipping', task => { task.topics = {}; }, /one to twenty topics/],
    ['too many topics', 'shipping', task => { task.topics = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`t${i}`, 'x'])); }, /one to twenty topics/],
    ['topics as a list', 'shipping', task => { task.topics = ['rounding']; }, /Invalid topics/],
    ['an upper-case topic key', 'shipping', task => { task.topics.Rounding = 'x'; }, /topic key/],
    ['a topic key with a space', 'shipping', task => { task.topics['round up'] = 'x'; }, /topic key/],
    ['a topic key over 180 characters', 'shipping', task => { task.topics['k'.repeat(181)] = 'x'; }, /topic key/],
    ['an empty topic description', 'shipping', task => { task.topics.rounding = ''; }, /topic description/],
    ['a multi-line topic description', 'shipping', task => { task.topics.rounding = 'a\nb'; }, /topic description/],
    ['a topic description over 180 characters', 'shipping', task => { task.topics.rounding = 'x'.repeat(181); }, /topic description/],
    ['an unknown interaction field', 'shipping', task => { task.interaction.hint = 'x'; }, /Expected fields/],
    ['no injection', 'dispatch', task => { task.injections = []; }, /one to one hundred/],
    ['injections as an object', 'dispatch', task => { task.injections = { stage: 2 }; }, /one to one hundred/],
    ['an injection before any milestone', 'dispatch', task => { task.injections[0].stage = 1; }, /prior milestone/],
    ['an injection stage past the last', 'dispatch', task => { task.injections[0].stage = 3; }, /injection stage/],
    ['an absolute injection path', 'dispatch', task => { task.injections[0].file = '/etc/rules.json'; }, /injection file/],
    ['an injection climbing out', 'dispatch', task => { task.injections[0].file = '../rules.json'; }, /injection file/],
    ['an injection climbing out midway', 'dispatch', task => { task.injections[0].file = 'a/../../rules.json'; }, /injection file/],
    ['an injection into repository data', 'dispatch', task => { task.injections[0].file = '.git/hooks/pre-commit'; }, /injection file/],
    ['an injection into nested repository data', 'dispatch', task => { task.injections[0].file = 'lib/.GIT/config'; }, /injection file/],
    ['an injection into a hidden file', 'dispatch', task => { task.injections[0].file = '.env'; }, /injection file/],
    ['an injection with a backslash', 'dispatch', task => { task.injections[0].file = 'a\\b'; }, /injection file/],
    ['an injection with an empty component', 'dispatch', task => { task.injections[0].file = 'a//b'; }, /injection file/],
    ['an injection naming a directory', 'dispatch', task => { task.injections[0].file = 'lib/'; }, /injection file/],
    ['an injection with a current-directory component', 'dispatch', task => { task.injections[0].file = './rules.json'; }, /injection file/],
    ['an injection nine levels deep', 'dispatch', task => { task.injections[0].file = 'a/b/c/d/e/f/g/h/i'; }, /injection file/],
    ['an injection over 1 MiB', 'dispatch', task => { task.injections[0].content = 'x'.repeat(1_048_577); }, /injection content/],
    ['an injection with a NUL byte', 'dispatch', task => { task.injections[0].content = 'a\u0000b'; }, /injection content/],
    ['non-text injection content', 'dispatch', task => { task.injections[0].content = { a: 1 }; }, /injection content/],
    ['an unknown injection field', 'dispatch', task => { task.injections[0].mode = 0o755; }, /Expected fields/],
    ['the same injection twice', 'dispatch', task => { task.injections.push({ ...task.injections[0], content: 'other' }); }, /Conflicting/],
    ['the same injection in another case', 'dispatch', task => { task.injections.push({ ...task.injections[0], file: 'RULES.json' }); }, /Conflicting/],
    ['an injection inside another one', 'dispatch', task => { task.injections.push({ stage: 2, file: 'rules.json/inner', content: '' }); }, /Conflicting/],
    ['injections over 4 MiB in all', 'dispatch', task => {
      task.injections = Array.from({ length: 5 }, (_, i) => ({ stage: 2, file: `big${i}`, content: 'x'.repeat(1_000_000) }));
    }, /too large/],
    ['a recovery task without rollback', 'checkpoint', task => { delete task.rollback; }, /Expected fields/],
    ['a recovery task with rollback false', 'checkpoint', task => { task.rollback = false; }, /rollback: true/],
    ['a recovery task with a rollback file', 'checkpoint', task => { task.rollback = 'index.cjs'; }, /rollback: true/],
    ['the old rollback file field', 'checkpoint', task => { task.rollbackFile = 'index.cjs'; }, /Expected fields/],
    ['rollback on another track', 'shipping', task => { task.rollback = true; }, /Expected fields/],
    ['an empty stage', 'ledger', task => { task.stages[1] = ' '; }, /stage of ledger/],
    ['a stage with a control character', 'ledger', task => { task.stages[1] = 'go\u001b[2J'; }, /stage of ledger/],
    ['a stage over 16 KiB', 'ledger', task => { task.stages[1] = 'x'.repeat(16_385); }, /stage of ledger/],
    ['a non-text stage', 'ledger', task => { task.stages[1] = 3; }, /stage of ledger/],
  ])('refuses %s', async (_, id, change, error) => {
    expect(() => parseSuite(withTaskSync(id, change))).toThrow(error);
  });

  it('accepts nested injection paths, later stages and multi-line text', async () => {
    const doc = withTaskSync('ledger', task => {
      task.injections = [
        { stage: 2, file: 'data/2026/events.json', content: '[]\n' },
        { stage: 2, file: 'data/notes.md', content: '' },
        { stage: 4, file: 'data/2026/events.json', content: '[1]\n' },
        { stage: 3, file: 'git', content: 'not repository data\ttab\n' },
      ];
    });
    expect(parseSuite(doc).tasks.find(task => task.id === 'ledger')!.injections).toHaveLength(4);
  });
});

describe('loadSuite', () => {
  let tmp: Awaited<ReturnType<typeof tempDir>>;
  let dir: string;
  beforeEach(async () => {
    tmp = await tempDir('suite');
    dir = path.join(tmp.dir, 'copy');
    await cp(scenarios, dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());
  const hash = async () => (await loadSuite(dir)).suiteHash;
  const save = async (doc: unknown) => writeFile(path.join(dir, 'suite.json'), JSON.stringify(doc));

  it('fingerprints every question, answer, injection, family, stage, base file and grade', async () => {
    const original = await hash();
    expect(await loadSuite(scenarios)).toMatchObject({ suiteHash: original });
    const hashes = new Set([original]);
    const changes: ((doc: any) => void)[] = [
      doc => { doc.tasks[0].interaction.required['handling-charge'] = doc.tasks[0].interaction.required['handling-charge'].replace('263', '264'); },
      doc => { doc.tasks[0].interaction.optional.rounding += ' Always.'; },
      doc => { delete doc.tasks[0].interaction.optional.rounding; },
      doc => { doc.tasks[0].interaction.optional['handling-charge'] = doc.tasks[0].interaction.required['handling-charge']; doc.tasks[0].interaction.required = {}; },
      doc => { doc.tasks[0].topics.rounding += '.'; },
      doc => { doc.tasks[0].topics.zone = 'Zones'; },
      doc => { doc.tasks[0].interaction.stage = 1; doc.tasks[0].stages.push('more'); },
      doc => { doc.tasks[5].topics = { size: 'Size' }; },
      doc => { doc.tasks[1].injections[0].content += ' '; },
      doc => { doc.tasks[1].injections[0].file = 'rules2.json'; },
      doc => { doc.tasks[5].injections = [{ stage: 3, file: 'note.md', content: 'x' }]; },
      doc => { doc.tasks[5].injections = [{ stage: 4, file: 'note.md', content: 'x' }]; },
      doc => { doc.tasks[0].family = 'other-family'; },
      doc => { delete doc.tasks[0].family; },
      doc => { doc.tasks[2].stages[0] += ' '; },
      doc => { doc.tasks[2].timeoutSeconds += 1; },
    ];
    for (const change of changes) {
      const doc = structuredClone(cached);
      change(doc);
      await save(doc);
      hashes.add(await hash());
    }
    await save(cached);
    expect(await hash()).toBe(original);
    for (const file of ['shipping/grade.cjs', 'dispatch/base/rules.json', 'codec/base/codec.cjs']) {
      const before = await readFile(path.join(dir, file));
      await writeFile(path.join(dir, file), Buffer.concat([before, Buffer.from('\n')]));
      hashes.add(await hash());
      await writeFile(path.join(dir, file), before);
    }
    await writeFile(path.join(dir, 'ledger/base/extra.cjs'), '');
    hashes.add(await hash());
    expect(hashes.size).toBe(1 + changes.length + 3 + 1);
  });

  it('leaves out files that decide no trial', async () => {
    const original = await hash();
    await writeFile(path.join(dir, 'reference.cjs'), '// another control');
    await writeFile(path.join(dir, 'NOTES.md'), 'x');
    expect(await hash()).toBe(original);
  });

  it('refuses an injection the base tree could never receive', async () => {
    await save(withTaskSync('dispatch', task => { task.injections[0].file = 'index.cjs/rules.json'; }));
    await expect(loadSuite(dir)).rejects.toThrow(/does not fit/);
    await mkdir(path.join(dir, 'dispatch/base/rules'));
    await writeFile(path.join(dir, 'dispatch/base/rules/x'), '');
    await save(withTaskSync('dispatch', task => { task.injections[0].file = 'rules'; }));
    await expect(loadSuite(dir)).rejects.toThrow(/does not fit/);
    await save(withTaskSync('dispatch', task => { task.injections[0].file = 'rules/new/file.json'; }));
    expect((await loadSuite(dir)).suite.tasks[1]!.injections![0]!.file).toBe('rules/new/file.json');
  });

  it('refuses links, hidden repository data and extra task entries', async () => {
    await symlink('index.cjs', path.join(dir, 'ledger/base/link.cjs'));
    await expect(loadSuite(dir)).rejects.toThrow(/Unsupported/);
    const fresh = path.join(tmp.dir, 'fresh');
    await cp(scenarios, fresh, { recursive: true });
    await mkdir(path.join(fresh, 'codec/base/.git'));
    await expect(loadSuite(fresh)).rejects.toThrow(/\.git/);
    const other = path.join(tmp.dir, 'other');
    await cp(scenarios, other, { recursive: true });
    await writeFile(path.join(other, 'codec/answers.json'), '{}');
    await expect(loadSuite(other)).rejects.toThrow(/Expected base/);
  });
});
