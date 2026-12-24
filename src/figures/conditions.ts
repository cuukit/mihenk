import type { AttemptRecord, RunMeta } from '../runner/types.js';
import { counted } from './counted.js';
import { rolesAboveCeiling, rolesDiffer } from '../models/settings.js';

/** The comparison unit is the entire product. Keep the audit independent of arm names. */
export type Conditions = {
  warnings: string[];
  blockers: string[];
  overCap: { a: number; b: number } | null;
};

const policies = {
  permissions: 'Permissions',
  delivery: 'Delivery requirement',
  providerErrors: 'Provider error classification',
  capEnforcement: 'USD cap enforcement',
};

export function conditions(meta: RunMeta, records: AttemptRecord[], a: string, b: string, scoring: (id: string) => boolean): Conditions {
  const rows = records.filter(r => (r.arm === a || r.arm === b) && scoring(r.task) && counted(r));
  const warnings: string[] = [];
  const blockers: string[] = [];
  const setting = meta.models.setting;
  const above = rolesAboveCeiling(setting);
  if (above.length) {
    blockers.push(`A role runs on a stronger model or a higher effort than the default: ${above.join(', ')}.`);
  } else if (rolesDiffer(setting)) {
    warnings.push('Some roles run on a smaller model or a lower effort than the default, and none on more. An arm without roles runs everything on the default.');
  }
  const declared = new Set([setting.default.model, ...Object.values(setting.roles ?? {}).map(c => c.model)]);
  if (rows.some(r => r.usage.some(u => !declared.has(u.model)))) {
    blockers.push('Recorded usage includes a model ID outside the declared setting. Check aliases and auxiliary calls.');
  }
  if (rows.some(r => r.taskHash !== meta.taskset.tasks[r.task]?.hash)) blockers.push('An attempt used a different task revision.');
  const unknown = rows.length === 0 || rows.some(r => !r.usage.length || r.costUsd === null || !Number.isFinite(r.costUsd) || r.costUsd < 0);
  if (unknown) warnings.push('Usage or pricing is missing. Spending cannot be verified.');
  const profile = (r: AttemptRecord) => (r.details?.profile as {hash?: string} | undefined)?.hash;
  if (rows.some(r => !profile(r))) warnings.push('Profile fingerprints are missing.');
  const versionA = meta.versions.arms[a]?.claude;
  const versionB = meta.versions.arms[b]?.claude;
  if (versionA && versionB && versionA !== versionB) blockers.push('Claude CLI versions differ.');
  if (meta.options.sharedBudgetUsd !== undefined && unknown) blockers.push('Shared budget compliance cannot be verified.');
  const source = rows.map(r => r.details?.usageSource);
  if (source.some(s => typeof s !== 'string' || !s.startsWith('transcripts:'))) {
    warnings.push('Common transcript accounting could not be verified.');
  }
  const sandbox = rows.map(r => (r.details?.sandbox as {kind?: string} | undefined)?.kind);
  if (sandbox.some(k => k !== 'sandbox-exec') || rows.some(r => r.details?.sandboxUntested)) {
    warnings.push('Read isolation is missing, untested or unverified on at least one attempt.');
  }
  if (rows.some(r => r.outcome === 'leak')) warnings.push('A leak was detected and counted as failure.');
  const cap = (r: AttemptRecord) => Math.min(meta.options.sharedBudgetUsd ?? Infinity, meta.taskset.tasks[r.task]!.budget.usd ?? Infinity);
  const matched = meta.budget?.match?.arms.some(x => x === a || x === b);
  const mismatch = rows.some(r => (r.budgetUsd ?? Infinity) !== cap(r));
  if (!matched && mismatch) blockers.push('The recorded USD limit differs from the planned task limit.');
  const capped = !matched && !mismatch && rows.length > 0 && rows.every(r => Number.isFinite(cap(r)));
  if (!capped) warnings.push('No verified common USD limit across all tasks.');
  const over = (arm: string) => rows.filter(r => r.arm === arm && r.costUsd! > cap(r)).length;
  const overCap = capped && !unknown ? { a: over(a), b: over(b) } : null;
  if (overCap && overCap.a + overCap.b) warnings.push('Recorded spending exceeded a cap. Read the within-budget result alongside task success.');
  if (meta.options.sharedBudgetUsd !== undefined && overCap && overCap.a + overCap.b) {
    blockers.push('At least one attempt exceeded the shared spending limit.');
  }
  // help one side had and the other had not: said with the pair, whatever the arms are called
  const looked = [a, b].map(arm => rows.some(r => r.arm === arm && r.person && r.person.at !== 'cards'));
  if (looked[0] !== looked[1]) warnings.push(`Only ${looked[0] ? 'A' : 'B'} had a person who looked at the app and wrote to the agent. Read person effort beside the difference.`);
  const played = [a, b].map(arm => rows.some(r => r.arm === arm && r.person));
  if (played[0] !== played[1] && looked[0] === looked[1]) warnings.push(`Only ${played[0] ? 'A' : 'B'} had its questions answered by a played person, in their own words; the other got the fixed standing reply (docs/protocol.md).`);
  const missing: string[] = [];
  for (const [key, title] of Object.entries(policies)) {
    if (key === 'capEnforcement' && !rows.some(r => r.budgetUsd !== undefined)) continue;
    const values = (arm: string) => new Set(rows.filter(r => r.arm === arm).map(r => (r.details?.conditions as Record<string, string> | undefined)?.[key]));
    const left = values(a), right = values(b);
    if (!left.size || !right.size || left.has(undefined) || right.has(undefined)) missing.push(title);
    else if (new Set([...left, ...right]).size > 1) warnings.push(`${title} differs (A = ${[...left].sort().join(', ')}, B = ${[...right].sort().join(', ')}).`);
  }
  if (missing.length) warnings.push(`Unreported conditions include ${missing.join(', ')}.`);
  return { warnings, blockers, overCap };
}
