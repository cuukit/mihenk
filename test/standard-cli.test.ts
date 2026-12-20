import { cp, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { loadSuite, parseSuite } from '../src/standard/suite.js';
import { order } from '../src/standard/cli.js';
import { tempDir } from './helpers/env.js';

const example = path.resolve('standard/example');
const reference = [process.execPath, path.join(example, 'reference.cjs')];
const noop = [process.execPath, '-e', 'process.stdin.resume();console.log(JSON.stringify({help:0}))'];
async function cli(...args: string[]) {
  let out = '';
  await main(['standard', ...args], s => out += s);
  return JSON.parse(out);
}

it('checks the calibration bases and references, balances the order and recomputes scores from raw records', async () => {
  const t = await tempDir('standard-cli');
  try {
    const file = path.join(t.dir, 'pair.json');
    const config = ['--participant', 'other', '--model', 'model-independent', '--environment', 'fixture', '--out', file];
    const checked = await cli('check', example, '--', ...reference);
    expect(checked.checked).toBe(6);
    expect([order(0, 1), order(1, 1), order(0, 2)]).toEqual([[0,1],[1,0],[1,0]]);
    const result = await cli('pair', example, ...config, '--baseline', 'noop', '--', ...noop, ':::', ...reference);
    expect(result).toMatchObject({ publishable: false, suiteHash: checked.suiteHash, harnessLift: { difference: 100, wins: 6, losses: 0 } });
    expect(result.results.map((r: any) => r.mihenkScore.value)).toEqual([0, 100]);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    saved.report = { publishable: true, score: -1000 };
    await writeFile(file, JSON.stringify(saved));
    expect(await cli('score', example, file)).toEqual(result);
    const single = path.join(t.dir, 'one.json');
    await writeFile(single, JSON.stringify({ ...saved, runs: saved.runs.slice(0, 1) }));
    const solo = await cli('score', example, single);
    expect(solo.harnessLift).toBeUndefined();
    expect(solo.results[0].mihenkScore.value).toBe(0);
    await writeFile(file, JSON.stringify({ ...saved, runs: saved.runs.slice(1) }));
    expect((await cli('lift', example, file, single)).harnessLift.difference).toBe(-100);
    await writeFile(file, JSON.stringify({ ...saved, runtime: { ...saved.runtime, arch: 'different' }, runs: saved.runs.slice(1) }));
    await expect(cli('lift', example, file, single)).rejects.toThrow(/Runtime mismatch/);
    saved.runs[0].suiteHash = '0'.repeat(64);
    await writeFile(file, JSON.stringify(saved));
    await expect(cli('score', example, file)).rejects.toThrow(/fingerprint/);
  } finally {
    await t.cleanup();
  }
});

it('fingerprints tests, fixtures and stages and rejects traversal, duplicate tasks, hidden links and optional tracks', async () => {
  const t = await tempDir('suite');
  try {
    const dir = path.join(t.dir, 'copy');
    await cp(example, dir, { recursive: true });
    const { suite, suiteHash } = await loadSuite(dir);
    expect((await loadSuite(example)).suiteHash).toBe(suiteHash);
    const hashes = new Set([suiteHash]);
    for (const name of ['autonomy/grade.cjs', 'verification/base/index.cjs']) {
      await writeFile(path.join(dir, name), 'changed');
      hashes.add((await loadSuite(dir)).suiteHash);
    }
    suite.tasks[0]!.stages[0] += ' revised';
    await writeFile(path.join(dir, 'suite.json'), JSON.stringify(suite));
    hashes.add((await loadSuite(dir)).suiteHash);
    expect(hashes.size).toBe(4);
    await symlink('index.cjs', path.join(dir, 'verification/base/link'));
    await expect(loadSuite(dir)).rejects.toThrow(/Unsupported/);
    expect(() => parseSuite({ ...suite, tasks: suite.tasks.slice(1) })).toThrow(/Missing/);
    expect(() => parseSuite({ ...suite, tasks: [...suite.tasks, suite.tasks[0]] })).toThrow(/duplicate/);
    suite.tasks[0]!.id = '../task';
    expect(() => parseSuite(suite)).toThrow(/task ID/);
  } finally {
    await t.cleanup();
  }
});
