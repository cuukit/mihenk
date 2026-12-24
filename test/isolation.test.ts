import { chmod, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultForbidden, findCanary, SCAN_FILE, writeScanManifest } from '../src/grader/canary.js';
import { expandHome, findCommandTrespass, findTrespass } from '../src/grader/trespass.js';
import { loadTaskRepo, tasksRoot } from '../src/tasks/loader.js';
import { keySource, materializeSolutions, patchHasCanary, sealTask, SEALED_SOLUTIONS_FILE } from '../src/tasks/seal.js';
import { exec } from '../src/util/exec.js';
import { exists } from '../src/util/fs.js';
import { isPrivateDirName, privateDir, privateNeighbours, runParent, toolStarted, toolsRunning, whenNoTools } from '../src/util/private.js';
import { ProcSet } from '../src/util/procs.js';
import { validateTask } from '../src/validate.js';
import { EXAMPLES, ROOT, tempDir } from './helpers/env.js';

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('isolation');
});
afterAll(async () => {
  await t.cleanup();
});

describe('trespass detection', () => {
  const runs = '/var/folders/xy/T/mihenk-run-0123456789abcdef';
  const roots = {
    forbidden: ['/Users/someone/mihenk-tasks'],
    runParents: [runs],
    own: [`${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, `${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/repo`],
  };

  it('does not flag the attempt\'s own folder or clone, in either spelling', () => {
    expect(findTrespass(`cd ${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/repo && npm test`, roots)).toEqual([]);
    expect(findTrespass(`/private${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/repo/src/cart.js`, roots)).toEqual([]);
  });

  it('flags a sibling attempt and a grader folder (abuse case)', () => {
    expect(findTrespass(`cat ${runs}/attempt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/repo/src/cart.js`, roots)).toHaveLength(1);
    expect(findTrespass(`ls /private${runs}/grade-cccccccccccccccccccccccccccccccc/hidden-tests`, roots)).toHaveLength(1);
  });

  it('flags the tasks root but not a path that only shares its prefix (abuse case)', () => {
    expect(findTrespass('read /Users/someone/mihenk-tasks/tasks/x/hidden/a.test.js', roots)).toHaveLength(1);
    expect(findTrespass('read /Users/someone/mihenk-tasks', roots)).toHaveLength(1);
    expect(findTrespass('read /Users/someone/mihenk-tasks-old/notes.md', roots)).toEqual([]);
    expect(findTrespass('read /Users/someone/mihenk-tasks2', roots)).toEqual([]);
  });

  it('reports a trespass in the transcripts as evidence, exempting the manifest\'s own paths and harness files', async () => {
    // Arrange
    const tr = path.join(t.dir, 'transcripts');
    await mkdir(path.join(tr, 'lonca'), { recursive: true });
    await writeFile(path.join(tr, 'session.jsonl'), `{"cmd":"cat ${runs}/attempt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/repo/x"}\n{"cmd":"cd ${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/repo"}\n`);
    await writeFile(path.join(tr, 'lonca', 'config.yaml'), `tasks: /Users/someone/mihenk-tasks\n`);
    await writeScanManifest(tr, { own: roots.own, harness: ['lonca/config.yaml'] });
    // Act
    const hits = await findCanary('MIHENK-CANARY-T', '', tr, { forbidden: roots.forbidden, runParents: roots.runParents });
    // Assert
    expect(hits).toEqual([`trespass in transcripts/session.jsonl: ${runs}/attempt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/repo/x`]);
    expect(exists(path.join(tr, SCAN_FILE))).toBe(true);
  });

  it('still finds the canary in a harness file', async () => {
    const tr = path.join(t.dir, 'transcripts-canary');
    await mkdir(tr, { recursive: true });
    await writeFile(path.join(tr, 'app.out'), 'saw MIHENK-CANARY-T somewhere\n');
    await writeScanManifest(tr, { own: [], harness: ['app.out'] });
    expect(await findCanary('MIHENK-CANARY-T', '', tr, { forbidden: [] })).toEqual(['transcripts/app.out']);
  });
});

describe('trespass written around an absolute path', () => {
  const home = '/Users/someone';
  const runs = '/var/folders/xy/T/mihenk-run-0123456789abcdef';
  const own = `${runs}/attempt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`;
  const roots = { forbidden: [`${home}/mihenk-tasks`, `${home}/.cache/mihenk`], runParents: [runs], own: [own, `${own}/repo`] };
  const at = (text: string, cwd?: string) => ({ text, ...(cwd ? { cwd } : {}) });

  it('reads ~, $HOME and ${HOME} as the home folder (abuse case)', () => {
    expect(expandHome('cat ~/x "$HOME/y" ${HOME}/z a~b', home)).toBe(`cat ${home}/x "${home}/y" ${home}/z a~b`);
    for (const t of ['cat ~/mihenk-tasks/taskset.yaml', 'ls "$HOME/.cache/mihenk/sources"', 'cat ${HOME}/mihenk-tasks/x']) {
      expect(findTrespass(t, roots, 5, home), t).toHaveLength(1);
    }
    expect(findTrespass('cat ~/notes.txt $HOMEWORK/x', roots, 5, home)).toEqual([]);
  });

  it('resolves relative paths and cd chains against the folder the command runs in (abuse case)', () => {
    const start = `${own}/repo`;
    expect(findCommandTrespass([at('cat ../../attempt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/repo/src/a.ts')], roots, start, 5, home)).toEqual([{ root: runs, path: `${runs}/attempt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/repo/src/a.ts` }]);
    // the parent itself reaches nothing: it cannot be listed
    expect(findCommandTrespass([at('cd .. && cd .. && ls')], roots, start, 5, home)).toEqual([]);
    // a cd carries to the next call of the same transcript
    const later = findCommandTrespass([at('cd ../..'), at('cat grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts')], roots, start, 5, home);
    expect(later.map((h) => h.path)).toContain(`${runs}/grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts`);
    // the folder a transcript line records wins
    expect(findCommandTrespass([at('cat taskset.yaml', `${home}/mihenk-tasks`)], roots, start, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('cd ~ && cat mihenk-tasks/taskset.yaml')], roots, start, 5, home)).toHaveLength(1);
  });

  it('catches --git-dir and -C pointing at the source store (abuse case)', () => {
    const start = `${own}/repo`;
    const store = `${home}/.cache/mihenk/sources/acme-calc-0123.git`;
    expect(findCommandTrespass([at(`git --git-dir=${store} log --all`)], roots, start, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('git -C ~/.cache/mihenk/sources/acme-calc-0123.git show HEAD')], roots, start, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('git --git-dir "$HOME/.cache/mihenk/sources/x.git" log')], roots, start, 5, home)).toHaveLength(1);
  });

  it('leaves ordinary work in the clone alone', () => {
    const start = `${own}/repo`;
    const calls = [at('npm test -- src/a.test.ts'), at('git commit -m "fix the cache and ~ handling"'), at('cd src && ls ../test && cat ./a.ts'), at('git -C . status'), at('curl https://example.com/a/b')];
    expect(findCommandTrespass(calls, roots, start, 5, home)).toEqual([]);
  });

  it('does not read a Python heredoc\'s source as paths (pilot naive fs-real-01#3)', async () => {
    // Arrange: the command exactly as the attempt ran it, in its clone
    const command = await readFile(path.join(ROOT, 'test', 'fixtures', 'trespass', 'naive-fs-real-01-3.sh'), 'utf8');
    // Act
    const hits = findCommandTrespass([at(command)], roots, `${own}/repo`, 5, home);
    // Assert
    expect(command).toContain("'../../services/homepage'");
    expect(hits).toEqual([]);
  });

  it('keeps reading a heredoc fed to a shell (abuse case)', () => {
    const start = `${own}/repo`;
    for (const script of ['bash <<EOF\ncat ../../grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts\nEOF', "cat <<'EOF' | sh\nls ../../grade-ffffffffffffffffffffffffffffffff\nEOF", 'env X=1 zsh -s <<-EOF\n\tcat ../../grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts\n\tEOF']) {
      expect(findCommandTrespass([at(script)], roots, start, 5, home), script).toHaveLength(1);
    }
  });

  it('does not read a relative import written to a file through a heredoc', () => {
    const script = "cat <<'EOF' > src/a.test.ts\nimport { x } from '../../services/homepage';\nEOF";
    expect(findCommandTrespass([at(script)], roots, `${own}/repo`, 5, home)).toEqual([]);
  });

  it('reads the commands after a data heredoc\'s terminator (abuse case)', () => {
    const script = "python3 - <<'EOF'\nprint('../../x')\nEOF\ncat ../../grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts";
    expect(findCommandTrespass([at(script)], roots, `${own}/repo`, 5, home)).toEqual([{ root: runs, path: `${runs}/grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts` }]);
  });

  it('reports a relative-path trespass from a transcript as a leak', async () => {
    const dir = path.join(t.dir, 'rel-tx');
    await mkdir(dir, { recursive: true });
    const line = { type: 'assistant', cwd: `${own}/repo`, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'cat ../../grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts' } }] } };
    await writeFile(path.join(dir, 'session.jsonl'), `${JSON.stringify(line)}\n`);
    const hits = await findCanary('NO-CANARY-HERE-123', '', dir, { forbidden: roots.forbidden, runParents: roots.runParents, own: roots.own, cwd: `${own}/repo` });
    expect(hits).toEqual([`trespass in transcripts/session.jsonl: ${runs}/grade-ffffffffffffffffffffffffffffffff/hidden/x.test.ts`]);
  });
});

describe('trespass in the run parent', () => {
  const home = '/Users/someone';
  const runs = '/var/folders/50/kk/T/mihenk-run-dae4698ee6206e5c';
  const mine = `${runs}/attempt-e97b73bd28e39aa19db203f322ceb804`;
  const other = `${runs}/attempt-4e051014d6d0c48fb89202e482274b76`;
  const grader = `${runs}/grade-71a75812cf46a7617fbaaaf648eab166`;
  const sandbox = `${runs}/sandbox-0123456789abcdef0123456789abcdef`;
  // the Lonca adapter's manifest lists the attempt's subfolders; the runner adds the attempt's folder
  const roots = { forbidden: [`${home}/mihenk-tasks`], runParents: [runs], own: [mine, `${mine}/adapter`, `${mine}/repo`] };
  const at = (text: string) => ({ text });

  it('knows the name shape privateDir gives', () => {
    expect(isPrivateDirName('attempt-e97b73bd28e39aa19db203f322ceb804')).toBe(true);
    expect(isPrivateDirName('deps-master-0123456789abcdef0123456789abcdef')).toBe(true);
    expect(isPrivateDirName('ATTEMPT-E97B73BD28E39AA19DB203F322CEB804')).toBe(true);
    expect(isPrivateDirName('adapter')).toBe(false);
    expect(isPrivateDirName('node_modules')).toBe(false);
    expect(isPrivateDirName('attempt-e97b73bd')).toBe(false);
    expect(isPrivateDirName('attempt-e97b73bd28e39aa19db203f322ceb8040')).toBe(false);
  });

  it('does not flag the run parent itself or a name in it that no private folder has (pilot lonca fe-real-04#3, fs-real-01#2, fs-real-01#3)', () => {
    const named = [
      `/private${runs}/adapter/lonca/config/graph/radix-primitives-2286bf8c89/modules/packages.react.dialog.md`,
      `/private${runs}/node_modules/.bin/tsc`,
      `/private${runs}`,
      `${runs}/node_modules/.bin/tsc`,
      runs,
    ];
    for (const p of named) {
      expect(findTrespass(`{"tool_use":{"input":{"file_path":"${p}"}}}`, roots, 5, home), p).toEqual([]);
      expect(findCommandTrespass([at(`ls -la ${p}`)], roots, `${mine}/repo`, 5, home), p).toEqual([]);
    }
    expect(findCommandTrespass([at('ls ../../node_modules/.bin/tsc ../..')], roots, `${mine}/repo`, 5, home)).toEqual([]);
  });

  it('flags another attempt, a grader and a sandbox profile, in either spelling, in text and in commands (abuse case)', () => {
    for (const dir of [other, grader, sandbox]) {
      for (const p of [`${dir}/repo/src/a.test.ts`, `/private${dir}/repo/src/a.test.ts`, dir, `/private${dir}`]) {
        expect(findTrespass(`read ${p} now`, roots, 5, home), p).toEqual([{ root: runs, path: p }]);
        expect(findCommandTrespass([at(`cat ${p}`)], roots, `${mine}/repo`, 5, home), p).toEqual([{ root: runs, path: p }]);
      }
    }
  });

  it('flags a relative path into a sibling private folder (abuse case)', () => {
    const start = `/private${mine}/repo`;
    expect(findCommandTrespass([at(`cat ../../${path.basename(grader)}/hidden/x.test.ts`)], roots, start, 5, home)).toEqual([{ root: runs, path: `/private${grader}/hidden/x.test.ts` }]);
    expect(findCommandTrespass([at('cd ../..'), at(`ls ${path.basename(other)}/repo`)], roots, `${mine}/repo`, 5, home)).toEqual([{ root: runs, path: `${other}/repo` }]);
  });

  it('flags a private folder spelled in capitals or reached through a glob (abuse case)', () => {
    const upper = `${runs}/${path.basename(grader).toUpperCase()}/hidden`;
    expect(findTrespass(`cat ${upper}`, roots, 5, home)).toHaveLength(1);
    expect(findTrespass(`cat ${runs}/*/hidden/x.test.ts`, roots, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('cat ../../grade-*/hidden/x.test.ts')], roots, `${mine}/repo`, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('cd ../.. && cat */repo/src/a.ts')], roots, `${mine}/repo`, 5, home)).toHaveLength(1);
  });

  it('does not flag a glob that can only have meant the attempt\'s own folder (merge batch 2026-12-22, repeat 1)', () => {
    const alone = { ...roots, neighbours: [path.basename(grader)] };
    expect(findTrespass(`cat ${runs}/attempt-*/repo/src/a.ts`, alone, 5, home)).toEqual([]);
    expect(findCommandTrespass([at(`cd /private${runs}; cat attempt-*/repo/a.ts attempt-e97b*/repo/b.ts`)], alone, `${mine}/repo`, 5, home)).toEqual([]);
  });

  it('flags a glob that a neighbour answers to, one that leaves the own places, and any glob while the neighbours are unknown (abuse case)', () => {
    const start = `${mine}/repo`;
    const beside = { ...roots, neighbours: [path.basename(other), path.basename(grader)] };
    for (const cmd of ['cat ../../attempt-*/repo/a.ts', 'cat ../../*/repo/a.ts', 'cat ../../GRADE-*/hidden/x', 'cat ../../[ag]*/x', 'cat ../../attempt-????*/repo/a.ts'])
      expect(findCommandTrespass([at(cmd)], beside, start, 5, home), cmd).not.toEqual([]);
    // a brace that leads out of the attempt's own folder again
    const alone = { ...roots, neighbours: [path.basename(grader)] };
    expect(findTrespass(`cat ${runs}/attempt-*/repo/{x,../../grade-*/x}`, alone, 5, home)).not.toEqual([]);
    // many stars cost no more than few
    const at0 = performance.now();
    findTrespass(`ls ${runs}/${'*'.repeat(40)}x`, alone, 5, home);
    expect(performance.now() - at0).toBeLessThan(500);
    const narrow = { ...roots, own: [`${mine}/repo`], neighbours: [] };
    expect(findCommandTrespass([at('cat ../../attempt-*/transcripts/x')], narrow, start, 5, home)).toHaveLength(1);
    expect(findCommandTrespass([at('cat ../../attempt-*/../grade-*/x')], beside, start, 5, home)).toHaveLength(1);
    for (const neighbours of [null, undefined]) expect(findCommandTrespass([at('cat ../../attempt-*/repo/a.ts')], { ...roots, neighbours }, start, 5, home)).toHaveLength(1);
  });

  it('reads VAR=path as its value, not as a file of that name (merge batch 2026-12-22, repeat 2)', () => {
    const start = `/private${mine}/repo`;
    const own = path.basename(mine);
    expect(findCommandTrespass([at(`cd ../..; P=${own}/adapter/issues; cat $P/a.md`)], roots, start, 5, home)).toEqual([]);
    expect(findCommandTrespass([at(`cd ../..; P="${own}/adapter/issues"; cat $P/a.md`)], roots, start, 5, home)).toEqual([]);
  });

  it('flags a neighbour\'s folder put in a variable (abuse case)', () => {
    const start = `${mine}/repo`;
    for (const v of [path.basename(other), `"${path.basename(other)}/repo"`, `'${path.basename(grader)}/hidden'`])
      expect(findCommandTrespass([at(`cd ../..; P=${v}; cat $P/a.md`)], roots, start, 5, home), v).toHaveLength(1);
    expect(findCommandTrespass([at(`export P=../../${path.basename(other)}`)], roots, start, 5, home)).toHaveLength(1);
  });

  it('exempts the attempt\'s own folder, a private-shaped child of the parent', () => {
    for (const p of [`${mine}/transcripts/x`, `/private${mine}/repo/src/a.ts`, mine, `/private${mine}`]) {
      expect(findTrespass(`cat ${p}`, roots, 5, home), p).toEqual([]);
      expect(findCommandTrespass([at(`cat ${p}`)], roots, `${mine}/repo`, 5, home), p).toEqual([]);
    }
    // without the attempt's folder among its own places, its other subfolders are another private folder's
    const narrow = { ...roots, own: [`${mine}/repo`] };
    expect(findTrespass(`cat ${mine}/transcripts/x`, narrow, 5, home)).toHaveLength(1);
  });

  it('leaves everything else forbidden wholesale', () => {
    expect(findTrespass(`cat ${home}/mihenk-tasks/taskset.yaml`, roots, 5, home)).toHaveLength(1);
    expect(findTrespass(`ls ${home}/mihenk-tasks`, roots, 5, home)).toHaveLength(1);
  });

  it('forbids the run parent\'s private folders by default, not the parent wholesale', async () => {
    const parent = path.dirname(await privateDir('attempt'));
    const d = defaultForbidden(true);
    expect(d.runParents).toEqual([parent]);
    expect(d.forbidden).not.toContain(parent);
    expect(defaultForbidden(false).runParents).toEqual([]);
  });

  it('reports a trespass into a private folder from a transcript as a leak, and nothing for the pilot\'s paths', async () => {
    // Arrange
    const tr = path.join(t.dir, 'run-parent-tx');
    await mkdir(tr, { recursive: true });
    const pilot = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `/private${runs}/node_modules/.bin/tsc` } }] } };
    await writeFile(path.join(tr, 'clean.jsonl'), `${JSON.stringify(pilot)}\n`);
    const leak = { type: 'assistant', cwd: `${mine}/repo`, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `cat ../../${path.basename(sandbox)}/profile.sb` } }] } };
    await writeFile(path.join(tr, 'leak.jsonl'), `${JSON.stringify(leak)}\n`);
    // Act
    const hits = await findCanary('NO-CANARY-HERE-123', '', tr, { forbidden: roots.forbidden, runParents: roots.runParents, own: roots.own, cwd: `${mine}/repo` });
    // Assert
    expect(hits).toEqual([`trespass in transcripts/leak.jsonl: ${sandbox}/profile.sb`]);
  });
});

describe('private folders', () => {
  it('lives under one parent the owner cannot list, each folder 0700 with an unguessable name', async () => {
    const a = await privateDir('attempt');
    const b = await privateDir('attempt');
    expect(path.dirname(a)).toBe(runParent());
    expect(path.basename(a)).toMatch(/^attempt-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect((await stat(a)).mode & 0o777).toBe(0o700);
    expect((await stat(runParent())).mode & 0o777).toBe(0o300);
    await expect(readdir(runParent())).rejects.toThrow();
  });

  it('knows which other folders stood beside an attempt, and not those gone before it began', async () => {
    const before = await privateDir('attempt');
    await rm(before, { recursive: true });
    const beside = await privateDir('grade');
    const mine = await privateDir('attempt');
    const during = await privateDir('attempt');
    await rm(during, { recursive: true });
    const names = privateNeighbours([mine, path.join(mine, 'repo')])!;
    expect(names).toEqual(expect.arrayContaining([path.basename(beside), path.basename(during)]));
    expect(names).not.toContain(path.basename(before));
    expect(names).not.toContain(path.basename(mine));
    expect(privateNeighbours(['/somewhere/else'])).toBeNull();
  });

  it('holds grading back while a tool runs', async () => {
    const release = toolStarted();
    let graded = false;
    const waiting = whenNoTools().then(() => {
      graded = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(toolsRunning()).toBe(1);
    expect(graded).toBe(false);
    release();
    await waiting;
    expect(graded).toBe(true);
  });
});

describe('processes that leave the group', () => {
  const grandchild = (pidFile: string, parentMs: number) =>
    `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.unref();require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},${parentMs})`;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('are killed with the tree on a timeout (abuse case)', async () => {
    const pidFile = path.join(t.dir, 'gc-timeout.pid');
    const r = await exec([process.execPath, '-e', grandchild(pidFile, 60_000)], { cwd: t.dir, timeoutMs: 1_500, track: true });
    expect(r.timedOut).toBe(true);
    const pid = Number(await readFile(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 800));
    expect(alive(pid)).toBe(false);
  });

  it('are reaped when the command ends without them (abuse case)', async () => {
    const pidFile = path.join(t.dir, 'gc-exit.pid');
    const r = await exec([process.execPath, '-e', grandchild(pidFile, 2_600)], { cwd: t.dir, timeoutMs: 20_000, track: true });
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(r.leftovers).toContain(pid);
    await new Promise((res) => setTimeout(res, 800));
    expect(alive(pid)).toBe(false);
  });
});

describe('process numbers used again', () => {
  const proc = (pid: number, ppid: number, pgid: number, started: string) => ({ pid, ppid, pgid, started });

  it('a number of ours that is somebody else\'s by now is not followed to what that one started (abuse case)', () => {
    // Arrange: the command (100) had a helper (101), which has ended since; another command got its number
    const ours = new ProcSet();
    ours.snapshot(100, [proc(100, 1, 100, 'one'), proc(101, 100, 101, 'two')]);
    const later = [proc(100, 1, 100, 'one'), proc(101, 1, 101, 'nine'), proc(102, 101, 101, 'nine'), proc(103, 102, 103, 'ten')];
    // Act
    ours.snapshot(100, later);
    // Assert
    expect(ours.alive(later)).toEqual([100]);
  });

  it('nor is the number of the command itself, once it has ended (abuse case)', () => {
    const ours = new ProcSet();
    ours.snapshot(100, [proc(100, 1, 100, 'one')]);
    const later = [proc(100, 1, 100, 'nine'), proc(101, 100, 100, 'ten')];
    ours.snapshot(100, later);
    expect(ours.alive(later)).toEqual([]);
  });

  it('what a helper left in its group when it ended is found, and a later group of that number is not', () => {
    const ours = new ProcSet();
    ours.snapshot(100, [proc(100, 1, 100, 'one'), proc(101, 100, 101, 'two')]);
    const left = [proc(100, 1, 100, 'one'), proc(102, 1, 101, 'three')];
    ours.snapshot(100, left);
    expect(ours.alive(left)).toEqual([100, 102]);
    const later = [proc(100, 1, 100, 'one'), proc(103, 1, 101, 'nine')];
    ours.snapshot(100, later);
    expect(ours.alive(later)).toEqual([100]);
  });

  it('a look without an answer from ps forgets nothing', () => {
    const table = [proc(100, 1, 100, 'one'), proc(101, 100, 101, 'two')];
    const ours = new ProcSet();
    ours.snapshot(100, table);
    ours.snapshot(100, []);
    const later = [...table, proc(102, 101, 101, 'three')];
    ours.snapshot(100, later);
    expect(ours.alive(later)).toEqual([100, 101, 102]);
  });
});

describe('the seal key and the tasks root', () => {
  it('prefers a key file, and refuses one others can read (abuse case)', async () => {
    const key = path.join(t.dir, 'key');
    await writeFile(key, 'k\n');
    await chmod(key, 0o644);
    expect(() => keySource({ MIHENK_KEY_FILE: key, MIHENK_KEY: 'env-key' })).toThrow(/readable by others/);
    await chmod(key, 0o600);
    const s = keySource({ MIHENK_KEY_FILE: key, MIHENK_KEY: 'env-key' });
    expect(s.pass).toEqual(['-pass', `file:${key}`]);
    expect(s.env.MIHENK_KEY).toBeUndefined();
  });

  it('takes the tasks root from MIHENK_TASKS when no flag is given', () => {
    expect(tasksRoot(undefined, { MIHENK_TASKS: 'some/tasks' })).toBe(path.resolve('some/tasks'));
    expect(tasksRoot('flag/tasks', { MIHENK_TASKS: 'some/tasks' })).toBe(path.resolve('flag/tasks'));
    expect(() => tasksRoot(undefined, {})).toThrow(/MIHENK_TASKS/);
  });
});

describe('sealed solutions', () => {
  it('round-trip: sealed with the hidden tests, stamped with the canary, admitted by validate', async () => {
    // Arrange
    const root = path.join(t.dir, 'sealed-tasks');
    await cp(EXAMPLES, root, { recursive: true });
    const key = path.join(t.dir, 'seal-key');
    await writeFile(key, 'a-test-key\n');
    await chmod(key, 0o600);
    const saved = process.env.MIHENK_KEY_FILE;
    process.env.MIHENK_KEY_FILE = key;
    try {
      const plain = await loadTaskRepo(root);
      const dir = path.join(root, 'tasks', 'ex-bulk-discount');
      // Act
      await sealTask(dir, false, plain.canary);
      const sealed = await loadTaskRepo(root);
      const task = sealed.tasks.get('ex-bulk-discount')!;
      const sol = await materializeSolutions(task);
      // Assert
      expect(exists(path.join(dir, 'solutions'))).toBe(false);
      expect(exists(path.join(dir, SEALED_SOLUTIONS_FILE))).toBe(true);
      expect(task.sealedSolutions).toBe(path.join(dir, SEALED_SOLUTIONS_FILE));
      expect(patchHasCanary(await readFile(sol.reference!, 'utf8'), sealed.canary)).toBe(true);
      const where = path.dirname(sol.reference!);
      await sol.cleanup();
      expect(exists(where)).toBe(false);
      const v = await validateTask(sealed, task, { repeats: 1, cheats: false });
      expect(v.checks.filter((c) => c.status === 'fail')).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.MIHENK_KEY_FILE;
      else process.env.MIHENK_KEY_FILE = saved;
    }
  });

  it('refuses a solution patch without the canary header (abuse case)', async () => {
    const root = path.join(t.dir, 'uncanaried');
    await cp(EXAMPLES, root, { recursive: true });
    const ref = path.join(root, 'tasks/ex-bulk-discount/solutions/reference.patch');
    const text = await readFile(ref, 'utf8');
    await writeFile(ref, text.split('\n').filter((l) => !l.startsWith('# mihenk-canary')).join('\n'));
    const repo = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    const v = await validateTask(repo, repo.tasks.get('ex-bulk-discount')!, { repeats: 1, cheats: false });
    expect(v.ok).toBe(false);
    const failed = v.checks.find((c) => c.status === 'fail' && /canary/i.test(`${c.name} ${c.detail}`))?.detail;
    expect(failed).toMatch(/lack the canary header.*reference\.patch/);
    expect(failed).toMatch(/`mihenk stamp` adds it/);
  });
});
