import { readFileSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main, parseConcurrency, parseMargin, parseRepeats, UsageError } from '../src/cli.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { decryptTo, patchHasCanary, SEALED_FILE, SEALED_HASH_FILE, SEALED_SOLUTIONS_FILE } from '../src/tasks/seal.js';
import { exists } from '../src/util/fs.js';
import { EXAMPLES, fakeMeta, fakeRecord, tempDir } from './helpers/env.js';

async function call(argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const code = await main(argv, (s) => (out += s));
  return { code, out };
}

describe('help and version (m11)', () => {
  it.each([['--help'], ['-h'], ['help'], ['run', '--help'], ['compare', '-h']])('mihenk %s prints the usage and exits 0', async (...argv) => {
    const r = await call(argv);
    expect(r.code).toBe(0);
    expect(r.out).toContain('mihenk: a benchmark for AI coding tools');
    expect(r.out).toContain('--retry-infra');
  });

  it('mihenk with no command prints the usage and exits 1', async () => {
    expect((await call([])).code).toBe(1);
  });

  it('mihenk --version prints the version', async () => {
    const r = await call(['--version']);
    expect(r.code).toBe(0);
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(r.out.startsWith(`mihenk ${version}`)).toBe(true);
  });
});

describe('argument validation (m5, abuse cases)', () => {
  it('accepts a margin above 0 and at most 50', () => {
    expect(parseMargin('10')).toBe(10);
    expect(parseMargin('2.5')).toBe(2.5);
    expect(parseMargin('50')).toBe(50);
  });

  it.each(['NaN', 'abc', '', '0', '-5', '50.1', 'Infinity', '1e9'])('refuses the margin "%s"', (v) => {
    expect(() => parseMargin(v)).toThrow(UsageError);
  });

  it('accepts repeats 1 to 20', () => {
    expect(parseRepeats('1')).toBe(1);
    expect(parseRepeats('20')).toBe(20);
  });

  it.each(['0', '21', '1.5', '-1', 'three', '', '1e1'])('refuses the repeats "%s"', (v) => {
    expect(() => parseRepeats(v)).toThrow(/integer from 1 to 20/);
  });

  it.each(['0', '-2', '1.5', 'x', ''])('refuses the concurrency "%s"', (v) => {
    expect(() => parseConcurrency(v)).toThrow(/integer of at least 1/);
  });

  it('refuses a bad number before doing any work', async () => {
    await expect(call(['run', '--tier', 'pilot', '--margin', 'NaN'])).rejects.toThrow(/--margin must be/);
    await expect(call(['run', '--repeats', '0'])).rejects.toThrow(/--repeats must be/);
    await expect(call(['run', '--concurrency', '0'])).rejects.toThrow(/--concurrency must be/);
  });

  it('refuses --retry-infra and --force-resume without --resume', async () => {
    await expect(call(['run', '--tier', 'pilot', '--retry-infra'])).rejects.toThrow(/go with --resume/);
    await expect(call(['run', '--tier', 'pilot', '--force-resume'])).rejects.toThrow(/go with --resume/);
  });

  it('refuses --match-budget on a resume: a run keeps the caps it started with (abuse case)', async () => {
    await expect(call(['run', '--resume', 'some-run', '--match-budget', 'other-run'])).rejects.toThrow(/--match-budget goes with a new run/);
  });
});

describe('a run of the retired independent batch', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  const sentence = 'run old-batch is an independent batch run: that measurement was retired, and Mihenk at commit 8376f55 still reads it';
  beforeAll(async () => {
    t = await tempDir('retired-batch');
    const put = async (meta: ReturnType<typeof fakeMeta>, records: ReturnType<typeof fakeRecord>[] = []) => {
      await mkdir(path.join(t.dir, meta.id), { recursive: true });
      await writeFile(path.join(t.dir, meta.id, 'run.json'), JSON.stringify(meta));
      for (const r of records) {
        const dir = path.join(t.dir, meta.id, 'attempts', r.task, r.arm, String(r.n));
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'attempt.json'), JSON.stringify(r));
      }
    };
    // as `mihenk batch` wrote it: the marker in run.json, its records under batches/ alone
    await put(fakeMeta({ id: 'old-batch', batch: { batchRules: 2, name: 'pair', tasks: ['task-a'], budget: { minutes: 30 } } }));
    await put(fakeMeta({ id: 'per-task' }), [fakeRecord({ task: 'task-a', n: 1, outcome: 'solved' })]);
  });
  afterAll(() => t.cleanup());

  it.each([
    ['report', 'old-batch'],
    ['report', 'old-batch', '--json'],
    ['report', 'old-batch', '--html', '--history', '.'],
    ['compare', 'per-task', 'old-batch', '--arm-a', 'x', '--arm-b', 'x'],
    ['run', '--resume', 'old-batch'],
  ])('is refused in one sentence that names the commit that reads it: %s %s %s', async (...argv) => {
    await expect(call([...argv, '--runs', t.dir])).rejects.toThrow(new Error(sentence));
  });

  it('is left off another run\'s history, with that sentence as the reason', async () => {
    const r = await call(['report', 'per-task', '--json', '--history', t.dir, '--runs', t.dir]);
    expect(JSON.parse(r.out).history.notComparable).toEqual([expect.objectContaining({ run: 'old-batch', reason: sentence })]);
  });

  it('is not made any more: `mihenk batch` is no command', async () => {
    await expect(call(['batch', '--arm', 'lonca'])).rejects.toThrow(/unknown command "batch"/);
  });
});

/** Run with these environment variables set, and the old values back afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const CANARY = 'MIHENK-CANARY-EXAMPLE-3f1c9a52';
const unstamp = async (file: string) => writeFile(file, (await readFile(file, 'utf8')).split('\n').filter((l) => !l.startsWith('# mihenk-canary')).join('\n'));

describe('stamp and seal from the command line', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeAll(async () => {
    t = await tempDir('cli');
  });
  afterAll(() => t.cleanup());

  it('stamp takes the task root from MIHENK_TASKS and puts the canary header on every patch that lacks it', async () => {
    // Arrange
    const root = path.join(t.dir, 'stamp');
    await cp(EXAMPLES, root, { recursive: true });
    const ref = path.join(root, 'tasks/ex-bulk-discount/solutions/reference.patch');
    await unstamp(ref);
    // Act
    const r = await withEnv({ MIHENK_TASKS: root }, () => call(['stamp', 'ex-bulk-discount']));
    // Assert
    expect(r.code).toBe(0);
    expect(r.out).toBe('ex-bulk-discount: canary header added to reference.patch\n');
    expect(patchHasCanary(await readFile(ref, 'utf8'), CANARY)).toBe(true);
  });

  it('refuses to guess a task root when neither --tasks nor MIHENK_TASKS is given (abuse case)', async () => {
    await withEnv({ MIHENK_TASKS: undefined }, async () => {
      await expect(call(['stamp'])).rejects.toThrow(/--tasks <root> or set MIHENK_TASKS/);
      await expect(call(['validate'])).rejects.toThrow(/MIHENK_TASKS/);
    });
  });

  it('seal stamps the solutions first and takes the key from MIHENK_KEY_FILE over MIHENK_KEY', async () => {
    // Arrange
    const root = path.join(t.dir, 'seal');
    await cp(EXAMPLES, root, { recursive: true });
    const task = path.join(root, 'tasks/ex-bulk-discount');
    await unstamp(path.join(task, 'solutions/wrong-counts-lines.patch'));
    const key = path.join(t.dir, 'key');
    await writeFile(key, 'the-file-key\n');
    await chmod(key, 0o600);
    // Act
    const r = await withEnv({ MIHENK_TASKS: root, MIHENK_KEY_FILE: key, MIHENK_KEY: 'the-env-key' }, () => call(['seal', 'ex-bulk-discount']));
    // Assert
    expect(r.out).toBe('ex-bulk-discount: sealed (canary header added to wrong-counts-lines.patch)\n');
    expect(exists(path.join(task, 'solutions'))).toBe(false);
    const back = path.join(t.dir, 'unsealed');
    await withEnv({ MIHENK_KEY_FILE: undefined, MIHENK_KEY: 'the-env-key' }, async () => {
      await expect(decryptTo(path.join(task, SEALED_SOLUTIONS_FILE), back)).rejects.toThrow();
    });
    await withEnv({ MIHENK_KEY_FILE: undefined, MIHENK_KEY: 'the-file-key' }, () => decryptTo(path.join(task, SEALED_SOLUTIONS_FILE), back));
    expect(patchHasCanary(await readFile(path.join(back, 'wrong-counts-lines.patch'), 'utf8'), CANARY)).toBe(true);
    // unseal gives the author one form back, which loads and stamps again
    const u = await withEnv({ MIHENK_TASKS: root, MIHENK_KEY_FILE: key }, () => call(['unseal', 'ex-bulk-discount']));
    expect(u.out).toBe('ex-bulk-discount: unsealed\n');
    expect(exists(path.join(task, SEALED_FILE))).toBe(false);
    expect(exists(path.join(task, SEALED_SOLUTIONS_FILE))).toBe(false);
    expect((await loadTaskRepo(root, { only: ['ex-bulk-discount'] })).tasks.get('ex-bulk-discount')!.hidden.kind).toBe('plain');
    expect((await withEnv({ MIHENK_TASKS: root }, () => call(['stamp', 'ex-bulk-discount']))).out).toMatch(/already carries the canary header/);
  });

  it('fetch of named tasks goes on while other listed tasks have no folder yet, and names them', async () => {
    // Arrange
    const root = path.join(t.dir, 'unwritten');
    await cp(EXAMPLES, root, { recursive: true });
    const f = path.join(root, 'taskset.yaml');
    await writeFile(f, (await readFile(f, 'utf8')).replace('  - ex-trap-currency\n', '  - ex-trap-currency\n  - ex-not-yet\n'));
    let err = '';
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
    try {
      // Act
      const r = await withEnv({ MIHENK_TASKS: root }, () => call(['fetch', 'ex-trap-currency']));
      // Assert
      expect(r.code).toBe(0);
      expect(err).toContain('not written yet (listed in taskset.yaml, no folder): ex-not-yet');
    } finally {
      process.stderr.write = write;
    }
    // a full fetch still needs every folder
    await expect(withEnv({ MIHENK_TASKS: root }, () => call(['fetch']))).rejects.toThrow(/no directory for listed task "ex-not-yet"/);
  });

  it('unseal refuses a sealed file that does not match its recorded hash, and keeps it (abuse case)', async () => {
    // Arrange
    const root = path.join(t.dir, 'tampered');
    await cp(EXAMPLES, root, { recursive: true });
    const task = path.join(root, 'tasks/ex-trap-currency');
    const key = path.join(t.dir, 'key2');
    await writeFile(key, 'another-file-key\n');
    await chmod(key, 0o600);
    await withEnv({ MIHENK_TASKS: root, MIHENK_KEY_FILE: key }, () => call(['seal', 'ex-trap-currency']));
    await writeFile(path.join(task, SEALED_HASH_FILE), `${'0'.repeat(64)}\n`);
    // Act and assert
    await expect(withEnv({ MIHENK_TASKS: root, MIHENK_KEY_FILE: key }, () => call(['unseal', 'ex-trap-currency']))).rejects.toThrow(/does not match/);
    expect(exists(path.join(task, SEALED_FILE))).toBe(true);
    expect(exists(path.join(task, 'hidden'))).toBe(false);
  });
});
