import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exec } from '../src/util/exec.js';
import { git } from '../src/util/git.js';
import { ROOT, tempDir } from './helpers/env.js';

const SCRIPT = path.join(ROOT, 'src', 'adapters', 'lonca', 'fake-gh.ts');

let t: Awaited<ReturnType<typeof tempDir>>;
let state: string;
let repo: string;
const gh = (args: string[], dir = state) =>
  exec([process.execPath, '--experimental-strip-types', '--no-warnings', SCRIPT, ...args], { cwd: repo, env: { ...process.env, MIHENK_GH_STATE: dir }, timeoutMs: 30_000 });

beforeEach(async () => {
  t = await tempDir('lonca-gh');
  state = path.join(t.dir, 'gh-state');
  repo = path.join(t.dir, 'repo');
  await mkdir(state);
  await mkdir(repo);
  await git(repo, ['init', '-q', '-b', 'feature/MH-1-x']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'x']);
  await writeFile(path.join(state, 'gh.json'), JSON.stringify({ remote: null, repo: 'mihenk/tiny-shop', nextNumber: 1, prs: [], runs: {}, faults: [] }));
});
afterEach(async () => t.cleanup());

describe('the stand-in gh', () => {
  it('opens a PR and finds it for the branch', async () => {
    // Arrange
    await writeFile(path.join(t.dir, 'body.md'), 'Implements MH-1.');

    // Act
    const created = await gh(['pr', 'create', '--base', 'main', '--head', 'feature/MH-1-x', '--title', 'MH-1: X', '--body-file', path.join(t.dir, 'body.md')]);
    const viewed = await gh(['pr', 'view', '--json', 'number,url,state']);

    // Assert
    expect(created.code).toBe(0);
    expect(created.stdout).toContain('https://github.com/mihenk/tiny-shop/pull/1');
    expect(JSON.parse(viewed.stdout)).toEqual({ number: 1, url: 'https://github.com/mihenk/tiny-shop/pull/1', state: 'OPEN' });
    const saved = JSON.parse(await readFile(path.join(state, 'gh.json'), 'utf8')) as { prs: { body: string }[] };
    expect(saved.prs[0]!.body).toBe('Implements MH-1.');
  });

  it('refuses to run on a folder that is not an attempt state folder', async () => {
    // Arrange: a gh.json elsewhere must never be written by a stray PATH.
    const other = path.join(t.dir, 'elsewhere');
    await mkdir(other);
    await writeFile(path.join(other, 'gh.json'), '{}');

    // Act
    const r = await gh(['pr', 'view'], other);

    // Assert
    expect(r.code).toBe(97);
    expect(await readFile(path.join(other, 'gh.json'), 'utf8')).toBe('{}');
  });

  it('answers an unknown call with an error, not a guess', async () => {
    const r = await gh(['issue', 'list']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('no fake');
  });

  it("refuses a command gh does not have in gh's words, and it is no gap; a real one it cannot answer is (abuse case)", async () => {
    // Arrange
    const log = path.join(t.dir, 'gh-state', 'gh-calls.jsonl');
    const last = async () => JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1)!) as { unknown?: boolean; failed?: boolean };
    for (const [argv, words] of [
      [['pr', 'mrege'], 'unknown command "mrege" for "gh pr"'],
      [['prr', 'list'], 'unknown command "prr" for "gh"'],
      [['run', 'lst', '--json', 'x'], 'unknown command "lst" for "gh run"'],
      [['constructor', 'x'], 'unknown command "constructor" for "gh"'],
    ] as const) {
      // Act
      const r = await gh([...argv]);
      // Assert
      expect(r, argv.join(' ')).toMatchObject({ code: 1 });
      expect(r.stderr).toContain(words);
      expect(await last()).not.toHaveProperty('unknown');
    }
    for (const argv of [['pr', 'merge', '1'], ['issue', 'list'], ['workflow', 'whatever'], ['release', 'list'], ['pr', '--nonsense']]) {
      await gh(argv);
      expect(await last(), argv.join(' ')).toMatchObject({ unknown: true });
    }
  });
});
