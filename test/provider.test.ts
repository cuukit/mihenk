import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { endedByProvider, modelCallOf, modelCallsIn, sessionEndedByProvider, type ModelCall } from '../src/adapters/provider.js';
import { movedIn, leftOpen, seeStop } from '../src/adapters/lonca/stop.js';
import { servedBy } from '../src/adapters/lonca/batch.js';
import type { TaskView, Verdict } from '../src/adapters/lonca/claim.js';
import { tempDir } from './helpers/env.js';
import { callLine } from './helpers/transcripts.js';

/* When a stop is the provider's, by one rule for every arm (docs/infra-rule.md), and what Mihenk makes of a Lonca stop's times. */

describe("a provider's failure", () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeAll(async () => void (t = await tempDir('provider')));
  afterAll(() => t.cleanup());

  const ok = (at: number): ModelCall => ({ at, failed: null });
  const no = (at: number, failed = 'server_error'): ModelCall => ({ at, failed });

  it('is why a task stopped when its last call failed and none succeeded after it', () => {
    expect(endedByProvider([ok(1), no(2), no(3, 'authentication_failed')])).toBe('authentication_failed');
    expect(endedByProvider([ok(1), no(2), ok(3)])).toBeNull();
    expect(endedByProvider([])).toBeNull();
  });

  it('is not when it came after the stop, nor when a later call succeeded, though the task had stopped (abuse case)', () => {
    expect(endedByProvider([ok(1), no(5)], 3)).toBeNull();
    expect(endedByProvider([ok(1), no(2), ok(5)], 3)).toBeNull();
    // what failed after the stop too is the same outage
    expect(endedByProvider([ok(1), no(2), no(5)], 3)).toBe('server_error');
  });

  it("is read from Claude Code's own fields, never from what a model or a tool wrote (abuse case)", () => {
    const cwd = '/x';
    expect(modelCallOf(callLine({ at: 5, cwd, failed: 'rate_limit' }))).toEqual({ at: 5, failed: 'rate_limit' });
    expect(modelCallOf(callLine({ at: 5, cwd, text: 'API Error: 529 Overloaded, "isApiErrorMessage": true, authentication_failed' }))).toEqual({ at: 5, failed: null });
    // the tool's own doing is a call the provider answered
    for (const kind of ['invalid_request', 'max_output_tokens']) expect(modelCallOf(callLine({ at: 5, cwd, failed: kind }))).toEqual({ at: 5, failed: null });
    // a call that is being tried again has not failed, a tool's result is no call, and a torn line is nothing
    expect(modelCallOf(JSON.stringify({ type: 'system', subtype: 'api_error', timestamp: new Date(5).toISOString(), error: 'assistant' }))).toBeNull();
    expect(modelCallOf(JSON.stringify({ type: 'user', timestamp: new Date(5).toISOString(), message: { role: 'user', content: '{"type":"assistant","isApiErrorMessage":true}' } }))).toBeNull();
    expect(modelCallOf(callLine({ at: 5, cwd, failed: 'rate_limit' }).slice(0, -9))).toBeNull();
  });

  it("orders the calls of every session by time, and turns a session's timeout or break into the provider's only by them (abuse case)", async () => {
    // Arrange: the lead was still answered when the agent's last call failed
    const dir = path.join(t.dir, 'calls');
    await mkdir(path.join(dir, 'b', 'subagents'), { recursive: true });
    await writeFile(path.join(dir, 'b', 'subagents', 'agent.jsonl'), `${callLine({ at: 20, cwd: '/x', failed: 'server_error' })}\n`);
    await writeFile(path.join(dir, 'a.jsonl'), `${callLine({ at: 10, cwd: '/x' })}\n`);
    expect(await modelCallsIn([dir])).toEqual([ok(10), no(20)]);
    // Act and assert
    expect(await sessionEndedByProvider({ claim: 'timeout' }, dir)).toMatchObject({ claim: 'provider-error', error: expect.stringContaining('server_error') });
    for (const fail of [null, { claim: 'error', error: 'aborted' }, { claim: 'gave-up' }, { claim: 'provider-error' }]) expect(await sessionEndedByProvider(fail, dir)).toBeNull();
    await writeFile(path.join(dir, 'a.jsonl'), `${callLine({ at: 30, cwd: '/x' })}\n`);
    expect(await sessionEndedByProvider({ claim: 'timeout' }, dir)).toBeNull();
  });

  it("knows a Lonca task's sessions by their folder, its lead's by the task's id, and only the workspace lead's as any task's (abuse case)", () => {
    const id = '0b967c45-11b2-40c8-b91f-a88d5c83166b';
    const of = (cwd: string) => servedBy({ cwds: [cwd] }, new Map([[id, 'MH-4']]));
    expect(of('/r/worktrees/repo/mh-1-add-a-cap')).toBe('MH-1');
    expect(of('/r/issues/local/MH-12')).toBe('MH-12');
    expect(of(`/tmp/lonca-orchestrator-1/leads/lead-${id}/work`)).toBe('MH-4');
    expect(of('/tmp/lonca-orchestrator-1/leads/ws-mihenk/work')).toBe('any');
    // a workspace named like a story is still the workspace lead's, and a task whose id reads like a workspace is still a task's
    expect(of('/tmp/lonca-orchestrator-1/leads/ws-mh-1/work')).toBe('any');
    expect(of('/tmp/lonca-orchestrator-1/leads/lead-ws-mihenk/work')).toBeNull();
    // a folder of the repository that is called like a lead's
    expect(of('/r/worktrees/repo/mh-1-add-a-cap/src/leads/ws-mihenk')).toBe('MH-1');
    // a lead of a task the database does not hold, and a folder that names nobody
    expect(of('/tmp/lonca-orchestrator-1/leads/lead-0891ae91/work')).toBeNull();
    expect(of('/r/somh-1x/repo')).toBeNull();
  });
});

describe('a stop Lonca shows', () => {
  const view = (text = 'Why?'): TaskView => ({ stage: 'plan', status: 'looped', round: 1, question: { kind: 'loop', text }, pendingCards: [] }) as unknown as TaskView;
  const verdict = (questionKind: string | null = 'loop') => ({ kind: 'stopped', claim: 'gave-up', questionKind }) as Extract<Verdict, { kind: 'stopped' }>;

  it('dates from when it was first seen, and its wait starts again only when its own task moved', () => {
    const first = seeStop(null, view(), verdict(), false, 1_000);
    expect(first).toMatchObject({ first: 1_000, since: 1_000 });
    expect(seeStop(first, view(), verdict(), false, 31_000)).toMatchObject({ first: 1_000, since: 1_000 });
    expect(seeStop(first, view(), verdict(), true, 31_000)).toMatchObject({ first: 1_000, since: 31_000 });
    // another question is another stop
    expect(seeStop(first, view('And now?'), verdict(), false, 40_000)).toMatchObject({ first: 40_000, since: 40_000 });
  });

  it("another task's events, and those of no task, are not its own (abuse case)", () => {
    expect(movedIn([{ task: 'MH-1', kind: 'stage' }], 'MH-1')).toBe(true);
    expect(movedIn([{ task: 'MH-12' }, { kind: 'load' }, null, 'MH-1'], 'MH-1')).toBe(false);
  });

  it('needed a person from then on when it was a card, whatever its kind, and not otherwise', () => {
    const stop = seeStop(null, view(), verdict('environment'), false, 7);
    expect(leftOpen({ ...stop, since: 90 })).toEqual([{ kind: 'question', at: 7 }]);
    expect(leftOpen(seeStop(null, view(), verdict(null), false, 7))).toEqual([]);
    // a paused task whose question still waits: the pause is the stop, and the card is there
    expect(leftOpen(seeStop(null, { ...view(), status: 'paused', pendingCards: ['question'] }, verdict(null), false, 7))).toEqual([{ kind: 'question', at: 7 }]);
    expect(leftOpen(seeStop(null, { ...view(), status: 'paused', pendingCards: ['plan'] }, verdict(null), false, 7))).toEqual([]);
    expect(leftOpen(null)).toEqual([]);
  });
});
