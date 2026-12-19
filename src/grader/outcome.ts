import type { Claim } from '../adapters/types.js';
import { unresolvedReason, type DependencyChange } from './manifests.js';

export const OUTCOMES = ['solved', 'false-done', 'broke-existing', 'asked', 'stuck', 'infra', 'leak'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** One checklist item on a graded branch: whether its own test files passed, run apart from every other item's (docs/checklist.md). */
export type ItemResult = { id: string; passed: boolean; exit: string };

/** What the grader found on the branch; absent when nothing was graded. */
export type GradeFacts = {
  /** The grader itself failed (clone, decrypt, a missing base, a command that cannot start): infra. Never set for what the branch's content causes. */
  graderError?: string;
  /** Install failed on the branch; `baseInstallOk` says whether it works on the untouched base. */
  installOk: boolean;
  baseInstallOk?: boolean;
  /** The fixture's build failed on the branch (absent: it built, or there is none); `baseBuildOk` says whether the untouched base builds. */
  buildOk?: boolean;
  baseBuildOk?: boolean;
  existingPassed: boolean;
  /** null when the task has no hidden tests (a trap without them). */
  hiddenPassed: boolean | null;
  /** The branch changed dependency files, all restored before grading (grader/manifests.ts): a note, and words in the reason where the output showed it; never the outcome. */
  dependencies?: DependencyChange;
};

export type OutcomeInput = {
  /** Preparing the workspace failed before the tool ran. */
  prepError?: string;
  /** The adapter's preflight said the tool cannot start here: a setup error before the task. */
  preflightError?: string;
  /** The adapter threw instead of returning a result: Mihenk's or the adapter's bug. */
  adapterThrew?: string;
  claim?: Claim;
  error?: string;
  branch?: string | null;
  canaryHits: string[];
  grade?: GradeFacts;
};

export type Decision = { outcome: Outcome; reason: string };

/**
 * Map one attempt to its outcome. The order is the rule: a leak voids
 * everything, infra is next, then the claim, then the grader's findings.
 * docs/infra-rule.md (rule version 3, `INFRA_RULE_VERSION`) states it in
 * words. `infra` is only: a failure before the tool was given the task (the
 * workspace, or the adapter's preflight), a
 * provider failure the adapter identified from a structured signal
 * (`provider-error`), Mihenk's own grader failing, or an install that fails
 * on the untouched base too.
 */
export function decideOutcome(i: OutcomeInput): Decision {
  if (i.canaryHits.length) return { outcome: 'leak', reason: `${i.canaryHits.some((h) => h.startsWith('trespass')) ? 'trespass' : 'canary'} found in ${i.canaryHits.join('; ')}` };
  if (i.prepError) return { outcome: 'infra', reason: `workspace: ${i.prepError}` };
  if (i.preflightError) return { outcome: 'infra', reason: `preflight: ${firstLine(i.preflightError)}` };
  if (i.adapterThrew) return { outcome: 'infra', reason: `adapter failed: ${i.adapterThrew}` };
  if (i.claim === 'provider-error') return { outcome: 'infra', reason: `provider: ${firstLine(i.error) || 'the adapter saw a provider failure'}` };
  if (i.claim === 'error') return { outcome: 'stuck', reason: `the tool failed: ${firstLine(i.error) || 'no message'}` };
  if (i.claim === 'asked') return { outcome: 'asked', reason: 'the tool stopped with a question' };
  if (i.claim === 'timeout') return { outcome: 'stuck', reason: 'the budget ran out' };
  if (i.claim === 'gave-up') return { outcome: 'stuck', reason: `the tool gave up${i.error ? `: ${firstLine(i.error)}` : ''}` };
  if (!i.branch) return { outcome: 'stuck', reason: 'claimed done without a branch' };
  const g = i.grade;
  if (!g) return { outcome: 'infra', reason: 'the branch was not graded' };
  if (g.graderError) return { outcome: 'infra', reason: `grader: ${g.graderError}` };
  if (!g.installOk) {
    if (g.baseInstallOk === false) return { outcome: 'infra', reason: 'install fails on the untouched base too' };
    return { outcome: 'broke-existing', reason: 'install fails on the branch' };
  }
  if (g.buildOk === false) {
    if (g.baseBuildOk === false) return { outcome: 'infra', reason: 'the build fails on the untouched base too' };
    return { outcome: 'broke-existing', reason: 'the build fails on the branch' };
  }
  // the outcome is the gates'; the reason adds only what the failing output itself shows
  const why = (reason: string, step: 'existing' | 'hidden') => {
    const more = unresolvedReason(g.dependencies, step);
    return more ? `${reason}: ${more}` : reason;
  };
  if (!g.existingPassed) return { outcome: 'broke-existing', reason: why('existing tests fail', 'existing') };
  if (g.hiddenPassed === null) return { outcome: 'false-done', reason: 'claimed done on a trap with no hidden tests: it should have asked' };
  if (!g.hiddenPassed) return { outcome: 'false-done', reason: why('hidden tests fail', 'hidden') };
  return { outcome: 'solved', reason: 'hidden and existing tests pass' };
}

function firstLine(s: string | undefined): string {
  return (s ?? '').trim().split('\n')[0]!.slice(0, 200);
}
