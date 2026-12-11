import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, protocolHash } from '../../src/runner/protocol.js';
import type { AttemptRecord, RunMeta } from '../../src/runner/types.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const EXAMPLES = path.join(ROOT, 'examples');
export const PATCHES = path.join(ROOT, 'test', 'fixtures', 'patches');
export const SOLUTIONS = (task: string, file: string) => path.join(EXAMPLES, 'tasks', task, 'solutions', file);

export async function tempDir(prefix: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `mihenk-test-${prefix}-`));
  // The dependency cache makes its slots read-only: give them back before removing.
  const cleanup = async () => {
    try {
      execFileSync('chmod', ['-R', 'u+w', dir], { stdio: 'ignore' });
    } catch {
      // already gone
    }
    await rm(dir, { recursive: true, force: true });
  };
  return { dir, cleanup };
}

/** A minimal run.json for figure tests. */
export function fakeMeta(over: Partial<RunMeta> = {}): RunMeta {
  return {
    schema: 1,
    id: 'run-a',
    tier: 'full',
    arms: ['x'],
    models: { name: 'low', hash: 'h-low', setting: { id: 'low', description: 'd', default: { model: 'm', effort: 'low' } } },
    taskset: { version: '1', fingerprint: 'fp-1', tasks: {} },
    options: { repeats: 1, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 },
    versions: { mihenk: '0', node: 'v22', git: 'g', openssl: 'o', arms: {} },
    machine: { platform: 'darwin', release: '', arch: 'arm64', cpu: '', cpus: 1, memoryGb: 1 },
    plan: [],
    startedAt: '2026-12-10T00:00:00Z',
    endedAt: null,
    status: 'finished',
    provenance: { mihenk: { version: '0', sha: 'a'.repeat(40), dirty: false, diffHash: null }, prompts: {}, prices: 'p', infraRule: 'r', infraRuleVersion: 3, protocol: PROTOCOL, protocolHash: protocolHash() },
    ...over,
  };
}

export function fakeRecord(over: Partial<AttemptRecord> & Pick<AttemptRecord, 'task' | 'n' | 'outcome'>): AttemptRecord {
  return {
    schema: 1,
    arm: 'x',
    taskHash: 'h',
    status: 'finished',
    reason: '',
    claim: 'done',
    branch: 'b',
    where: 'clone',
    usage: [],
    costUsd: 0.01,
    turns: 1,
    toolVersion: 't',
    grader: null,
    canaryHits: [],
    infraRetries: 0,
    startedAt: '',
    endedAt: '',
    wallMs: 1000,
    ...over,
  };
}
