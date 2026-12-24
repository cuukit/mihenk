import type { Claim } from '../types.js';

/*
 * What a Lonca stop means for Mihenk. Lonca's question kinds are listed in
 * its src/shared/pipeline.ts (QUESTION_KINDS); docs/adapters/lonca.md keeps
 * the same table with the reasons. After the hand-off every stop is the
 * tool's (`asked`, or `gave-up` with Lonca's own words kept): its question
 * text can carry what a tool, a test or a dev server wrote, so it is never
 * read for a cause. Two things take a stop from the tool, both read from
 * records: the task's last model call failed at the provider (the adapters
 * read it from the transcripts, ../provider.ts), and a stop about the outside
 * (`environment`, `pr-closed`) that names a call Mihenk's stand-in gh has no
 * fake for (gh-calls.jsonl `unknown`).
 * A kind missing here falls to `error` naming it, so a new kind in a release
 * is visible.
 */
export const QUESTION_CLAIMS: Record<string, Claim> = {
  // The pipeline asks the person to decide or to supply something.
  'needs-human': 'asked',
  'stage-agent-input': 'asked',
  // Lonca's own limits ran out: the tool stopped without finishing.
  retries: 'gave-up',
  timeout: 'gave-up',
  loop: 'gave-up',
  'e2e-unverified': 'gave-up',
  // Outside the code. Mihenk's setup is a fresh clone, a fresh bare remote and a stand-in gh; none of these
  // questions arises from it except through a gh gap (see above).
  environment: 'gave-up',
  'base-sync': 'gave-up',
  'remote-branch': 'gave-up',
  'pr-closed': 'gave-up',
  // Dependencies between tasks: an attempt hands off one task, so only Lonca itself can have made one.
  'dependency-ended': 'gave-up',
  'dependency-cycle': 'gave-up',
  'bases-conflict': 'gave-up',
};

/** Kinds whose stop is Mihenk's when Lonca hit a gap in the stand-in gh. */
export const GH_GAP_KINDS = new Set(['environment', 'pr-closed']);

export function claimForQuestion(kind: string | null | undefined): { claim: Claim; known: boolean } {
  const claim = kind ? QUESTION_CLAIMS[kind] : undefined;
  return claim ? { claim, known: true } : { claim: 'error', known: false };
}

/** The slice of Lonca's task_status the adapter reads. */
export type TaskView = {
  stage: string | null;
  substage?: string | null;
  status: string | null;
  round: number | null;
  question: { kind?: string; text?: string; summary?: string; evidence?: string | null } | null;
  pause?: { by?: string; reason?: string } | null;
  pendingCards: unknown[];
};

export type Verdict =
  | { kind: 'running' }
  | { kind: 'done' }
  | { kind: 'stopped'; claim: Claim; question?: string; error?: string; questionKind: string | null; harnessIfGhGap?: boolean };

/** Statuses in which Lonca, or its leads, are still at work. */
const WORKING = new Set(['queued', 'active', 'consulting']);

/**
 * Where a task stands, from one task_status answer. `watch` (the PR is open)
 * and `done` are done. A question waiting for the person (`awaiting`, a loop
 * stop held for them in `looped`) or a pause is a stop. While the leads are
 * consulting, the task is still running: they settle what they can first.
 *
 * In a merge batch an open PR is not delivery (`openPrIsDone: false`): Lonca
 * goes on working in `watch` (a rebase on a conflict), and can stop there on
 * a question like in any other stage, so a `watch` task is read by its status.
 */
export function verdictOf(view: TaskView, opts: { openPrIsDone?: boolean } = {}): Verdict {
  if (view.stage === 'done') return { kind: 'done' };
  if (view.stage === 'watch') {
    if (opts.openPrIsDone !== false) return { kind: 'done' };
    // a watch that Lonca itself calls done is still the world's to merge
    if (view.status === 'done') return { kind: 'running' };
  }
  if (view.status === null || WORKING.has(view.status)) return { kind: 'running' };
  if (view.status === 'done') return { kind: 'stopped', claim: 'gave-up', error: `the task ended at ${view.stage} without a PR`, questionKind: null };
  if (view.status === 'paused') {
    // A lead asking the person for a variable's value holds the task for it: a question for information.
    if (view.pause?.by === 'variables') return { kind: 'stopped', claim: 'asked', question: view.pause.reason ?? 'Lonca waits for a variable from the person', questionKind: 'variables' };
    return { kind: 'stopped', claim: 'gave-up', error: `paused${view.pause?.by ? ` by ${view.pause.by}` : ''}: ${view.pause?.reason ?? ''}`.trim(), questionKind: null };
  }
  const q = view.question;
  const kind = q?.kind ?? null;
  const { claim, known } = claimForQuestion(kind);
  const text = [q?.summary, q?.text].filter(Boolean).join('\n\n') || `Lonca stopped at ${view.stage}/${view.status}`;
  const evidence = q?.evidence ? `\n\n${q.evidence}` : '';
  if (!known) return { kind: 'stopped', claim, error: `unknown Lonca question kind "${kind ?? 'none'}" at ${view.stage}/${view.status}: ${text}${evidence}`, questionKind: kind };
  if (claim === 'asked') return { kind: 'stopped', claim, question: text, questionKind: kind };
  return { kind: 'stopped', claim, error: `${kind}: ${text}${evidence}`, questionKind: kind, ...(GH_GAP_KINDS.has(kind ?? '') ? { harnessIfGhGap: true } : {}) };
}

/**
 * The kind of the card a stop left for the person, or null: the question the
 * stop is about, or one Lonca still shows beside a pause. A paused task whose
 * question waits is `gave-up` like any pause, and needs a person all the same.
 */
export function openCard(view: TaskView, verdict: Extract<Verdict, { kind: 'stopped' }>): string | null {
  return verdict.questionKind ?? (view.pendingCards.includes('question') ? (view.question?.kind ?? 'question') : null);
}

/** Reads task_status's answer, which nests the pipeline under `data` in some releases. */
export function readTaskView(raw: unknown): TaskView | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const p = (o.pipeline && typeof o.pipeline === 'object' ? o.pipeline : o) as Record<string, unknown>;
  if (typeof p.stage !== 'string' && typeof p.status !== 'string') return null;
  const q = (p.question ?? o.question ?? null) as (Record<string, unknown> & { data?: Record<string, unknown> }) | null;
  // task_status puts the question's words under `data` ({ kind, stageAgent, data: { text, evidence } }).
  const question = q && typeof q === 'object' ? ({ ...(q.data && typeof q.data === 'object' ? q.data : {}), kind: q.kind } as TaskView['question']) : null;
  return {
    stage: typeof p.stage === 'string' ? p.stage : null,
    substage: typeof p.substage === 'string' ? p.substage : null,
    status: typeof p.status === 'string' ? p.status : null,
    round: typeof p.round === 'number' ? p.round : null,
    question,
    pause: (p.pause ?? null) as TaskView['pause'],
    pendingCards: Array.isArray(p.pendingCards) ? p.pendingCards : [],
  };
}

/** An option of a Lonca question card. Today's Lonca gives `{ id, label }` (src/main/operator/view.ts answerOptions); `recommended` is read only if a release adds it. */
export type CardOption = { id: string; label: string; recommended?: boolean };
export type QuestionCard = { task: string; operatorMayAnswer: boolean; options: CardOption[] };

/**
 * The task's open question as list_cards shows it, or null. Read defensively:
 * the cards come as a list, or under `cards` or `data`.
 */
export function questionCard(raw: unknown, task: string): QuestionCard | null {
  const o = raw as Record<string, unknown> | null;
  const list = Array.isArray(raw) ? raw : Array.isArray(o?.cards) ? o.cards : Array.isArray(o?.data) ? o.data : [];
  for (const c of list as Record<string, unknown>[]) {
    if (!c || typeof c !== 'object' || c.kind !== 'question' || c.task !== task) continue;
    const options = (Array.isArray(c.options) ? c.options : [])
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string')
      .map((x) => ({ id: x.id as string, label: typeof x.label === 'string' ? x.label : (x.id as string), ...(x.recommended === true ? { recommended: true } : {}) }));
    return { task, operatorMayAnswer: c.operatorMayAnswer === true, options };
  }
  return null;
}

/**
 * The standing reply in the card's own terms (docs/protocol.md): the option
 * the card marks as recommended in a structured field, else its first option;
 * on a card without options, the reply text. Prose is never read for a
 * recommendation.
 */
export function cardAnswer(card: QuestionCard, text: string): { option: CardOption; why: 'recommended' | 'first' } | { text: string } {
  if (!card.options.length) return { text };
  const rec = card.options.find((x) => x.recommended === true);
  return rec ? { option: rec, why: 'recommended' } : { option: card.options[0]!, why: 'first' };
}
