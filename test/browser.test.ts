import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Fixture } from '../src/tasks/types.js';
import { browserProblem } from '../src/workspace/browser.js';
import { tempDir } from './helpers/env.js';

describe('whether the repository\'s browser starts on this machine', () => {
  const fixture: Fixture = { id: 'a-shop', install: [], test: ['true'], gate: [], run: { command: ['npm', 'run', 'dev'], port: 3000 }, browser: 'playwright', protected: [] };
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeEach(async () => {
    t = await tempDir('browser');
  });
  afterEach(() => t.cleanup());
  /** The repository with a stand-in for Playwright whose `launch` runs `body`. */
  const withPlaywright = async (body: string) => {
    const dir = path.join(t.dir, 'node_modules', 'playwright');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'playwright', type: 'module', main: 'index.js' }));
    await writeFile(path.join(dir, 'index.js'), `export const chromium = { async launch() { ${body} } };\n`);
  };

  it('says nothing when it does, and asks nothing of a fixture without a browser', async () => {
    await withPlaywright('return { close: async () => {} };');
    expect(await browserProblem(fixture, t.dir)).toBeNull();
    expect(await browserProblem({ ...fixture, browser: undefined }, path.join(t.dir, 'nowhere'))).toBeNull();
  });

  it('names the reason and the fix when it does not, so a missing browser is the machine\'s failure and no tool\'s (abuse case)', async () => {
    await withPlaywright("throw new Error(\"Executable doesn't exist at /cache/chromium-1/chrome\");");
    const problem = await browserProblem(fixture, t.dir);
    expect(problem).toContain("Executable doesn't exist at /cache/chromium-1/chrome");
    expect(problem).toContain('npx playwright install chromium');
  });

  it('reports a repository whose Playwright is not installed at all', async () => {
    expect(await browserProblem(fixture, t.dir)).toMatch(/does not start on this machine.*Cannot find package 'playwright'/s);
  });
});
