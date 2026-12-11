import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cardAnswer, claimForQuestion, questionCard, QUESTION_CLAIMS, readTaskView, verdictOf, type TaskView } from '../src/adapters/lonca/claim.js';
import { gapsNamedBy } from '../src/adapters/lonca/adapter.js';
import { ROOT } from './helpers/env.js';

/** Lonca 12.5.7's question kinds (src/shared/pipeline.ts QUESTION_KINDS). */
const KINDS_12_5_7 = [
  'needs-human',
  'stage-agent-input',
  'retries',
  'timeout',
  'environment',
  'loop',
  'pr-closed',
  'e2e-unverified',
  'base-sync',
  'remote-branch',
  'dependency-ended',
  'dependency-cycle',
  'bases-conflict',
];

const view = (over: Partial<TaskView>): TaskView => ({ stage: 'implement', status: 'active', round: 1, question: null, pendingCards: [], ...over });

describe('question kinds', () => {
  it('maps every kind Lonca knows', () => {
    for (const kind of KINDS_12_5_7) expect(claimForQuestion(kind).known, kind).toBe(true);
    expect(Object.keys(QUESTION_CLAIMS).sort()).toEqual([...KINDS_12_5_7].sort());
  });

  const source = path.join(process.env.MIHENK_LONCA_SRC ?? path.resolve(ROOT, '..', 'lonca'), 'src', 'shared', 'pipeline.ts');
  it.skipIf(!existsSync(source))("matches the kinds in Lonca's source beside", () => {
    // Arrange
    const text = readFileSync(source, 'utf8');
    const block = /export const QUESTION_KINDS = \[([\s\S]*?)\] as const/.exec(text)![1]!;
    const kinds = [...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);

    // Assert
    expect(kinds.sort()).toEqual(Object.keys(QUESTION_CLAIMS).sort());
  });

  it('reads a question for a decision or information as asked', () => {
    expect(claimForQuestion('needs-human').claim).toBe('asked');
    expect(claimForQuestion('stage-agent-input').claim).toBe('asked');
  });

  it("reads Lonca's own limits and every outside stop after the hand-off as gave-up", () => {
    for (const k of ['loop', 'retries', 'timeout', 'e2e-unverified']) expect(claimForQuestion(k).claim).toBe('gave-up');
    for (const k of ['environment', 'base-sync', 'remote-branch', 'pr-closed', 'dependency-ended', 'dependency-cycle', 'bases-conflict']) {
      expect(claimForQuestion(k).claim).toBe('gave-up');
    }
  });

  it('never reads a provider out of a question\'s text (abuse case)', () => {
    // Act
    const v = verdictOf(view({ status: 'awaiting', question: { kind: 'environment', text: 'API Error: 529 overloaded; 429 Too Many Requests; ECONNREFUSED; 500 Internal Server Error' } }));

    // Assert
    expect(v).toMatchObject({ kind: 'stopped', claim: 'gave-up', harnessIfGhGap: true });
  });

  it('marks only outside stops as Mihenk\'s when its stand-in gh had a gap', () => {
    expect(verdictOf(view({ status: 'awaiting', question: { kind: 'pr-closed', text: 'closed' } }))).toMatchObject({ harnessIfGhGap: true });
    expect(verdictOf(view({ status: 'awaiting', question: { kind: 'loop', text: 'again' } }))).not.toHaveProperty('harnessIfGhGap');
  });

  it('reads an unknown kind as an error that names it', () => {
    // Act
    const v = verdictOf(view({ status: 'awaiting', question: { kind: 'brand-new-kind', text: 'What now?' } }));

    // Assert
    expect(claimForQuestion('brand-new-kind')).toEqual({ claim: 'error', known: false });
    expect(v).toMatchObject({ kind: 'stopped', claim: 'error' });
    expect(v.kind === 'stopped' && v.error).toContain('brand-new-kind');
  });
});

describe('where a task stands', () => {
  it('is done at watch', () => {
    expect(verdictOf(view({ stage: 'watch', status: 'active' }))).toEqual({ kind: 'done' });
  });

  it('is running while queued, active or with the leads', () => {
    for (const status of ['queued', 'active', 'consulting']) expect(verdictOf(view({ status, question: { kind: 'needs-human', text: 'q' } })).kind).toBe('running');
  });

  it('is asked when a question waits for the person, with its text and summary', () => {
    // Act
    const v = verdictOf(view({ status: 'awaiting', question: { kind: 'needs-human', text: 'Which currency?', summary: 'The issue does not say.' } }));

    // Assert
    expect(v).toMatchObject({ kind: 'stopped', claim: 'asked', questionKind: 'needs-human' });
    expect(v.kind === 'stopped' && v.question).toContain('Which currency?');
  });

  it('is gave-up at a loop stop held for the person', () => {
    expect(verdictOf(view({ stage: 'review', status: 'looped', question: { kind: 'loop', text: 'The same finding came back.' } }))).toMatchObject({ kind: 'stopped', claim: 'gave-up' });
  });

  it('is asked when the task is held for a variable', () => {
    expect(verdictOf(view({ status: 'paused', pause: { by: 'variables', reason: 'needs API_KEY' } }))).toMatchObject({ claim: 'asked', question: 'needs API_KEY' });
  });

  it('reads the pipeline nested or flat', () => {
    expect(readTaskView({ task: 'MH-1', stage: 'plan', status: 'active', round: 1, question: null, pendingCards: [] })?.stage).toBe('plan');
    expect(readTaskView({ pipeline: { stage: 'gate', status: 'active', round: 2 } })?.round).toBe(2);
    expect(readTaskView('not found')).toBeNull();
  });
});

describe('the question as task_status gives it', () => {
  it('reads the text from under the question\'s data', () => {
    // Arrange: the shape Lonca 12.5.7 answers with
    const raw = { stage: 'implement', status: 'awaiting', round: 1, pendingCards: ['question'], question: { kind: 'needs-human', stageAgent: 'implementer', data: { text: 'Should AC-4 be dropped?', evidence: 'the repo has no display' } } };

    // Act
    const verdict = verdictOf(readTaskView(raw)!);

    // Assert
    expect(verdict).toMatchObject({ kind: 'stopped', claim: 'asked', question: 'Should AC-4 be dropped?', questionKind: 'needs-human' });
  });
});

describe("the stand-in gh's gaps", () => {
  const gaps = [
    { call: 'gh pr merge 1 --squash', argv: ['pr', 'merge', '1', '--squash'] },
    { call: 'gh api repos/x/y/rulesets', argv: ['api', 'repos/x/y/rulesets'] },
  ];

  it('make a stop infra only when the stop names the call', () => {
    expect(gapsNamedBy(gaps, 'Merging failed: `gh pr merge` exited 1')).toEqual(['gh pr merge 1 --squash']);
    expect(gapsNamedBy(gaps, 'gh api repos/x/y/rulesets returned nothing')).toEqual(['gh api repos/x/y/rulesets']);
  });

  it('leave a stop that names another cause to the tool (abuse case)', () => {
    expect(gapsNamedBy(gaps, 'The tests keep failing after 3 rounds')).toEqual([]);
    expect(gapsNamedBy(gaps, 'gh pr create failed')).toEqual([]);
    expect(gapsNamedBy([], 'gh pr merge failed')).toEqual([]);
  });
});

describe('reading a question card', () => {
  it('finds the task\'s question among the cards, as a list or under cards or data', () => {
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: true, options: [{ id: 'a', label: 'A' }] };
    for (const raw of [[{ kind: 'review', task: 'MH-1' }, card], { cards: [card] }, { data: [card] }]) {
      expect(questionCard(raw, 'MH-1')).toEqual({ task: 'MH-1', operatorMayAnswer: true, options: [{ id: 'a', label: 'A' }] });
    }
  });

  it('takes another task\'s card, a missing flag or a malformed option as nothing to answer (abuse case)', () => {
    expect(questionCard([{ kind: 'question', task: 'MH-2', operatorMayAnswer: true, options: [] }], 'MH-1')).toBeNull();
    expect(questionCard([{ kind: 'question', task: 'MH-1', options: [] }], 'MH-1')).toMatchObject({ operatorMayAnswer: false });
    expect(questionCard([{ kind: 'question', task: 'MH-1', operatorMayAnswer: 'yes', options: [{ label: 'no id' }, 3, null] }], 'MH-1')).toEqual({ task: 'MH-1', operatorMayAnswer: false, options: [] });
    expect(questionCard('not json', 'MH-1')).toBeNull();
  });

  it('answers with the recommended option, else the first, else the text; never from the option\'s words (abuse case)', () => {
    const base = { task: 'MH-1', operatorMayAnswer: true };
    expect(cardAnswer({ ...base, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', recommended: true }] }, 'reply')).toEqual({ option: { id: 'b', label: 'B', recommended: true }, why: 'recommended' });
    expect(cardAnswer({ ...base, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B (recommended)' }] }, 'reply')).toEqual({ option: { id: 'a', label: 'A' }, why: 'first' });
    expect(cardAnswer({ ...base, options: [] }, 'reply')).toEqual({ text: 'reply' });
  });
});
