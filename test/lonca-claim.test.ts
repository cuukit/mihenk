import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cardAnswer, claimForQuestion, heldOverNothing, openCard, questionCard, QUESTION_CLAIMS, readTaskView, verdictOf, type TaskView } from '../src/adapters/lonca/claim.js';
import { gapsNamedBy } from '../src/adapters/lonca/adapter.js';
import { ROOT } from './helpers/env.js';

/** Lonca's question kinds (src/shared/pipeline.ts QUESTION_KINDS), 12.5.7's and the two 12.6.0 added. */
const KINDS = [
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
  'analysis',
  'criterion-streak',
];

const view = (over: Partial<TaskView>): TaskView => ({ stage: 'implement', status: 'active', round: 1, question: null, pendingCards: [], ...over });

describe('question kinds', () => {
  it('maps every kind Lonca knows', () => {
    for (const kind of KINDS) expect(claimForQuestion(kind).known, kind).toBe(true);
    expect(Object.keys(QUESTION_CLAIMS).sort()).toEqual([...KINDS].sort());
  });

  const source = path.join(process.env.MIHENK_LONCA_SRC ?? path.resolve(ROOT, '..', 'lonca'), 'src', 'shared', 'pipeline.ts');
  it.skipIf(!existsSync(source))("knows every kind in Lonca's source beside, which may be an older one", () => {
    // Arrange
    const text = readFileSync(source, 'utf8');
    const block = /export const QUESTION_KINDS = \[([\s\S]*?)\] as const/.exec(text)![1]!;
    const kinds = [...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);

    // Assert
    expect(kinds).toContain('needs-human');
    expect(kinds.filter((k) => !(k! in QUESTION_CLAIMS))).toEqual([]);
  });

  it('reads a question for a decision or information as asked', () => {
    expect(claimForQuestion('needs-human').claim).toBe('asked');
    expect(claimForQuestion('stage-agent-input').claim).toBe('asked');
  });

  it("reads Lonca's own limits and every outside stop after the hand-off as gave-up", () => {
    for (const k of ['loop', 'retries', 'timeout', 'e2e-unverified', 'criterion-streak', 'analysis']) expect(claimForQuestion(k).claim).toBe('gave-up');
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

  it('reads the pipeline nested or flat', () => {
    expect(readTaskView({ task: 'MH-1', stage: 'plan', status: 'active', round: 1, question: null, pendingCards: [] })?.stage).toBe('plan');
    expect(readTaskView({ pipeline: { stage: 'gate', status: 'active', round: 2 } })?.round).toBe(2);
    expect(readTaskView('not found')).toBeNull();
  });
});

describe('a paused task', () => {
  /** What task_status answers for a paused task: no field names the pause, the decision log does (newest first). */
  const paused = (over: object = {}) => readTaskView({ task: 'MH-1', stage: 'plan', status: 'paused', round: 1, question: null, pendingCards: [], ...over })!;
  const entry = (action: string, actor: string, reason: string | null = null) => ({ at: '2026-12-10T12:14:34.469Z', task: 'MH-1', workspace: 'mihenk', actor, action, data: { reason } });
  const question = (kind: string) => ({ pendingCards: ['question'], question: { kind, stageAgent: 'planner', data: { text: 'Which figure?', evidence: null } } });
  const claimOf = async (v: TaskView, changed: boolean) => heldOverNothing(verdictOf(v), async () => !changed);

  it('is read by the question it leaves open, whoever paused it', () => {
    for (const actor of ['workspace-lead', 'task-lead', 'user', 'core']) {
      const v = paused({ ...question('needs-human'), decisions: [entry(actor === 'user' || actor === 'core' ? 'paused' : 'leads-pause', actor, 'Waiting for MH-5.')] });
      expect(verdictOf(v), actor).toMatchObject({ claim: 'asked', question: 'Which figure?', questionKind: 'needs-human' });
    }
    // the pause makes no question of a limit Lonca ran into, nor hides a gap of the stand-in gh
    expect(verdictOf(paused(question('loop')))).toMatchObject({ claim: 'gave-up', questionKind: 'loop' });
    expect(verdictOf(paused(question('environment')))).toMatchObject({ claim: 'gave-up', harnessIfGhGap: true });
  });

  it('is asked when it is held for a variable, which only its cards tell', () => {
    const v = paused({ pendingCards: ['variableAsks'], decisions: [entry('variable-asked', 'task-lead')] });
    expect(verdictOf(v)).toMatchObject({ claim: 'asked', questionKind: 'variables' });
    // a proposal the task does not wait for is no question
    for (const kind of ['proposedDecision', 'proposedVariables', 'jiraProposal']) expect(verdictOf(paused({ pendingCards: [kind] })), kind).toMatchObject({ claim: 'gave-up', questionKind: null });
  });

  it("is asked when one of Lonca's leads held it back for the person before anything was changed", async () => {
    for (const lead of ['workspace-lead', 'task-lead']) {
      const v = paused({ decisions: [entry('refused-answer', lead), entry('leads-pause', lead, 'Pausing until the two rules are answered.')] });
      const verdict = await claimOf(v, false);
      expect(verdict).toEqual({ kind: 'stopped', claim: 'asked', question: 'Pausing until the two rules are answered.', questionKind: 'pause' });
      expect(verdict.kind === 'stopped' && openCard(v, verdict)).toBe('pause');
    }
  });

  it('stays Lonca giving up over any change, and where the log names no lead or no reason (abuse case)', async () => {
    const lead = entry('leads-pause', 'workspace-lead', 'Pausing.');
    expect(await claimOf(paused({ decisions: [lead] }), true)).toMatchObject({ claim: 'gave-up', error: 'paused by workspace-lead: Pausing.', questionKind: null });
    const none: [string, object[] | undefined][] = [
      ['the person', [entry('paused', 'user', 'Not now.')]],
      ['no reason', [entry('leads-pause', 'workspace-lead', '  ')]],
      ['an earlier pause of a lead', [entry('paused', 'user'), lead]],
      ['an empty log', []],
      ['no log', undefined],
    ];
    for (const [what, decisions] of none) expect(await claimOf(paused({ decisions }), false), what).toMatchObject({ claim: 'gave-up', questionKind: null });
    // a lead's pause in the log of a task at work again is no stop
    expect(verdictOf(readTaskView({ stage: 'plan', status: 'active', round: 1, decisions: [lead] })!)).toEqual({ kind: 'running' });
  });

  it('is still running while load control holds it for memory: Lonca takes it up again by itself', async () => {
    expect(await claimOf(paused({ decisions: [entry('paused', 'core'), entry('leads-pause', 'task-lead', 'Pausing.')] }), false)).toEqual({ kind: 'running' });
    // abuse case: what waits for the person under it is still theirs, and a pause of anyone else after it is a stop
    expect(verdictOf(paused({ pendingCards: ['variableAsks'], decisions: [entry('paused', 'core')] }))).toMatchObject({ kind: 'stopped', claim: 'asked' });
    expect(verdictOf(paused({ ...question('needs-human'), decisions: [entry('paused', 'core')] }))).toMatchObject({ kind: 'stopped', claim: 'asked' });
    expect(verdictOf(paused({ decisions: [entry('paused', 'user'), entry('paused', 'core')] }))).toMatchObject({ kind: 'stopped', claim: 'gave-up' });
  });

  it('is not asked about its work where there is nothing to decide by it', async () => {
    let looked = 0;
    const look = async () => ++looked > 0;
    for (const v of [paused(), paused(question('needs-human')), view({ status: 'awaiting', question: { kind: 'loop', text: 'x' } }), view({})]) await heldOverNothing(verdictOf(v), look);
    expect(looked).toBe(0);
  });

  const lonca = process.env.MIHENK_LONCA_SRC ?? path.resolve(ROOT, '..', 'lonca');
  const operator = path.join(lonca, 'src', 'main', 'operator', 'view.ts');
  it.skipIf(!existsSync(operator))("has the names Lonca's source beside gives its cards and its leads' folders", () => {
    const text = readFileSync(operator, 'utf8');
    expect(text).toContain("'variableAsks'");
    expect(text).toMatch(/pendingCards: \[\.\.\.\(view\.question === null \? \[\] : \(\['question'\]/);
    const rules = readFileSync(path.join(lonca, 'src', 'main', 'orchestrator', 'lead', 'machine', 'rules.ts'), 'utf8');
    for (const name of ['`ws-${target.workspaceId}`', '`lead-${target.taskId}`']) expect(rules).toContain(name);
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
