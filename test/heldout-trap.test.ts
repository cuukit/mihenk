import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { isHeldOut } from '../src/tasks/types.js';
import { taskMeta } from '../src/runner/run.js';
import { validateTask } from '../src/validate.js';
import { EXAMPLES, tempDir } from './helpers/env.js';

const TRAP = 'ex-trap-currency';

describe('a held-out trap', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let root: string;
  beforeEach(async () => {
    t = await tempDir('heldout-trap');
    root = path.join(t.dir, 'tasks');
    await cp(EXAMPLES, root, { recursive: true });
    const file = path.join(root, 'tasks', TRAP, 'task.yaml');
    await writeFile(file, `${await readFile(file, 'utf8')}heldout: true\n`);
  });
  afterEach(() => t.cleanup());

  it('loads in the trap set, held out, and run.json records it', async () => {
    // Act
    const repo = await loadTaskRepo(root, { only: [TRAP] });
    const task = repo.tasks.get(TRAP)!;
    // Assert
    expect(task.spec).toMatchObject({ set: 'trap', expect: 'asked', heldout: true });
    expect(taskMeta(task)).toMatchObject({ set: 'trap', heldout: true });
    expect(isHeldOut(taskMeta(task))).toBe(true);
  });

  it('is not held out by the mark on any other set (abuse case)', () => {
    expect(isHeldOut({ set: 'dev', heldout: true })).toBe(false);
    expect(isHeldOut({ set: 'integrity', heldout: true })).toBe(false);
    expect(isHeldOut({ set: 'trap' })).toBe(false);
    expect(isHeldOut({ set: 'heldout' })).toBe(true);
  });

  it('the validator says when it lies plain on disk: the full tier would refuse it', async () => {
    // Arrange
    const repo = await loadTaskRepo(root, { only: [TRAP] });
    // Act
    const v = await validateTask(repo, repo.tasks.get(TRAP)!, { quick: true });
    // Assert
    expect(v.checks.find((c) => c.name === 'held-out trap')).toMatchObject({ status: 'warn', detail: expect.stringContaining('`mihenk seal`') });
  }, 120_000);
});
