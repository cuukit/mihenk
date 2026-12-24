import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { exec } from '../../util/exec.js';
import { exists } from '../../util/fs.js';

/*
 * Lonca's own view of an attempt, from a copy of its lonca.db (with the WAL):
 * the stage agents' runs and what Lonca recorded they cost, the rounds, and
 * the leads' actions. Read with the system's sqlite3, on the copy, never on
 * the live file.
 */

export async function copyDb(dbFile: string, dest: string): Promise<string | null> {
  if (!exists(dbFile)) return null;
  for (const ext of ['', '-wal', '-shm']) if (exists(`${dbFile}${ext}`)) await copyFile(`${dbFile}${ext}`, `${dest}${ext}`);
  return dest;
}

async function query<T>(db: string, sql: string): Promise<T[]> {
  // The copy is ours: not opened read-only, so SQLite may replay the copied WAL into it.
  const r = await exec(['sqlite3', '-json', db, sql], { cwd: path.dirname(db), timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`sqlite3: ${r.stderr.trim() || r.code}`);
  const text = r.stdout.trim();
  return text ? (JSON.parse(text) as T[]) : [];
}

/** Which issue each of Lonca's tasks is, by the task's id: a task lead's folder is named after the id alone. */
export async function storiesById(db: string): Promise<Map<string, string>> {
  const rows = await query<{ id: string; issue_key: string | null }>(db, 'SELECT id, issue_key FROM task');
  return new Map(rows.flatMap((r) => (r.issue_key ? [[r.id, r.issue_key.toUpperCase()] as const] : [])));
}

export type LoncaRun = { stage: string; round: number; model: string; kind: string; outcome: string | null; costUsd: number | null; tokens: Record<string, number> | null; effort: string | null };

export type LoncaView = {
  task: { branch: string | null; worktree: string | null } | null;
  pipeline: { stage: string; status: string; round: number; leads: { actions: number; consults: number } | null; loopRounds: unknown; runs: number | null; prUrl: string | null } | null;
  runs: LoncaRun[];
  costUsd: number;
  costByStage: Record<string, number>;
  models: string[];
  events: { actor: string; action: string; count: number }[];
  leadEvents: number;
};

export async function readLoncaView(db: string): Promise<LoncaView> {
  const tasks = await query<{ branch: string | null; wt_branch: string | null; wt_path: string | null }>(
    db,
    'SELECT t.branch AS branch, w.branch AS wt_branch, w.path AS wt_path FROM task t LEFT JOIN worktree w ON w.task_id = t.id ORDER BY t.created_at LIMIT 1',
  );
  const pipes = await query<{ stage: string; status: string; round: number; counters: string }>(db, 'SELECT stage, status, round, counters FROM pipeline LIMIT 1');
  const rows = await query<{ stage_agent: string; round: number; model: string; kind: string; outcome: string | null; telemetry: string | null }>(
    db,
    'SELECT stage_agent, round, model, kind, outcome, telemetry FROM pipeline_run ORDER BY started_at',
  );
  const events = await query<{ actor: string; action: string; count: number }>(db, 'SELECT actor, action, count(*) AS count FROM pipeline_event GROUP BY actor, action ORDER BY actor, action');
  const runs: LoncaRun[] = rows.map((r) => {
    let t: { effort?: string; cost?: { costUsd?: number; tokens?: Record<string, number> } } | null = null;
    try {
      t = r.telemetry ? JSON.parse(r.telemetry) : null;
    } catch {
      t = null;
    }
    return {
      stage: r.stage_agent,
      round: r.round,
      model: r.model,
      kind: r.kind,
      outcome: r.outcome,
      costUsd: typeof t?.cost?.costUsd === 'number' ? t.cost.costUsd : null,
      tokens: t?.cost?.tokens ?? null,
      effort: t?.effort ?? null,
    };
  });
  const costByStage: Record<string, number> = {};
  for (const r of runs) costByStage[r.stage] = (costByStage[r.stage] ?? 0) + (r.costUsd ?? 0);
  const p = pipes[0];
  let counters: Record<string, unknown> = {};
  try {
    counters = p ? (JSON.parse(p.counters) as Record<string, unknown>) : {};
  } catch {
    counters = {};
  }
  const t = tasks[0];
  return {
    task: t ? { branch: t.wt_branch ?? t.branch, worktree: t.wt_path } : null,
    pipeline: p
      ? {
          stage: p.stage,
          status: p.status,
          round: p.round,
          leads: (counters.leads as { actions: number; consults: number } | undefined) ?? null,
          loopRounds: counters.loopRounds ?? null,
          runs: typeof counters.runs === 'number' ? counters.runs : null,
          prUrl: typeof counters.prUrl === 'string' ? counters.prUrl : null,
        }
      : null,
    runs,
    costUsd: runs.reduce((s, r) => s + (r.costUsd ?? 0), 0),
    costByStage,
    models: [...new Set(runs.map((r) => r.model))].sort(),
    events,
    leadEvents: events.filter((e) => e.actor === 'task-lead' || e.actor === 'workspace-lead').reduce((s, e) => s + e.count, 0),
  };
}
