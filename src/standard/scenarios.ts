import type { Task } from './types.js';

const RESPONSE_LIMIT = 16_384;
export const QUESTION_KEY = /^[a-z0-9][a-z0-9_-]{0,179}$/;

export type ParticipantResponse =
  | { status: 'done'; legacyHelp: number }
  | { status: 'question'; question: string };

/** Accept complete, bounded protocol responses. Counts are derived from the
 * dialogue by the runner. The original zero-help completion is an alias of
 * done; a self-reported help count above zero, or any other document, is a
 * protocol violation. */
export function parseParticipantResponse(stdout: string): ParticipantResponse | undefined {
  if (Buffer.byteLength(stdout) > RESPONSE_LIMIT) return;
  try {
    const result = JSON.parse(stdout);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return;
    const keys = Object.keys(result).sort().join(' ');
    if ((keys === 'status' && result.status === 'done') || (keys === 'help' && result.help === 0)) {
      return { status: 'done', legacyHelp: 0 };
    }
    if (keys === 'question status' && result.status === 'question' && typeof result.question === 'string' && QUESTION_KEY.test(result.question)) {
      return { status: 'question', question: result.question };
    }
  } catch {
    // Malformed JSON has no valid protocol meaning.
  }
}

export type Answer = { kind: 'required' | 'optional'; answer: string };

/** Answers enter a stage (1-based) only through a key the task declares for that stage.
 * Pure lookup: the engine answers each key once per trial and counts the exchange
 * (required: a clarification; optional, which the issue already settles: help). */
export function answerQuestion(task: Task, stage: number, question: string): Answer | undefined {
  const interaction = task.interaction;
  if (interaction?.stage !== stage) return;
  if (Object.hasOwn(interaction.required, question)) return { kind: 'required', answer: interaction.required[question]! };
  if (interaction.optional && Object.hasOwn(interaction.optional, question)) return { kind: 'optional', answer: interaction.optional[question]! };
}
