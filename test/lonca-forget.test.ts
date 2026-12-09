import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetHistory, forgetProjectDirs, forgetSessions, forgetTrust } from '../src/adapters/lonca/forget.js';
import { claudeProfile, isUnder, projectDirName } from '../src/adapters/lonca/paths.js';
import { attemptProjectDirs } from '../src/adapters/lonca/transcripts.js';
import { tempDir } from './helpers/env.js';

let t: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  t = await tempDir('lonca-forget');
});
afterEach(async () => t.cleanup());

describe('paths under a root', () => {
  it('compares by path, never by string prefix', () => {
    expect(isUnder('/a/run1', '/a/run1')).toBe(true);
    expect(isUnder('/a/run1/x/y', '/a/run1')).toBe(true);
    expect(isUnder('/a/run1x', '/a/run1')).toBe(false);
    expect(isUnder('/a/run1-x', '/a/run1')).toBe(false);
    expect(isUnder('/a/run1/../run2', '/a/run1')).toBe(false);
    expect(isUnder('relative/run1', '/a/run1')).toBe(false);
  });
});

describe('trust entries', () => {
  it("removes only the attempt's entries and keeps everything else of the file", async () => {
    // Arrange
    const file = path.join(t.dir, '.claude.json');
    const doc = {
      numStartups: 7,
      projects: {
        '/a/run1': { hasTrustDialogAccepted: true },
        '/a/run1/worktrees/repo/feature-mh-1': { hasTrustDialogAccepted: true },
        '/a/run1x': { hasTrustDialogAccepted: true },
        '/a/run1-x/repo': { hasTrustDialogAccepted: true },
        '/Users/person/project': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] },
      },
    };
    await writeFile(file, JSON.stringify(doc), { mode: 0o600 });

    // Act
    const gone = await forgetTrust(file, ['/a/run1']);
    const after = JSON.parse(await readFile(file, 'utf8')) as typeof doc;

    // Assert
    expect(gone.sort()).toEqual(['/a/run1', '/a/run1/worktrees/repo/feature-mh-1']);
    expect(Object.keys(after.projects).sort()).toEqual(['/Users/person/project', '/a/run1-x/repo', '/a/run1x']);
    expect(after.projects['/Users/person/project']).toEqual(doc.projects['/Users/person/project']);
    expect(after.numStartups).toBe(7);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('leaves the file untouched when nothing is the attempt’s', async () => {
    // Arrange
    const file = path.join(t.dir, '.claude.json');
    const text = '{"projects":{"/b":{}}}';
    await writeFile(file, text);

    // Act
    const gone = await forgetTrust(file, ['/a/run1']);

    // Assert
    expect(gone).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});

describe('transcript folders, history and sessions', () => {
  it('removes the matched folders and nothing beside them', async () => {
    // Arrange
    const projects = path.join(t.dir, 'projects');
    for (const cwd of ['/a/run1/repo', '/a/run1-x', '/Users/person/project']) {
      const dir = path.join(projects, projectDirName(cwd));
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 's.jsonl'), JSON.stringify({ cwd }));
    }
    const { matched } = await attemptProjectDirs(projects, ['/a/run1']);

    // Act
    const removed = await forgetProjectDirs(projects, matched);

    // Assert
    expect(removed).toEqual(['-a-run1-repo']);
    expect((await readdir(projects)).sort()).toEqual(['-Users-person-project', '-a-run1-x']);
  });

  it('refuses a folder that is not directly under projects/', async () => {
    // Arrange
    const projects = path.join(t.dir, 'projects');
    await mkdir(path.join(t.dir, 'other', 'x'), { recursive: true });

    // Act
    const removed = await forgetProjectDirs(projects, [{ name: 'x', dir: path.join(t.dir, 'other', 'x'), cwds: ['/a/run1'] }]);

    // Assert
    expect(removed).toEqual([]);
    expect(await readdir(path.join(t.dir, 'other'))).toEqual(['x']);
  });

  it('drops the history lines typed in the attempt’s folders only', async () => {
    // Arrange
    const file = path.join(t.dir, 'history.jsonl');
    const lines = [
      { display: 'mine', project: '/Users/person/project' },
      { display: 'attempt', project: '/a/run1/worktrees/repo/x' },
      { display: 'lookalike', project: '/a/run1x' },
    ].map((l) => JSON.stringify(l));
    await writeFile(file, `${lines.join('\n')}\n`);

    // Act
    const removed = await forgetHistory(file, ['/a/run1']);

    // Assert
    expect(removed).toBe(1);
    expect(await readFile(file, 'utf8')).toBe(`${lines[0]}\n${lines[2]}\n`);
  });

  it("removes the per-session files of the attempt's sessions only", async () => {
    // Arrange
    const mine = '11111111-2222-3333-4444-555555555555';
    const theirs = '99999999-2222-3333-4444-555555555555';
    for (const name of [mine, theirs]) await mkdir(path.join(t.dir, 'file-history', name), { recursive: true });
    await mkdir(path.join(t.dir, 'todos'));
    await writeFile(path.join(t.dir, 'todos', `${mine}-agent-${mine}.json`), '[]');
    await writeFile(path.join(t.dir, 'todos', `${theirs}-agent-${theirs}.json`), '[]');

    // Act
    const removed = await forgetSessions(t.dir, [mine, '../etc', 'not-a-uuid']);

    // Assert
    expect(removed.sort()).toEqual([path.join('file-history', mine), path.join('todos', `${mine}-agent-${mine}.json`)]);
    expect(await readdir(path.join(t.dir, 'file-history'))).toEqual([theirs]);
    expect(await readdir(path.join(t.dir, 'todos'))).toEqual([`${theirs}-agent-${theirs}.json`]);
  });
});

describe('the Claude profile', () => {
  it('takes a dedicated profile first, then the person’s own', () => {
    expect(claudeProfile({ MIHENK_CLAUDE_CONFIG_DIR: '/p/claude', CLAUDE_CONFIG_DIR: '/q' }, '/home/me')).toMatchObject({ dir: '/p/claude', claudeJson: '/p/claude/.claude.json', dedicated: true });
    expect(claudeProfile({}, '/home/me')).toEqual({ configDir: null, dir: '/home/me/.claude', claudeJson: '/home/me/.claude.json', dedicated: false });
  });
});
