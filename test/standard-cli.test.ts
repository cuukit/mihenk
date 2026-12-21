import { cp, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { prepareDockerIsolation, type DockerIsolation } from '../src/standard/docker.js';
import { evaluateTrial } from '../src/standard/engine.js';
import { loadSuite, parseSuite } from '../src/standard/suite.js';
import { order, participantPayload, runtimeIdentity } from '../src/standard/cli.js';
import { REVISION, STANDARD, type Run, type Task, type Trial } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

// Both stay real unless a test replaces them: no test here starts a container.
vi.mock('../src/standard/docker.js', async (actual) => {
  const real = await actual<typeof import('../src/standard/docker.js')>();
  return { ...real, prepareDockerIsolation: vi.fn(real.prepareDockerIsolation) };
});
vi.mock('../src/standard/engine.js', async (actual) => {
  const real = await actual<typeof import('../src/standard/engine.js')>();
  return { ...real, evaluateTrial: vi.fn(real.evaluateTrial) };
});
const realDocker = await vi.importActual<typeof import('../src/standard/docker.js')>('../src/standard/docker.js');
const realEngine = await vi.importActual<typeof import('../src/standard/engine.js')>('../src/standard/engine.js');
afterEach(() => {
  vi.mocked(prepareDockerIsolation).mockReset().mockImplementation(realDocker.prepareDockerIsolation);
  vi.mocked(evaluateTrial).mockReset().mockImplementation(realEngine.evaluateTrial);
});

const example = path.resolve('standard/example');
const reference = [process.execPath, path.join(example, 'reference.cjs')];
const noop = [process.execPath, '-e', 'process.stdin.resume();console.log(JSON.stringify({help:0}))'];
async function cli(...args: string[]) {
  let out = '';
  await main(['standard', ...args], s => out += s);
  return JSON.parse(out);
}

const MiB = 1024 * 1024;
const isolation = (over: Partial<DockerIsolation> = {}): DockerIsolation => ({
  imageId: 'sha256:' + 'a'.repeat(64), judgeImageId: 'sha256:' + 'b'.repeat(64), platform: 'linux/arm64',
  dockerVersion: '27.0.0', uid: 501, gid: 20, limits: { memoryBytes: 512 * MiB, cpuLimit: 1.5, pidsLimit: 64 }, ...over,
});

const METER = { requests: 2, refused: 1, requestBytes: 10, responseBytes: 20, byStatus: { 200: 1, 429: 1 }, usage: { tokens: 7 }, usageUnread: 0 };
/** A passing trial as the engine would record it, resources included in Docker mode, and the gateway's meter with one. */
function passing(task: Task, repeat: number, docker: boolean, gateway?: typeof METER | null): Trial {
  return {
    task: task.id, repeat, outcome: 'passed', help: 0, clarifications: 0, elapsedMs: 5,
    ...(docker ? { resources: { stages: task.stages.map((_, i) => ({
      stage: i + 1, invocation: 1, wallMs: 1, peakMemoryBytes: 100, meanCpuPercent: 10, samples: 1, oomKilled: false, pidsExhausted: false,
    })), ...(gateway !== undefined ? { gateway, ...(gateway === null ? { gatewayUnmeasured: 'meter-unreadable' as const } : {}) } : {}) } } : {}),
  };
}

/** A run file written by hand, so these checks do not depend on a live engine. */
async function craft(file: string, over: { run?: Record<string, unknown>; runtime?: Record<string, unknown>; docker?: DockerIsolation; meter?: typeof METER | null } = {}) {
  const { suite, suiteHash } = await loadSuite(example);
  const run: Record<string, unknown> = {
    version: STANDARD, revision: REVISION, status: 'complete', suiteHash, participant: 'one', modelId: 'model', environmentId: 'env',
    payload: await participantPayload(['/bin/p'], over.docker),
    trials: suite.tasks.flatMap(task => [1, 2, 3].map(repeat => passing(task, repeat, !!over.docker, over.docker?.gateway ? over.meter === undefined ? METER : over.meter : undefined))), ...over.run,
  };
  for (const key of Object.keys(run)) if (run[key] === undefined) delete run[key];
  const runtime = { ...(await runtimeIdentity(over.docker)), ...over.runtime };
  await writeFile(file, JSON.stringify({ runtime, runs: [run] }));
  return file;
}

it('checks the calibration bases and references, balances the order and recomputes scores from raw records', async () => {
  const t = await tempDir('standard-cli');
  try {
    let file = path.join(t.dir, 'pair.json');
    const config = ['--participant', 'other', '--model', 'model-independent', '--environment', 'fixture', '--out', file];
    const checked = await cli('check', example, '--', ...reference);
    expect(checked.checked).toBe(6);
    expect([order(0, 1), order(1, 1), order(0, 2)]).toEqual([[0,1],[1,0],[1,0]]);
    const result = await cli('pair', example, ...config, '--baseline', 'noop', '--', ...noop, ':::', ...reference);
    expect(result).toMatchObject({ publishable: false, suiteHash: checked.suiteHash, harnessLift: { difference: 100, wins: 6, losses: 0 } });
    expect(result.results.map((r: any) => r.mihenkScore.value)).toEqual([0, 100]);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.runs.map((r: Run) => r.revision)).toEqual([REVISION, REVISION]);
    expect(saved.runtime.execution).toEqual({ mode: 'trusted-local' });
    expect(saved.runs[1].payload).toMatchObject({ argv: reference, imageId: null });
    expect(Object.keys(saved.runs[1].payload.files)).toEqual(reference);
    expect(await cli('score', example, file)).toEqual(result);
    expect(result.results[0].record.status).toBe('intact-unsigned');
    // From here on the copies carry no record: edited copies of a recorded file fail their record check (test/standard-record.test.ts).
    delete saved.record;
    saved.report = { publishable: true, score: -1000 };
    const withoutRecord = (value: any) => ({ ...value, unpublishable: expect.any(Array), results: value.results.map((r: any) => ({ ...r, record: expect.anything() })) });
    await writeFile(file = path.join(t.dir, 'copy.json'), JSON.stringify(saved));
    expect(await cli('score', example, file)).toEqual(withoutRecord(result));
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

describe('score and lift from raw records', () => {
  it('scores a run of the current revision and refuses another revision by name', async () => {
    const t = await tempDir('standard-revision');
    try {
      const result = await cli('score', example, await craft(path.join(t.dir, 'ok.json')));
      expect(result).toMatchObject({ revision: REVISION, mode: 'trusted-local', status: 'experimental', publishable: false, results: [{ mihenkScore: { value: 100 } }] });
      expect(result.isolation).toMatch(/isolate nothing.*not comparable with isolated/);
      expect(result.results[0].operationalMetrics.resources).toBeNull();
      await expect(cli('score', example, await craft(path.join(t.dir, 'r1.json'), { run: { revision: undefined } })))
        .rejects.toThrow(/revision 1 \(it has no revision field\);.*only revision 2/);
      await expect(cli('score', example, await craft(path.join(t.dir, 'r0.json'), { run: { revision: 1 } }))).rejects.toThrow(/revision 1;/);
      await expect(cli('score', example, await craft(path.join(t.dir, 'r3.json'), { run: { revision: 3 } }))).rejects.toThrow(/revision 3;/);
      await expect(cli('lift', example, path.join(t.dir, 'ok.json'), path.join(t.dir, 'r3.json'))).rejects.toThrow(/revision 3;/);
    } finally {
      await t.cleanup();
    }
  });

  it.each<[string, { run?: Record<string, unknown>; runtime?: Record<string, unknown>; docker?: DockerIsolation }, RegExp]>([
    ['model', { run: { modelId: 'other' } }, /modelId differs/],
    ['environment', { run: { environmentId: 'other' } }, /environmentId differs/],
    ['suite', { run: { suiteHash: 'f'.repeat(64) } }, /suiteHash differs/],
    ['host runtime', { runtime: { node: 'v0.0.0' } }, /runtime node differs/],
    ['execution mode', { docker: isolation() }, /execution mode differs/],
  ])('refuses a lift across a different %s and names it', async (_, over, reason) => {
    const t = await tempDir('standard-lift');
    try {
      const a = await craft(path.join(t.dir, 'a.json'));
      const b = await craft(path.join(t.dir, 'b.json'), { ...over, run: { participant: 'two', ...over.run } });
      await expect(cli('lift', example, a, b)).rejects.toThrow(reason);
    } finally {
      await t.cleanup();
    }
  });

  it.each<[string, Partial<DockerIsolation>, RegExp]>([
    ['judge image', { judgeImageId: 'sha256:' + 'c'.repeat(64) }, /execution judgeImageId differs/],
    ['limits', { limits: { memoryBytes: 256 * MiB, cpuLimit: 1.5, pidsLimit: 64 } }, /execution limits differs/],
    ['platform', { platform: 'linux/amd64' }, /execution platform differs/],
    ['daemon version', { dockerVersion: '28.0.0' }, /execution dockerVersion differs/],
    ['uid', { uid: 0 }, /execution uid differs/],
    ['gid', { gid: 0 }, /execution gid differs/],
  ])('refuses a Docker lift across a different %s', async (_, change, reason) => {
    const t = await tempDir('standard-lift-docker');
    try {
      const a = await craft(path.join(t.dir, 'a.json'), { docker: isolation() });
      const b = await craft(path.join(t.dir, 'b.json'), { docker: isolation(change), run: { participant: 'two' } });
      await expect(cli('lift', example, a, b)).rejects.toThrow(reason);
      const same = await craft(path.join(t.dir, 'same.json'), { docker: isolation(), run: { participant: 'two' } });
      const lifted = await cli('lift', example, a, same);
      expect(lifted.harnessLift).toMatchObject({ difference: 0, referenceScore: 100, participantScore: 100 });
      expect(lifted.operationalDelta).toMatchObject({ peakMemoryBytes: 0 });
    } finally {
      await t.cleanup();
    }
  });

  it('compares two participant images in one environment: the image is the payload, not the environment', async () => {
    const t = await tempDir('standard-lift-images');
    try {
      const a = await craft(path.join(t.dir, 'a.json'), { docker: isolation() });
      const b = await craft(path.join(t.dir, 'b.json'), { docker: isolation({ imageId: 'sha256:' + 'c'.repeat(64) }), run: { participant: 'two' } });
      const lifted = await cli('lift', example, a, b);
      expect(lifted.harnessLift.difference).toBe(0);
      expect(lifted.results.map((r: { payload: { imageId: string } }) => r.payload.imageId)).toEqual(['sha256:' + 'a'.repeat(64), 'sha256:' + 'c'.repeat(64)]);
    } finally {
      await t.cleanup();
    }
  });

  it('refuses a void attempt by its reason', async () => {
    const t = await tempDir('standard-void-file');
    try {
      const file = await craft(path.join(t.dir, 'v.json'), { run: { status: 'void', voidReason: 'Infrastructure failure on task 2, repeat 1' } });
      await expect(cli('score', example, file)).rejects.toThrow(/void attempt \(Infrastructure failure on task 2, repeat 1\)/);
      await expect(cli('lift', example, file, await craft(path.join(t.dir, 'ok.json')))).rejects.toThrow(/void attempt/);
    } finally {
      await t.cleanup();
    }
  });

  it('refuses a runtime file without uid and gid in Docker mode', async () => {
    const t = await tempDir('standard-runtime');
    try {
      const { uid: _u, gid: _g, ...rest } = (await runtimeIdentity(isolation())).execution as Record<string, unknown>;
      const file = await craft(path.join(t.dir, 'a.json'), { docker: isolation(), runtime: { execution: rest } });
      await expect(cli('score', example, file)).rejects.toThrow(/isolation identity/);
    } finally {
      await t.cleanup();
    }
  });
});

describe('run output and Docker options', () => {
  const config = (out: string) => ['--participant', 'p', '--model', 'm', '--environment', 'e', '--out', out];

  it('refuses to overwrite a result file before running anything', async () => {
    const t = await tempDir('standard-out');
    try {
      const out = path.join(t.dir, 'kept.json');
      await writeFile(out, 'previous');
      await expect(cli('run', example, ...config(out), '--', ...reference)).rejects.toThrow(/Refusing to overwrite/);
      expect(await readFile(out, 'utf8')).toBe('previous');
      expect(evaluateTrial).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  });

  it.each<[string, string[], RegExp]>([
    ['limits without an image', ['--memory-mib', '512'], /require --docker-image/],
    ['a judge without an image', ['--judge-image', 'judge'], /require --docker-image/],
    ['an image without a judge image', ['--docker-image', 'img'], /requires --judge-image/],
    ['a baseline image on a single run', ['--docker-image', 'img', '--judge-image', 'j', '--baseline-image', 'b'], /pair only/],
    ['a non-numeric CPU limit', ['--docker-image', 'img', '--judge-image', 'j', '--cpus', 'abc'], /Invalid --cpus/],
    ['a zero CPU limit', ['--docker-image', 'img', '--judge-image', 'j', '--cpus', '0'], /Invalid --cpus/],
    ['a negative CPU limit', ['--docker-image', 'img', '--judge-image', 'j', '--cpus=-1'], /Invalid --cpus/],
    ['an exponent', ['--docker-image', 'img', '--judge-image', 'j', '--cpus', '1e3'], /Invalid --cpus/],
    ['a fractional PID limit', ['--docker-image', 'img', '--judge-image', 'j', '--pids', '1.5'], /Invalid --pids/],
    ['a hexadecimal memory limit', ['--docker-image', 'img', '--judge-image', 'j', '--memory-mib', '0x10'], /Invalid --memory-mib/],
  ])('refuses %s without contacting Docker', async (_, flags, message) => {
    const t = await tempDir('standard-flags');
    try {
      await expect(cli('run', example, ...config(path.join(t.dir, 'o.json')), ...flags, '--', '/bin/p')).rejects.toThrow(message);
      expect(prepareDockerIsolation).not.toHaveBeenCalled();
      expect(evaluateTrial).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  });

  it('passes parsed limits to Docker, runs every trial isolated and records the execution identity', async () => {
    const t = await tempDir('standard-docker-run');
    try {
      const out = path.join(t.dir, 'run.json');
      vi.mocked(prepareDockerIsolation).mockImplementation(async () => isolation());
      vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => passing(task, repeat, true));
      const result = await cli('run', example, ...config(out),
        '--docker-image', 'img', '--judge-image', 'judge', '--memory-mib', '512', '--cpus', '1.5', '--pids', '64', '--', '/bin/p');
      expect(vi.mocked(prepareDockerIsolation).mock.calls[0]).toEqual(['img', { memoryBytes: 512 * MiB, cpuLimit: 1.5, pidsLimit: 64 }, 'judge', { participant: ['/bin/p'] }]);
      // The runtime is resolved again after the run, by the immutable ids.
      expect(vi.mocked(prepareDockerIsolation).mock.calls[1]).toEqual([isolation().imageId, isolation().limits, isolation().judgeImageId, { participant: ['/bin/p'] }]);
      expect(evaluateTrial).toHaveBeenCalledTimes(18);
      for (const call of vi.mocked(evaluateTrial).mock.calls) expect((call as unknown[])[5]).toEqual(isolation());
      const saved = JSON.parse(await readFile(out, 'utf8'));
      expect(saved.runs.map((r: Run) => r.revision)).toEqual([REVISION]);
      const { imageId, ...environment } = isolation();
      expect(saved.runtime.execution).toEqual({ mode: 'docker', ...environment });
      expect(saved.status).toBe('complete');
      expect(saved.runs[0].status).toBe('complete');
      expect(saved.runs[0].payload).toEqual({ argv: ['/bin/p'], files: {}, imageId });
      expect(result).toMatchObject({ revision: REVISION, mode: 'docker', isolation: expect.stringMatching(/offline participants only/), status: 'experimental', publishable: false });
      expect(result.results[0].operationalMetrics.resources).toMatchObject({ peakMemoryBytes: 100 });
      expect(await cli('score', example, out)).toEqual({ ...result });
    } finally {
      await t.cleanup();
    }
  });

  it('refuses a run whose Docker runtime changed during evaluation and keeps no result', async () => {
    const t = await tempDir('standard-docker-changed');
    try {
      const out = path.join(t.dir, 'run.json');
      vi.mocked(prepareDockerIsolation).mockImplementationOnce(async () => isolation()).mockImplementationOnce(async () => isolation({ dockerVersion: '28.0.0' }));
      vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => passing(task, repeat, true));
      await expect(cli('run', example, ...config(out), '--docker-image', 'img', '--judge-image', 'j', '--', '/bin/p'))
        .rejects.toThrow(/Runtime changed during evaluation \(execution dockerVersion differs\).*void attempt is recorded/);
      const saved = JSON.parse(await readFile(out, 'utf8'));
      expect(saved).toMatchObject({ status: 'void', voidReason: expect.stringMatching(/dockerVersion differs/) });
      expect(saved.runs[0].trials).toHaveLength(18);
      await expect(cli('score', example, out)).rejects.toThrow(/void attempt/);
    } finally {
      await t.cleanup();
    }
  });

  it('keeps an attempt that hit an infrastructure failure as a void record with the trials so far', async () => {
    const t = await tempDir('standard-void');
    try {
      const out = path.join(t.dir, 'run.json');
      let calls = 0;
      vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => ++calls === 4 ? { ...passing(task, repeat, false), outcome: 'infra' } : passing(task, repeat, false));
      await expect(cli('run', example, ...config(out), '--', ...reference)).rejects.toThrow(/Infrastructure failure on task 4, repeat 1.*void attempt is recorded/);
      const saved = JSON.parse(await readFile(out, 'utf8'));
      expect(saved).toMatchObject({ status: 'void', voidReason: 'Infrastructure failure on task 4, repeat 1' });
      expect(saved.runs[0]).toMatchObject({ status: 'void', voidReason: 'Infrastructure failure on task 4, repeat 1' });
      expect(saved.runs[0].trials.map((x: Trial) => x.outcome)).toEqual(['passed', 'passed', 'passed', 'infra']);
      expect(saved.report).toBeUndefined();
      await expect(cli('score', example, out)).rejects.toThrow(/void attempt \(Infrastructure failure on task 4, repeat 1\)/);
    } finally {
      await t.cleanup();
    }
  });

  it('records the sha256 of every absolute file a local command names', async () => {
    const payload = await participantPayload([process.execPath, path.join(example, 'reference.cjs'), '--flag', 'relative.cjs', '/no/such/file']);
    expect(Object.keys(payload.files)).toEqual([process.execPath, path.join(example, 'reference.cjs')]);
    expect(payload.files[path.join(example, 'reference.cjs')]).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.imageId).toBeNull();
  });

  it('pairs two images in Docker mode, each slot in its own image, one environment', async () => {
    const t = await tempDir('standard-docker-pair');
    try {
      const out = path.join(t.dir, 'pair.json');
      const ids: Record<string, string> = { base: 'sha256:' + 'e'.repeat(64), img: 'sha256:' + 'f'.repeat(64) };
      vi.mocked(prepareDockerIsolation).mockImplementation(async (image) => isolation({ imageId: ids[image] ?? image }));
      vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => passing(task, repeat, true));
      const result = await cli('pair', example, '--baseline', 'ref', ...config(out),
        '--docker-image', 'img', '--baseline-image', 'base', '--judge-image', 'j', '--', '/bin/a', ':::', '/bin/b');
      expect(vi.mocked(prepareDockerIsolation).mock.calls.slice(0, 2).map(c => [c[0], c[3]])).toEqual([['base', { participant: ['/bin/a'] }], ['img', { participant: ['/bin/b'] }]]);
      // After the run each slot is resolved again with its own command.
      expect(vi.mocked(prepareDockerIsolation).mock.calls.slice(2).map(c => [c[0], c[3]])).toEqual([[ids.base, { participant: ['/bin/a'] }], [ids.img, { participant: ['/bin/b'] }]]);
      for (const call of vi.mocked(evaluateTrial).mock.calls) {
        expect(((call as unknown[])[5] as DockerIsolation).imageId).toBe(call[3][0] === '/bin/a' ? ids.base : ids.img);
      }
      expect(result.results.map((r: { payload: { imageId: string } }) => r.payload.imageId)).toEqual([ids.base, ids.img]);
      expect(result.harnessLift).toMatchObject({ baseline: 'ref', participant: 'p', difference: 0 });
    } finally {
      await t.cleanup();
    }
  });

  it('refuses a pair whose images do not share one environment', async () => {
    const t = await tempDir('standard-docker-pair-env');
    try {
      vi.mocked(prepareDockerIsolation).mockImplementation(async (image) => isolation(image === 'base' ? { platform: 'linux/amd64' } : {}));
      await expect(cli('pair', example, '--baseline', 'ref', ...config(path.join(t.dir, 'o.json')),
        '--docker-image', 'img', '--baseline-image', 'base', '--judge-image', 'j', '--', '/bin/a', ':::', '/bin/b')).rejects.toThrow(/same environment/);
      expect(evaluateTrial).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  });

  it('checks in Docker mode with an image-side no-op and prints no official result', async () => {
    vi.mocked(prepareDockerIsolation).mockImplementation(async () => isolation());
    vi.mocked(evaluateTrial).mockImplementation(async (task, repeat, _root, command) =>
      command[0] === 'node' ? { ...passing(task, repeat, true), outcome: 'failed' } : passing(task, repeat, true));
    const checked = await cli('check', example, '--docker-image', 'img', '--judge-image', 'j', '--', '/bin/p');
    expect(checked).toMatchObject({ checked: 6, revision: REVISION, status: 'experimental', publishable: false });
    expect(checked.runtime.execution).toMatchObject({ mode: 'docker', uid: 501, gid: 20 });
    // Every prepare, before and after, probes the participant's own command in its image.
    for (const call of vi.mocked(prepareDockerIsolation).mock.calls) expect(call[3]).toEqual({ participant: ['/bin/p'] });
  });
});

describe('the gateway option', () => {
  const config = (out: string) => ['--participant', 'p', '--model', 'm', '--environment', 'e', '--out', out];
  const H1 = '1'.repeat(64);
  const H2 = '2'.repeat(64);
  async function gatewayFile(dir: string, env = 'STANDARD_TEST_UPSTREAM_KEY') {
    const file = path.join(dir, 'gateway.json');
    await writeFile(file, JSON.stringify({
      upstreams: [{ name: 'api', baseUrl: 'https://upstream.example.test', auth: { header: 'x-api-key', env }, paths: ['/v1/messages'], methods: ['POST'] }],
      limits: { requests: 10, requestBytes: 1000, responseBytes: 1000 },
    }));
    return file;
  }

  it('refuses a gateway without Docker, and a missing credential before contacting Docker or running anything', async () => {
    const t = await tempDir('standard-gateway-flags');
    try {
      const file = await gatewayFile(t.dir, 'STANDARD_TEST_UNSET_KEY');
      const out = path.join(t.dir, 'o.json');
      await expect(cli('run', example, ...config(out), '--gateway', file, '--', '/bin/p')).rejects.toThrow(/require --docker-image/);
      await expect(cli('run', example, ...config(out), '--docker-image', 'img', '--judge-image', 'j', '--gateway', file, '--', '/bin/p'))
        .rejects.toThrow('The gateway credential variable STANDARD_TEST_UNSET_KEY is not set');
      await writeFile(file, JSON.stringify({ upstreams: [], limits: {}, extra: true }));
      await expect(cli('run', example, ...config(out), '--docker-image', 'img', '--judge-image', 'j', '--gateway', file, '--', '/bin/p')).rejects.toThrow(/Invalid gateway configuration/);
      expect(prepareDockerIsolation).not.toHaveBeenCalled();
      expect(evaluateTrial).not.toHaveBeenCalled();
      await expect(readFile(out)).rejects.toThrow(/ENOENT/);
    } finally {
      await t.cleanup();
    }
  });

  it('runs with the loaded gateway, records docker-gateway and the hash, and never the credential', async () => {
    const t = await tempDir('standard-gateway-run');
    const secret = 'secret-' + Math.random().toString(36).slice(2);
    process.env.STANDARD_TEST_UPSTREAM_KEY = secret;
    try {
      const out = path.join(t.dir, 'run.json');
      vi.mocked(prepareDockerIsolation).mockImplementation(async (_i, _l, _j, settings) => isolation({ gateway: settings?.gateway?.hash }));
      vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => passing(task, repeat, true, METER));
      const result = await cli('run', example, ...config(out), '--docker-image', 'img', '--judge-image', 'j', '--gateway', await gatewayFile(t.dir), '--', '/bin/p');
      const calls = vi.mocked(prepareDockerIsolation).mock.calls;
      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call[3]?.gateway?.secrets.get('STANDARD_TEST_UPSTREAM_KEY')).toBe(secret);
      const saved = await readFile(out, 'utf8');
      expect(saved).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      const { imageId: _, ...environment } = isolation();
      expect(JSON.parse(saved).runtime.execution).toEqual({ mode: 'docker-gateway', ...environment, gateway: calls[0]![3]!.gateway!.hash });
      expect(result).toMatchObject({ mode: 'docker-gateway', isolation: expect.stringMatching(/only the metered gateway/), publishable: false });
      expect(result.results[0].operationalMetrics.resources.gateway).toEqual({
        measuredTrials: 18, unmeasuredTrials: 0, requests: 36, refused: 18, requestBytes: 180, responseBytes: 360, usage: { tokens: 126 }, usageUnread: 0, complete: true,
      });
      expect(await cli('score', example, out)).toEqual(result);
    } finally {
      delete process.env.STANDARD_TEST_UPSTREAM_KEY;
      await t.cleanup();
    }
  });

  it('refuses a lift between a gateway run and an offline run, and between two gateway configurations', async () => {
    const t = await tempDir('standard-gateway-lift');
    try {
      const plain = await craft(path.join(t.dir, 'plain.json'), { docker: isolation() });
      const one = await craft(path.join(t.dir, 'one.json'), { docker: isolation({ gateway: H1 }), run: { participant: 'two' } });
      const other = await craft(path.join(t.dir, 'other.json'), { docker: isolation({ gateway: H2 }), run: { participant: 'three' } });
      const same = await craft(path.join(t.dir, 'same.json'), { docker: isolation({ gateway: H1 }), run: { participant: 'four' } });
      await expect(cli('lift', example, plain, one)).rejects.toThrow(/execution gateway differs; execution mode differs/);
      await expect(cli('lift', example, one, plain)).rejects.toThrow(/execution mode differs/);
      await expect(cli('lift', example, one, other)).rejects.toThrow(/Runtime mismatch, no Harness Lift: execution gateway differs$/);
      expect((await cli('lift', example, one, same)).harnessLift.difference).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it('keeps an unmeasured meter null in totals and refuses gateway evidence that does not match the mode', async () => {
    const t = await tempDir('standard-gateway-evidence');
    try {
      const unmeasured = await craft(path.join(t.dir, 'null.json'), { docker: isolation({ gateway: H1 }), meter: null });
      expect((await cli('score', example, unmeasured)).results[0].operationalMetrics.resources.gateway)
        .toMatchObject({ measuredTrials: 0, unmeasuredTrials: 18, requests: 0, complete: false, note: '18 trials unmeasured: totals are lower bounds' });
      // Measured trials stay visible beside the unmeasured ones; unread usage makes the sums a lower bound.
      const { suite } = await loadSuite(example);
      let i = 0;
      const mixed = await craft(path.join(t.dir, 'mixed.json'), { docker: isolation({ gateway: H1 }), run: { trials: suite.tasks.flatMap(task => [1, 2, 3].map(repeat =>
        passing(task, repeat, true, i++ === 0 ? null : { ...METER, usageUnread: 1 }))) } });
      expect((await cli('score', example, mixed)).results[0].operationalMetrics.resources.gateway)
        .toMatchObject({ measuredTrials: 17, unmeasuredTrials: 1, requests: 34, usage: { tokens: 119 }, usageUnread: 17, complete: false, note: '1 trials unmeasured: totals are lower bounds' });
      const noReason = await craft(path.join(t.dir, 'reason.json'), { docker: isolation({ gateway: H1 }), run: { trials: suite.tasks.flatMap(task => [1, 2, 3].map(repeat => {
        const trial = passing(task, repeat, true, null);
        delete trial.resources!.gatewayUnmeasured;
        return trial;
      })) } });
      await expect(cli('score', example, noReason)).rejects.toThrow(/gateway measurement reason/);
      const noUnread = await craft(path.join(t.dir, 'unread.json'), { docker: isolation({ gateway: H1 }), meter: { ...METER, usageUnread: undefined as unknown as number } });
      await expect(cli('score', example, noUnread)).rejects.toThrow(/gateway usage/);
      const runtime = { execution: { ...(await runtimeIdentity(isolation({ gateway: H1 }))).execution } };
      await expect(cli('score', example, await craft(path.join(t.dir, 'missing.json'), { docker: isolation(), runtime }))).rejects.toThrow(/does not match runtime mode/);
      const extra = await craft(path.join(t.dir, 'extra.json'), { docker: isolation({ gateway: H1 }), runtime: { execution: (await runtimeIdentity(isolation())).execution } });
      await expect(cli('score', example, extra)).rejects.toThrow(/does not match runtime mode/);
      const bad = await craft(path.join(t.dir, 'bad.json'), { docker: isolation({ gateway: H1 }), meter: { ...METER, requests: -1 } });
      await expect(cli('score', example, bad)).rejects.toThrow(/gateway counts/);
      const badHash = await craft(path.join(t.dir, 'hash.json'), { docker: isolation({ gateway: 'nope' }) });
      await expect(cli('score', example, badHash)).rejects.toThrow(/isolation identity/);
    } finally {
      await t.cleanup();
    }
  });
});
