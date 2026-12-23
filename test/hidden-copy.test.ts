import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { gradeBranch } from '../src/grader/grade.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { gitTry } from '../src/util/git.js';
import { prepareWorkspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';

/*
 * The decrypted hidden copy's life, watched from outside: materializeHidden
 * is wrapped to record where the copy is and when it goes.
 */

const hook = vi.hoisted(() => ({
  /** Where the copy's folder is written, for a hidden command to read. */
  atFile: '',
  dirs: [] as string[],
  cleaned: [] as string[],
}));

vi.mock('../src/tasks/seal.js', async (orig) => {
  const m = await orig<typeof import('../src/tasks/seal.js')>();
  const { writeFile: write } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...m,
    materializeHidden: async (src: Parameters<typeof m.materializeHidden>[0]) => {
      const h = await m.materializeHidden(src);
      hook.dirs.push(h.dir);
      if (hook.atFile) await write(hook.atFile, h.dir);
      return {
        dir: h.dir,
        cleanup: async () => {
          hook.cleaned.push(h.dir);
          await h.cleanup();
        },
      };
    },
  };
});

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('hidden-copy');
  hook.atFile = path.join(t.dir, 'hidden-at');
});
afterAll(() => t.cleanup());

it('the decrypted hidden copy goes before the hidden suite runs', async () => {
  // Arrange: a hidden command that exits 0 only when the copy is gone
  const repo = await loadTaskRepo(EXAMPLES);
  const task = repo.tasks.get('ex-bulk-discount')!;
  const gone = ['node', '-e', `process.exit(require('fs').existsSync(require('fs').readFileSync(${JSON.stringify(hook.atFile)}, 'utf8')) ? 1 : 0)`];
  const watched = { ...task, spec: { ...task.spec, grade: { ...task.spec.grade, hidden: gone } } };
  const ws = await prepareWorkspace(task.fixture);
  try {
    for (const args of [['switch', '-q', '-c', 'mihenk/try'], ['apply', SOLUTIONS('ex-bulk-discount', 'reference.patch')], ['add', '-A'], ['commit', '-q', '--no-verify', '-m', 'try']]) {
      expect((await gitTry(ws.repoDir, args)).code).toBe(0);
    }
    // Act
    const g = await gradeBranch({ task: watched, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
    // Assert: the suite saw no copy, and the copy went exactly once
    expect(g.hiddenPassed).toBe(true);
    expect(hook.dirs).toHaveLength(1);
    expect(hook.cleaned).toEqual(hook.dirs);
    expect(existsSync(hook.dirs[0]!)).toBe(false);
  } finally {
    await ws.cleanup();
  }
});
