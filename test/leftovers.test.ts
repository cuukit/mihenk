import { execFileSync } from 'node:child_process';
import { appendFile, chmod, lstat, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { gradeBranch } from '../src/grader/grade.js';
import { loadModelSetting } from '../src/models/settings.js';
import { loadPrices } from '../src/models/prices.js';
import { runBenchmark } from '../src/runner/run.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { PlainView } from '../src/ui/live.js';
import { painter } from '../src/ui/ansi.js';
import { diskFull } from '../src/util/disk.js';
import { copyReadable, removeTree } from '../src/util/fs.js';
import { git } from '../src/util/git.js';
import { prepareWorkspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';

/*
 * What a tool leaves in its clone, and what the machine does under a grading:
 * neither may be read as the other's (docs/infra-rule.md).
 */

vi.mock('../src/util/disk.js', async (actual) => {
  const real = await actual<typeof import('../src/util/disk.js')>();
  return { ...real, diskFull: vi.fn(real.diskFull) };
});

let repo: TaskRepo;
let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  repo = await loadTaskRepo(EXAMPLES);
  t = await tempDir('leftovers');
});
afterAll(() => t.cleanup());

describe('a folder a tool worked in', () => {
  it('is copied without what cannot be read there, and all the rest is', async () => {
    // Arrange
    const src = path.join(t.dir, 'src');
    await mkdir(path.join(src, 'app'), { recursive: true });
    await mkdir(path.join(src, 'shut'));
    await writeFile(path.join(src, 'app', 'a.js'), 'a\n');
    await writeFile(path.join(src, 'app', 'secret'), 's\n');
    await symlink('a.js', path.join(src, 'app', 'link.js'));
    execFileSync('mkfifo', [path.join(src, 'pipe')]);
    await chmod(path.join(src, 'app', 'secret'), 0o000);
    await chmod(path.join(src, 'shut'), 0o000);
    const dest = path.join(t.dir, 'dest');
    // Act
    const skipped = await copyReadable(src, dest);
    // Assert
    expect(skipped.sort()).toEqual(['app/secret', 'pipe', 'shut']);
    expect(await readFile(path.join(dest, 'app', 'a.js'), 'utf8')).toBe('a\n');
    expect(await readlink(path.join(dest, 'app', 'link.js'))).toBe('a.js');
    expect(await readdir(path.join(dest, 'shut'))).toEqual([]);
    // the tool's own folder keeps the modes it left
    expect((await stat(path.join(src, 'shut'))).mode & 0o777).toBe(0);
    expect(await removeTree(src)).toBe(true);
  });

  it('is removed whatever its modes, and nothing a link in it names is touched (abuse case)', async () => {
    // Arrange: a closed folder holding a link to another one
    const outside = path.join(t.dir, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'keep.txt'), 'mine\n');
    await chmod(outside, 0o555);
    const dir = path.join(t.dir, 'work');
    await mkdir(path.join(dir, 'a', 'b'), { recursive: true });
    await writeFile(path.join(dir, 'a', 'b', 'x'), 'x');
    await symlink(outside, path.join(dir, 'a', 'out'));
    for (const [d, mode] of [['a/b', 0o000], ['a', 0o555]] as const) await chmod(path.join(dir, d), mode);
    // Act and assert
    expect(await removeTree(dir)).toBe(true);
    expect(await lstat(dir).catch(() => null)).toBeNull();
    expect((await stat(outside)).mode & 0o777).toBe(0o555);
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('mine\n');
    await chmod(outside, 0o755);
    // nothing there is nothing to do, and a link is removed as one
    expect(await removeTree(dir)).toBe(true);
    await symlink(outside, dir);
    expect(await removeTree(dir)).toBe(true);
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('mine\n');
  });
});

describe('a full disk', () => {
  it('is measured, never read from what the branch printed (abuse case)', async () => {
    // Arrange: a test of the branch says the disk is full, and fails
    const task = repo.tasks.get('ex-bulk-discount')!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await appendFile(path.join(ws.repoDir, 'src', 'cart.js'), "\nconsole.log('ENOSPC: No space left on device');\nprocess.exit(1);\n");
      await git(ws.repoDir, ['add', '-A']);
      await git(ws.repoDir, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'x']);
      const grade = () => gradeBranch({ task, sourceDir: ws.repoDir, branch: 'main', baseSha: ws.baseSha, whileToolsRun: true });
      // Act and assert: the words alone
      const lies = await grade();
      expect(lies.log).toContain('No space left on device');
      expect(lies).toMatchObject({ existingPassed: false });
      expect(lies.setupError).toBeUndefined();
      // the disk itself, measured where the step failed
      vi.mocked(diskFull).mockResolvedValueOnce('the disk is full: 3 MB free where Mihenk grades');
      expect((await grade()).setupError).toBe('the disk is full: 3 MB free where Mihenk grades');
    } finally {
      await ws.cleanup();
    }
  });

  it('is infra for a single attempt as for a merge batch, and is not asked about where every step passed', async () => {
    const run = async (n: number) => {
      const adapter = new FakeAdapter('claude-code', () => ({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', n ? 'reference.patch' : 'wrong-more-than-ten.patch') }));
      const r = await runBenchmark({
        repo, tier: 'pilot', arms: [adapter.arm], adapters: new Map([[adapter.arm, adapter]]), setting: await loadModelSetting('low'), settingName: 'low', prices: await loadPrices(),
        runsDir: path.join(t.dir, `runs-${n}`), view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal, repeats: 1, taskIds: ['ex-bulk-discount'],
      });
      return r.records[0]!;
    };
    vi.mocked(diskFull).mockClear();
    vi.mocked(diskFull).mockResolvedValue('the disk is full: 3 MB free where Mihenk grades');
    try {
      expect((await run(1)).outcome).toBe('solved');
      expect(diskFull).not.toHaveBeenCalled();
      expect(await run(0)).toMatchObject({ outcome: 'infra', reason: expect.stringMatching(/the disk is full: 3 MB free/) });
    } finally {
      vi.mocked(diskFull).mockReset();
    }
  });

  it('knows a disk with room from one without', async () => {
    const { diskFull: real } = await vi.importActual<typeof import('../src/util/disk.js')>('../src/util/disk.js');
    expect(await real([t.dir])).toBeNull();
    // the probe it writes is gone again
    expect((await readdir(t.dir)).filter((f) => f.startsWith('.mihenk-room'))).toEqual([]);
    // a folder that is not there says nothing of the disk
    expect(await real([path.join(t.dir, 'nowhere')])).toBeNull();
  });
});
