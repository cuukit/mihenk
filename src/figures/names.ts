/*
 * What an arm is called wherever a person reads it (terminal, HTML, compare),
 * and which arm of a run its tool is measured against. The ids stay the
 * commands', the records' and the JSON's words. This is the only place that
 * turns one into the other.
 */

export const LONCA_ARM = 'lonca';
/** One hand-over and nobody looking. */
export const HANDOVER_ARM = 'claude-code';
/** One session and a person who looks at the app after every turn (docs/vibe-coding.md). */
export const VIBE_ARM = 'claude-code/vibe';

/**
 * The name of an arm in the run that measured it: Lonca's with the version the
 * run recorded, or none where it recorded none (or where several versions
 * share a line). An arm without a name of its own keeps its id.
 */
export function armName(arm: string, versions?: Record<string, string>): string {
  if (arm === LONCA_ARM) return `Lonca${versions?.lonca ? ` ${versions.lonca}` : ''} + Claude`;
  if (arm === VIBE_ARM) return 'Claude vibe coding';
  if (arm === HANDOVER_ARM) return 'Claude, one hand-over';
  return arm;
}

type Measured = { arms: string[]; versions: { arms: Record<string, Record<string, string>> } };

export const nameIn = (meta: Measured, arm: string): string => armName(arm, meta.versions.arms[arm]);

export const armNames = (meta: Measured): Record<string, string> => Object.fromEntries(meta.arms.map((a) => [a, nameIn(meta, a)]));

/**
 * The baseline a run's headline is read against: vibe coding where the run
 * holds that arm, else the one hand-over, which is what every run made before
 * the arm existed was measured against.
 */
export function headlineBaseline(arms: readonly string[]): string {
  return arms.includes(VIBE_ARM) ? VIBE_ARM : HANDOVER_ARM;
}

/** What the one hand-over is for in a run whose headline baseline is vibe coding. */
export const HANDOVER_NOTE = 'handed over once and nobody looking: it separates the harness from the person';
