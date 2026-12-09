import type { Claim } from '../types.js';

/*
 * What a Lonca stop means for Mihenk. Lonca's question kinds are listed in
 * its src/shared/pipeline.ts (QUESTION_KINDS); docs/adapters/lonca.md keeps
 * the same table. A kind missing here falls to `error`, so a new kind in a
 * release is visible rather than silently counted as a stop of the tool.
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
  // Outside the code: the machine, git, the remote, GitHub. Error, for the infra rule to judge by its text.
  environment: 'error',
  'base-sync': 'error',
  'remote-branch': 'error',
  'pr-closed': 'error',
  // Dependencies between tasks: an attempt has one task, so these are the harness's fault.
  'dependency-ended': 'error',
  'dependency-cycle': 'error',
  'bases-conflict': 'error',
};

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
  | { kind: 'stopped'; claim: Claim; question?: string; error?: string; questionKind: string | null };

/** Statuses in which Lonca, or its leads, are still at work. */
const WORKING = new Set(['queued', 'active', 'consulting']);

/**
 * Where a task stands, from one task_status answer. `watch` (the PR is open)
 * and `done` are done. A question waiting for the person (`awaiting`, a loop
 * stop held for them in `looped`) or a pause is a stop. While the leads are
 * consulting, the task is still running: they settle what they can first.
 */
export function verdictOf(view: TaskView): Verdict {
  if (view.stage === 'watch' || view.stage === 'done') return { kind: 'done' };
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
  return { kind: 'stopped', claim, error: `${kind}: ${text}${evidence}`, questionKind: kind };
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
