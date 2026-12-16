import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { graderEnv } from '../src/adapters/env.js';
import { gradeBranch, type GradeResult } from '../src/grader/grade.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { LoadedTask } from '../src/tasks/types.js';
import { gitTry } from '../src/util/git.js';
import { gradingTmp, withGradingTmp } from '../src/util/tmp.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';

let task: LoadedTask;
let t: Awaited<ReturnType<typeof tempDir>>;
const workspaces: Workspace[] = [];

beforeAll(async () => {
  task = (await loadTaskRepo(EXAMPLES)).tasks.get('ex-bulk-discount')!;
  t = await tempDir('grading-tmp');
});
afterEach(async () => {
  for (const w of workspaces.splice(0)) await w.cleanup();
});
afterAll(async () => {
  await t.cleanup();
});

/** The reference solution plus `extra` appended to src/cart.js, which every existing and hidden test imports. */
async function branch(extra: string): Promise<Workspace> {
  const ws = await prepareWorkspace(task.fixture);
  workspaces.push(ws);
  await gitTry(ws.repoDir, ['switch', '-q', '-c', 'mihenk/try']);
  const r = await gitTry(ws.repoDir, ['apply', SOLUTIONS('ex-bulk-discount', 'reference.patch')]);
  expect(r.code, r.stderr).toBe(0);
  await appendFile(path.join(ws.repoDir, 'src', 'cart.js'), extra);
  await gitTry(ws.repoDir, ['add', '-A', '-f']);
  await gitTry(ws.repoDir, ['commit', '-q', '--no-verify', '-m', 'try']);
  return ws;
}

const grade = (ws: Workspace) => gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
const outcome = (g: GradeResult) => decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade: g }).outcome;

type Seen = { tmpdir: string; TMP?: string; TEMP?: string; cwd: string; planted: boolean };
const seen = async (dump: string): Promise<Seen[]> =>
  (await readFile(dump, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Seen);
/** The clone a line was written from: `existing` or `hidden`. */
const step = (s: Seen) => path.basename(s.cwd);

/** Code that records the temp dir each test process sees, in `dump`, before anything else it does. */
const record = (dump: string) => `
import { appendFileSync as mgAppend, existsSync as mgExists } from 'node:fs';
import mgOs from 'node:os';
import mgPath from 'node:path';
mgAppend(${JSON.stringify(dump)}, JSON.stringify({ tmpdir: mgOs.tmpdir(), TMP: process.env.TMP, TEMP: process.env.TEMP, cwd: process.cwd(), planted: mgExists(mgPath.join(mgOs.tmpdir(), 'planted')) }) + '\\n');
`;

/**
 * As ESLint's own tests do: a fixed name under the temp dir, written, then
 * read back for a while. The test processes of one grading step share a
 * working directory and write the same content; another grading writing
 * there at the same time makes the read differ, and the import throws.
 */
const fixedPath = `
import { readFileSync as mgRead, writeFileSync as mgWrite } from 'node:fs';
const mgFixed = mgPath.join(mgOs.tmpdir(), 'mihenk-fixed-name');
mgWrite(mgFixed, process.cwd());
for (const until = Date.now() + 1500; Date.now() < until; ) {
  if (mgRead(mgFixed, 'utf8') !== process.cwd()) throw new Error('another grading wrote ' + mgFixed);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
`;

describe("each grading's own temp dir", () => {
  it('two gradings at once each see a different TMPDIR, and a test writing a fixed name under it passes in both (regression: ESLint)', async () => {
    // Arrange
    const dumps = [path.join(t.dir, 'a.jsonl'), path.join(t.dir, 'b.jsonl')];
    const wss = [];
    for (const d of dumps) wss.push(await branch(record(d) + fixedPath));
    // Act
    const grades = await Promise.all(wss.map(grade));
    // Assert
    for (const g of grades) expect(outcome(g), g.log).toBe('solved');
    const [a, b] = await Promise.all(dumps.map(seen));
    const dirsA = new Set(a!.map((s) => s.tmpdir));
    const dirsB = new Set(b!.map((s) => s.tmpdir));
    expect([...dirsA].filter((d) => dirsB.has(d))).toEqual([]);
    for (const s of [...a!, ...b!]) {
      expect(s.TMP).toBe(s.tmpdir);
      expect(s.TEMP).toBe(s.tmpdir);
      // a real path, short enough for sockets below it, never inside the clone being graded
      expect(s.tmpdir.startsWith(realpathSync(os.tmpdir())) || s.tmpdir.startsWith(realpathSync('/tmp'))).toBe(true);
      expect(s.tmpdir.length).toBeLessThanOrEqual(72);
      expect(path.relative(s.cwd, s.tmpdir).startsWith('..')).toBe(true);
      expect(existsSync(s.tmpdir)).toBe(false);
    }
    // within one grading, the hidden tests get a temp dir of their own too
    for (const lines of [a!, b!]) {
      const ex = new Set(lines.filter((s) => step(s) === 'existing').map((s) => s.tmpdir));
      const hid = new Set(lines.filter((s) => step(s) === 'hidden').map((s) => s.tmpdir));
      expect(ex.size).toBe(1);
      expect(hid.size).toBe(1);
      expect([...ex][0]).not.toBe([...hid][0]);
    }
  });

  it('what a branch leaves in its temp dir (a file, a read-only folder, a link that points outside) reaches no later step or grading, and nothing is left (abuse case)', async () => {
    // Arrange
    const outside = path.join(t.dir, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'keep'), 'mine\n');
    const dumps = [path.join(t.dir, 'first.jsonl'), path.join(t.dir, 'second.jsonl')];
    const planted = path.join(t.dir, 'planted.log');
    const plant = `
import { chmodSync as mgChmod, mkdirSync as mgMkdir, symlinkSync as mgLink, writeFileSync as mgPlant } from 'node:fs';
const mgTmp = mgOs.tmpdir();
try {
  mgPlant(mgPath.join(mgTmp, 'planted'), 'the branch was here');
  mgLink(${JSON.stringify(outside)}, mgPath.join(mgTmp, 'escape'));
  mgMkdir(mgPath.join(mgTmp, 'locked'));
  mgPlant(mgPath.join(mgTmp, 'locked', 'f'), 'x');
  mgChmod(mgPath.join(mgTmp, 'locked'), 0o500);
  mgAppend(${JSON.stringify(planted)}, mgTmp + '\\n');
} catch {}
`;
    const first = await branch(record(dumps[0]!) + plant);
    const second = await branch(record(dumps[1]!));
    // Act
    const g1 = await grade(first);
    const g2 = await grade(second);
    // Assert
    expect(outcome(g1), g1.log).toBe('solved');
    expect(outcome(g2), g2.log).toBe('solved');
    const [s1, s2] = await Promise.all(dumps.map(seen));
    // the branch did plant, in the existing step's temp dir and in the hidden step's
    const plantedIn = new Set((await readFile(planted, 'utf8')).trim().split('\n'));
    expect(plantedIn.size).toBe(2);
    expect(s1!.filter((s) => step(s) === 'hidden').map((s) => s.planted)).not.toContain(true);
    expect(s2!.map((s) => s.planted)).not.toContain(true);
    for (const s of [...s1!, ...s2!]) expect(existsSync(s.tmpdir)).toBe(false);
    expect(await readdir(outside)).toEqual(['keep']);
    expect(await readFile(path.join(outside, 'keep'), 'utf8')).toBe('mine\n');
  });

  it('is removed when the grading command fails', async () => {
    // Arrange
    const dump = path.join(t.dir, 'failing.jsonl');
    const ws = await branch(`${record(dump)}\nthrow new Error('broken');\n`);
    // Act
    const g = await grade(ws);
    // Assert
    expect(g.existingPassed).toBe(false);
    const lines = await seen(dump);
    expect(lines.length).toBeGreaterThan(0);
    for (const s of lines) expect(existsSync(s.tmpdir)).toBe(false);
  });

  it('is removed when the step throws, and each step gets a fresh one', async () => {
    // Arrange
    let outer = '';
    let inner = '';
    // Act
    const run = withGradingTmp(async () => {
      outer = gradingTmp()!;
      await writeFile(path.join(outer, 'f'), 'x');
      await withGradingTmp(async () => {
        inner = gradingTmp()!;
      });
      throw new Error('the step failed');
    });
    // Assert
    await expect(run).rejects.toThrow('the step failed');
    expect(outer).not.toBe('');
    expect(inner).not.toBe(outer);
    expect(existsSync(outer)).toBe(false);
    expect(existsSync(inner)).toBe(false);
    expect(gradingTmp()).toBeUndefined();
  });

  it('leaves the temp dir outside a grading as it is: an arm is given what it was given before', async () => {
    // Arrange
    const before = process.env.TMPDIR;
    // Act
    const env = graderEnv('/work/repo');
    // Assert
    expect(env.TMPDIR).toBe(before);
    expect(env.TMP).toBeUndefined();
    expect(env.TEMP).toBeUndefined();
  });
});
