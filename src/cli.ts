#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { armProblem, batchArmProblem, makeAdapters, makeBatchAdapters } from './adapters/registry.js';
import { historyFigures } from './figures/history.js';
import { mergeBatchFigures } from './figures/merge-batch.js';
import { loadMergeBatchRecords, MergeBatchRefused, planMergeBatch, runMergeBatchBenchmark } from './merge/run.js';
import { validateMergeBatch } from './merge/validate.js';
import { renderMergeBatch, renderMergeBatchHtml, renderMergeValidation } from './report/merge-batch.js';
import { compareRuns, declaredMargin, runFigures } from './figures/index.js';
import { renderComparisonHtml, renderRunHtml } from './report/html/index.js';
import { loadPrices } from './models/prices.js';
import { loadModelSetting } from './models/settings.js';
import { renderComparison, renderRun, renderValidation } from './report/terminal.js';
import { changedResults, regradeDeliveries } from './merge/regrade.js';
import { regradeRun } from './regrade.js';
import { parseMatchBudget } from './runner/budget.js';
import { assertResumable, mihenkBuild, runBenchmark } from './runner/run.js';
import { loadGraderTails, loadRun, loadRuns } from './runner/store.js';
import { TIERS, type Tier } from './runner/types.js';
import { TaskFormatError } from './tasks/check.js';
import { loadTaskRepo } from './tasks/loader.js';
import { sealTask, stampSolutionCanary, unsealTask } from './tasks/seal.js';
import { SETS, type TaskRepo, type TaskSet } from './tasks/types.js';
import { pruneSelection } from './runner/plan.js';
import { fetchAll, setSourceOptions } from './workspace/source.js';
import { detectColor, painter } from './ui/ansi.js';
import { LiveView, PlainView } from './ui/live.js';
import { terminalWidth } from './ui/wrap.js';
import { validateTask } from './validate.js';
import { DEFAULT_MIN_FREE_GB } from './util/disk.js';
import { pruneSlots, shareSlots, trustCheckedSlots } from './workspace/deps.js';

const USAGE = `mihenk: a benchmark for AI coding tools

  mihenk standard --help                            independent 1.0 candidate and Harness Lift
  mihenk validate [task...] [--tasks <root>] [--offline] [--json] [--timings]
                  [--jobs n] [--min-free GB] [--quick]
                                                    prove tasks before they are admitted (merge tasks
                                                    are proven only with their merge batch); named tasks
                                                    go on while other listed ones have no folder yet,
                                                    with a warning naming those; with no task, every
                                                    listed task needs its folder
                                                    --jobs: gradings at once (default 2), lowered when the
                                                    disk has less than --min-free GB (default 5) per job;
                                                    refuses to start a task below one job's worth
                                                    --quick: base, reference once, wrong solutions only:
                                                    a fast check, never an admission
                                                    --timings: where each task's time went
  mihenk validate --merge-batch <name> [--tasks <root>] [--offline] [--json] [--jobs n]
                                                    admit a merge batch: the rules of docs/merge-batch.md
                                                    (1-7, and 8-11 for one with journeys), each with its
                                                    verdict and every check under it
  mihenk fetch [task...] [--tasks <root>]           fetch each real task's base commit alone (no history),
                                                    so that runs and validate need no network (named
                                                    tasks, like validate, tolerate unwritten others)
  mihenk cache share                                make the cached versions of one repository's
                                                    dependencies share their equal files on disk
                                                    (copy-on-write; not while a run is going)
  mihenk cache prune [--tasks <root>] [--set <set>...] [--task <id>...] [--dry-run]
                                                    remove the cached versions no task of the task set
                                                    needs any more, or, with --set or --task, none of
                                                    those (not while a run is going; what a later run
                                                    needs is installed again at its first use)
  mihenk run --tier integrity|pilot|full --arm <a>[,<b>] --models <name> [--tasks <root>]
             [--task <id>...] [--set <set>...] [--repeats k] [--concurrency n] [--margin 10] [--runs <dir>]
             [--match-budget <run>[:<arm>] | --shared-budget-usd <amount>] [--offline]
             arms: lonca, claude-code/vibe (Claude vibe coding: a session with a person who looks at the app; the
             headline baseline; only where a browser can open the app), claude-code (one hand-over: the headline
             baseline of a run without vibe coding), claude-code/prompted (a reference, never public)
             --shared-budget-usd asks every arm to use this USD limit per attempt or the lower task limit
             --match-budget caps the arms that honour a cap (claude-code/prompted) at <arm>'s median cost
             per complexity tier (default lonca) in an earlier run
  mihenk run --resume <id> [--tasks <root>] [--runs <dir>] [--retry-infra] [--force-resume]
             --retry-infra re-runs infra attempts (at most 3 retries each, in all); --force-resume
             goes on although Mihenk, a prompt, the prices, a tool version, the setting or the task set changed;
             a run of an earlier protocol is never resumed
  mihenk merge-batch --arm <a>[,<b>] --models <name> --merge-batch <name> [--tasks <root>]
             [--repeats k] [--runs <dir>] [--offline]
             hands N issues of ONE repository over at t0 against a remote that merges every clean
             pull request at once, and grades the final main (docs/merge-batch.md)
             arms: lonca, claude-code/vibe (one session, a person giving the issues one at a time), claude-code (one
             session, every issue at once), claude-code/fanout (a reference)
  mihenk report <run> [--json] [--runs <dir>]       the terminal summary, or every figure as JSON
  mihenk report <run> --html [--out file] [--history <runs-dir>]
                                                    one self-contained HTML page (stdout without --out)
  mihenk compare <runA> <runB> [--arm-a a] [--arm-b b] [--force] [--json | --html [--out file]]   δ is the one runB declared
             refused when the runs differ in protocol, Mihenk build, prompts, prices, infra rule or sealed
             state; --force compares them anyway, flagged and without a verdict
  mihenk regrade <run> --task <id>... --was <rev> --why <text> [--tasks <root>] [--runs <dir>]
                                                    after a check of a task was corrected: grade every arm's recorded
                                                    work at it again, solved or not; no tool works again. --was is the
                                                    task repository's revision the run was made with: refused when what
                                                    the tools were given (the issue, the repository, the budget) changed
                                                    since. attempt.json stays; regrade.json goes beside it
  mihenk regrade <run> --merge-batch <name> --was <rev> --why <text> [--tasks <root>] [--runs <dir>]
                                                    the same for a merge batch: the recorded final main of every
                                                    repeat of every arm, by every task's hidden tests and every
                                                    journey. merge-batch.json stays; regrade.json goes beside it
  mihenk stamp [task...] [--tasks <root>]           put the canary header on every solution patch
  mihenk seal [task...] [--tasks <root>] [--keep]   stamp, then encrypt hidden/ and solutions/ into
                                                    hidden.enc and solutions.enc
  mihenk unseal [task...] [--tasks <root>] [--keep] decrypt them back into hidden/ and solutions/
                                                    (and remove the sealed files unless --keep)

  --tasks      the task repository; prefer MIHENK_TASKS (an argument is visible in ps)
  --offline    never fetch: an upstream commit missing from the mirror is a setup error (infra)
  the key      MIHENK_KEY_FILE (a file of mode 0600), else MIHENK_KEY

  mihenk --help | -h | help                         this text; also mihenk <command> --help
  mihenk --version                                  Mihenk's version and build

  --repeats    an integer from 1 to 20
  --concurrency an integer from 1 up
  --margin     δ in points: more than 0, at most 50
  --no-color   plain output (also NO_COLOR, or when not a terminal)
  --width N    wrap report and compare to N columns (also COLUMNS; default the
               terminal's width, or 100 when not a terminal)
`;

export class UsageError extends Error {}

/** --repeats: an integer 1–20. More repeats than that measure the repeats, not the tool. */
export function parseRepeats(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || !Number.isInteger(n) || n < 1 || n > 20) throw new UsageError(`--repeats must be an integer from 1 to 20, not "${v}"`);
  return n;
}

export function parseConcurrency(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || !Number.isInteger(n) || n < 1) throw new UsageError(`--concurrency must be an integer of at least 1, not "${v}"`);
  return n;
}

const DEFAULT_JOBS = 2;

/** --jobs: gradings at once in validate, each with its own clones; the disk check may lower it. */
function parseJobs(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || !Number.isInteger(n) || n < 1 || n > 16) throw new UsageError(`--jobs must be an integer from 1 to 16, not "${v}"`);
  return n;
}

/** --min-free: GB that must stay free per job; 0 turns the check off. */
function parseMinFree(v: string): number {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n) || n < 0 || n > 1000) throw new UsageError(`--min-free must be a number of GB from 0 to 1000, not "${v}"`);
  return n;
}

/** --margin: δ in points. NaN would make every verdict "inconclusive"; a huge δ would make "not worse" free. */
export function parseMargin(v: string): number {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n) || n <= 0 || n > 50) throw new UsageError(`--margin must be a number of points above 0 and at most 50, not "${v}"`);
  return n;
}

/** The page goes to --out, or to stdout so it can be piped. */
async function writeHtml(doc: string, file: string | undefined): Promise<number> {
  if (!file) {
    process.stdout.write(doc);
    return 0;
  }
  const target = path.resolve(file);
  await writeFile(target, doc);
  process.stderr.write(`wrote ${target}\n`);
  return 0;
}

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) throw new UsageError(`missing ${what}`);
  return v;
}

export async function main(argv: string[], write: (s: string) => unknown = (s) => process.stdout.write(s)): Promise<number> {
  if (argv[0] === 'standard') return (await import('./standard/cli.js')).standardMain(argv.slice(1), write);
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    write(USAGE);
    return 0;
  }
  if (cmd === '--version' || cmd === '-V') {
    const b = await mihenkBuild();
    write(`mihenk ${b.version}${b.sha ? ` (${b.sha.slice(0, 12)}${b.dirty ? ', uncommitted changes' : ''})` : ''}\n`);
    return 0;
  }
  const { values: v, positionals: pos } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      tasks: { type: 'string' },
      tier: { type: 'string' },
      arm: { type: 'string' },
      models: { type: 'string' },
      'merge-batch': { type: 'string' },
      task: { type: 'string', multiple: true },
      set: { type: 'string', multiple: true },
      repeats: { type: 'string' },
      concurrency: { type: 'string' },
      runs: { type: 'string' },
      resume: { type: 'string' },
      'retry-infra': { type: 'boolean' },
      'force-resume': { type: 'boolean' },
      'match-budget': { type: 'string' },
      'shared-budget-usd': { type: 'string' },
      json: { type: 'boolean' },
      html: { type: 'boolean' },
      out: { type: 'string' },
      history: { type: 'string' },
      margin: { type: 'string' },
      'arm-a': { type: 'string' },
      'arm-b': { type: 'string' },
      force: { type: 'boolean' },
      keep: { type: 'boolean' },
      offline: { type: 'boolean' },
      timings: { type: 'boolean' },
      quick: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      was: { type: 'string' },
      why: { type: 'string' },
      jobs: { type: 'string' },
      'min-free': { type: 'string' },
      'no-color': { type: 'boolean' },
      width: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const paint = painter(detectColor({ noColorFlag: v['no-color'] }));
  let cols: number;
  try {
    cols = terminalWidth(v.width !== undefined ? { flag: v.width } : {});
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  // the live view follows the terminal as it is resized, unless a width was named
  const named = v.width !== undefined || process.env.COLUMNS ? cols : undefined;
  const runsDir = path.resolve(v.runs ?? 'runs');
  const out = (s: string) => write(s);
  if (v.help) {
    out(USAGE);
    return 0;
  }
  if (!cmd) {
    out(USAGE);
    return 1;
  }
  const repeats = v.repeats !== undefined ? parseRepeats(v.repeats) : undefined;
  const concurrency = v.concurrency !== undefined ? parseConcurrency(v.concurrency) : undefined;
  const margin = v.margin !== undefined ? parseMargin(v.margin) : undefined;
  const jobs = v.jobs !== undefined ? parseJobs(v.jobs) : DEFAULT_JOBS;
  const minFreeGb = v['min-free'] !== undefined ? parseMinFree(v['min-free']) : DEFAULT_MIN_FREE_GB;
  if ((v['retry-infra'] || v['force-resume']) && !v.resume) throw new UsageError('--retry-infra and --force-resume go with --resume <id>');
  if (v['match-budget'] !== undefined && v.resume) throw new UsageError('--match-budget goes with a new run: a resumed run keeps the caps it started with');

  const shared = v['shared-budget-usd'];
  if (shared !== undefined) {
    if (cmd !== 'run' || v.resume !== undefined) throw new UsageError('--shared-budget-usd requires a new per-task run');
    if (v['match-budget'] !== undefined) throw new UsageError('--shared-budget-usd and --match-budget cannot be combined');
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(shared.trim()) || !Number.isFinite(Number(shared)) || Number(shared) <= 0) {
      throw new UsageError('--shared-budget-usd must be a positive USD amount');
    }
  }
  if (v.offline && !['run', 'validate', 'merge-batch'].includes(cmd)) throw new UsageError('--offline goes with run, merge-batch or validate');
  if (v['merge-batch'] !== undefined && !['merge-batch', 'validate', 'regrade'].includes(cmd)) throw new UsageError('--merge-batch goes with merge-batch, validate or regrade');
  for (const k of ['quick', 'jobs', 'min-free', 'timings'] as const) if (v[k] !== undefined && cmd !== 'validate') throw new UsageError(`--${k} goes with validate`);
  if ((v.was !== undefined || v.why !== undefined) && cmd !== 'regrade') throw new UsageError('--was and --why go with regrade');
  setSourceOptions({ offline: !!v.offline, log: (line) => process.stderr.write(paint('quiet', `${line}\n`)) });

  switch (cmd) {
    case 'validate': {
      if (v['merge-batch'] !== undefined) {
        if (pos.length || v.quick || v.timings) throw new UsageError('validate --merge-batch takes no task ids, --quick or --timings: a merge batch is admitted whole');
        const full = await loadTaskRepo(v.tasks);
        let mb;
        try {
          mb = planMergeBatch(full, v['merge-batch']);
        } catch (e) {
          if (e instanceof MergeBatchRefused) throw new UsageError(e.message);
          throw e;
        }
        await prefetch({ ...full, taskIds: mb.tasks }, !!v.offline, paint);
        trustCheckedSlots(true);
        process.stderr.write(paint('quiet', `validating merge batch ${mb.name} (${mb.tasks.length} tasks)…\n`));
        const r = await validateMergeBatch(full, mb, { jobs });
        out(v.json ? JSON.stringify(r, null, 2) + '\n' : renderMergeValidation(paint, r));
        return r.ok ? 0 : 1;
      }
      // named tasks are validated while other listed ones are still unwritten; a full validate still needs every folder
      const repo = await loadTaskRepo(v.tasks, { only: pos, allowUnwritten: true });
      if (repo.unwritten?.length) process.stderr.write(paint('warning', `! not written yet (listed in taskset.yaml, no folder): ${repo.unwritten.join(', ')}; the named tasks are validated, a full validate still needs every folder\n`));
      await prefetch(repo, !!v.offline, paint);
      // no tool runs in validate: a dependency slot checked once stays good for the process
      trustCheckedSlots(true);
      const started = Date.now();
      const results = [];
      // a merge task's reference applies only on its stack: it is proven with its merge batch
      const merge = repo.taskIds.filter((id) => repo.tasks.get(id)!.spec.set === 'merge');
      if (merge.length) process.stderr.write(paint('quiet', `not validated alone (merge tasks; use validate --merge-batch): ${merge.join(', ')}\n`));
      for (const id of repo.taskIds.filter((x) => !merge.includes(x))) {
        process.stderr.write(paint('quiet', `validating ${id}${v.quick ? ' (quick: not an admission)' : ''}…\n`));
        results.push(
          await validateTask(repo, repo.tasks.get(id)!, { jobs, minFreeGb, ...(v.quick ? { quick: true } : {}), onNote: (l) => process.stderr.write(paint('warning', `${l}\n`)) }),
        );
      }
      const quarantine = v.json ? undefined : repo.quarantine.filter((q) => !pos.length || pos.includes(q.id));
      out(v.json ? JSON.stringify(results, null, 2) + '\n' : renderValidation(paint, results, { timings: !!v.timings, wallMs: Date.now() - started, ...(quarantine?.length ? { quarantine } : {}) }));
      return results.every((r) => r.ok) ? 0 : 1;
    }
    case 'fetch': {
      const repo = await loadTaskRepo(v.tasks, { only: pos, allowUnwritten: true });
      if (repo.unwritten?.length) process.stderr.write(paint('warning', `! not written yet (listed in taskset.yaml, no folder): ${repo.unwritten.join(', ')}; the named tasks are fetched\n`));
      const fixtures = repo.taskIds.map((id) => repo.tasks.get(id)!.fixture);
      const lines = await fetchAll(fixtures);
      if (!lines.length) out('no task of this selection is fetched from git: nothing to do\n');
      for (const l of lines) {
        out(`${l.state === 'missing' ? paint('failed', '✗') : paint('solved', '✓')} ${l.url} ${l.sha.slice(0, 12)}: ${l.state === 'missing' ? l.error : l.state}\n`);
      }
      return lines.some((l) => l.state === 'missing') ? 1 : 0;
    }
    case 'regrade': {
      if (pos.length !== 1 || !v.task?.length === (v['merge-batch'] === undefined) || !v.was || !v.why) throw new UsageError('mihenk regrade <run> --task <id>... --was <rev> --why <text>, or --merge-batch <name> in the place of --task');
      const run = await loadRun(runsDir, pos[0]!);
      if (v['merge-batch'] !== undefined) {
        const full = await loadTaskRepo(v.tasks);
        const title = (d: { mergeBatch: string; arm: string; repeat: number }) => `${d.mergeBatch}  ${d.arm}  #${d.repeat}`;
        const again = await regradeDeliveries({
          repo: full, run, mergeBatch: v['merge-batch'], was: v.was, why: v.why,
          onDone: (d) => {
            const all = d.solvedOnMain === d.perTask.length && d.mainGreen && (!d.journeys || d.journeys.worked === d.journeys.of);
            out(`${paint(all ? 'solved' : 'failed', all ? '✓' : '✗')} ${title(d)}  ${d.solvedOnMain} of ${d.perTask.length} solved on main${d.journeys ? `, ${d.journeys.worked ?? 'no'} of ${d.journeys.of} journeys work` : ''}\n`);
            const changed = changedResults(d);
            for (const line of changed.length ? changed : ['nothing changed']) out(`    ${line}\n`);
          },
          onKept: (d, why) => out(`${paint('quiet', '·')} ${title(d)}  stays as it is: ${why}\n`),
        });
        out(`${again.length} delivery(ies) graded again by task set ${full.version}; the deliveries' own records are untouched\n`);
        return 0;
      }
      const ids = v.task ?? [];
      const repo = await loadTaskRepo(v.tasks, { only: ids });
      const name = (a: { task: string; arm: string; n: number }) => `${a.task}  ${a.arm}  #${a.n}`;
      const done = await regradeRun({
        repo, run, tasks: ids, was: v.was, why: v.why,
        onDone: (r) => out(`${paint(r.outcome === 'solved' ? 'solved' : 'failed', r.outcome === 'solved' ? '✓' : '✗')} ${name(r)}  ${r.was.outcome === r.outcome ? `still ${r.outcome}` : `${r.was.outcome} → ${r.outcome}`}  ${r.reason}\n`),
        onKept: (a, why) => out(`${paint('quiet', '·')} ${name(a)}  stays ${a.outcome}: ${why}\n`),
      });
      out(`${done.length} result(s) graded again by task set ${repo.version}; the attempts' own records are untouched\n`);
      return 0;
    }
    case 'cache': {
      if (pos.length !== 1 || (pos[0] !== 'share' && pos[0] !== 'prune')) throw new Error('mihenk cache share | mihenk cache prune: the only cache commands');
      const mb = (bytes: number) => `${(bytes / 1e6).toFixed(0)} MB`;
      if (pos[0] === 'prune') {
        const repo = await loadTaskRepo(v.tasks);
        const dryRun = !!v['dry-run'];
        // what is not fetched is not needed to tell what to remove: its versions stay
        setSourceOptions({ offline: true });
        const keep = pruneSelection(repo, v.set, v.task);
        const slots = await pruneSlots(keep.map((id) => repo.tasks.get(id)!.fixture), {
          dryRun,
          onSlot: (s) => out(`${s.kept ? paint('warning', '!') : paint('solved', '✓')} ${s.slot}: ${s.kept ? `kept, ${s.kept}` : `${dryRun ? 'would be removed' : 'removed'}, ${mb(s.bytes)}`}\n`),
        });
        const gone = slots.filter((s) => !s.kept);
        out(`${gone.length} cached version(s) not needed by the ${keep.length} task(s) kept for, ${mb(gone.reduce((n, s) => n + s.bytes, 0))} of files${dryRun ? '; nothing was removed (--dry-run)' : ' (less is freed where a version that stays shares them)'}\n`);
        return 0;
      }
      const slots = await shareSlots((s) => out(`${s.skipped ? paint('warning', '!') : paint('solved', '✓')} ${s.slot}: ${s.skipped ? `left alone, ${s.skipped}` : `${s.files} files shared, ${mb(s.bytes)}`}\n`));
      out(`${mb(slots.reduce((n, s) => n + s.bytes, 0))} of files now share their bytes with an equal file (less is freed where they shared already)\n`);
      return 0;
    }
    case 'run': {
      const ac = new AbortController();
      let stops = 0;
      process.on('SIGINT', () => {
        if (++stops > 1) process.exit(130);
        process.stderr.write('\nstopping: running attempts are aborted and kept; resume with --resume\n');
        ac.abort();
      });
      const prices = await loadPrices();
      const view = paint.level !== 'none' && process.stdout.isTTY ? new LiveView(paint, process.stdout, named) : new PlainView(paint, process.stdout);
      if (v.resume) {
        const { dir, meta } = await loadRun(runsDir, v.resume);
        assertResumable(meta);
        const repo = await loadTaskRepo(v.tasks, { only: Object.keys(meta.taskset.tasks) });
        await prefetch(repo, !!v.offline, paint);
        const setting = await loadModelSetting(meta.models.name);
        const r = await runBenchmark({
          repo,
          tier: meta.tier,
          arms: meta.arms,
          adapters: makeAdapters(meta.arms, prices),
          setting,
          settingName: meta.models.name,
          prices,
          runsDir,
          view,
          signal: ac.signal,
          resumeDir: dir,
          ...(v['retry-infra'] ? { retryInfra: true } : {}),
          ...(v['force-resume'] ? { forceResume: true } : {}),
          ...(concurrency ? { concurrency } : {}),
        });
        out(renderRun(paint, runFigures(r.meta, r.records), cols));
        return r.meta.status === 'finished' ? 0 : 130;
      }
      const tier = need(v.tier, '--tier integrity|pilot|full') as Tier;
      if (!TIERS.includes(tier)) throw new UsageError(`--tier must be one of ${TIERS.join(', ')}`);
      const arms = need(v.arm, '--arm').split(',').map((s) => s.trim()).filter(Boolean);
      // before any work: an old protocol-1 name or an unknown one is refused with the names that run
      for (const arm of arms) {
        const problem = armProblem(arm);
        if (problem) throw new UsageError(problem);
      }
      const modelsName = need(v.models, '--models <name>');
      const sets = (v.set ?? []).flatMap((s) => s.split(',')) as TaskSet[];
      for (const s of sets) if (!SETS.includes(s)) throw new UsageError(`--set must be one of ${SETS.join(', ')}`);
      if (sets.includes('merge')) throw new UsageError('--set merge: merge tasks run only in their merge batch (mihenk merge-batch, docs/merge-batch.md)');
      const repo = await loadTaskRepo(v.tasks, v.task?.length ? { only: v.task } : {});
      const merge = (v.task ?? []).filter((id) => repo.tasks.get(id)?.spec.set === 'merge');
      if (merge.length) throw new UsageError(`merge tasks run only in their merge batch (mihenk merge-batch, docs/merge-batch.md): ${merge.join(', ')}`);
      await prefetch(repo, !!v.offline, paint);
      const setting = await loadModelSetting(modelsName);
      let matchBudget: Parameters<typeof runBenchmark>[0]['matchBudget'];
      if (v['match-budget'] !== undefined) {
        const m = parseMatchBudget(v['match-budget']);
        const src = await loadRun(runsDir, m.run);
        if (src.meta.mergeBatch) throw new UsageError(`--match-budget: ${src.meta.id} is a merge batch run; its per-task results never set a per-task cap`);
        matchBudget = { meta: src.meta, records: src.records, arm: m.arm };
      }
      const r = await runBenchmark({
        repo,
        tier,
        arms,
        adapters: makeAdapters(arms, prices),
        setting,
        settingName: modelsName,
        prices,
        runsDir,
        view,
        signal: ac.signal,
        ...(repeats !== undefined ? { repeats } : {}),
        ...(margin !== undefined ? { margin } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(sets.length ? { sets } : {}),
        ...(v.task?.length ? { taskIds: v.task } : {}),
        ...(matchBudget ? { matchBudget } : {}),
        ...(shared !== undefined ? { sharedBudgetUsd: Number(shared) } : {}),
      });
      out(renderRun(paint, runFigures(r.meta, r.records), cols));
      out(paint('quiet', `stored in ${r.dir}\n`));
      if (r.meta.status !== 'finished') return 130;
      const integ = runFigures(r.meta, r.records).arms.map((a) => a.integrity?.verdict);
      return integ.some((x) => x === 'FAIL') ? 1 : 0;
    }
    case 'merge-batch': {
      for (const k of ['tier', 'set', 'concurrency', 'margin', 'resume', 'match-budget', 'task'] as const) if (v[k] !== undefined) throw new UsageError(`--${k} does not go with merge-batch (docs/merge-batch.md)`);
      const arms = need(v.arm, '--arm').split(',').map((s) => s.trim()).filter(Boolean);
      for (const arm of arms) {
        const problem = batchArmProblem(arm);
        if (problem) throw new UsageError(problem);
      }
      const modelsName = need(v.models, '--models <name>');
      const full = await loadTaskRepo(v.tasks);
      let mb;
      try {
        mb = planMergeBatch(full, need(v['merge-batch'], '--merge-batch <name>'));
      } catch (e) {
        if (e instanceof MergeBatchRefused) throw new UsageError(e.message);
        throw e;
      }
      await prefetch({ ...full, taskIds: mb.tasks }, !!v.offline, paint);
      const ac = new AbortController();
      let stops = 0;
      process.on('SIGINT', () => {
        if (++stops > 1) process.exit(130);
        process.stderr.write('\nstopping: the running merge batch is aborted and kept\n');
        ac.abort();
      });
      const prices = await loadPrices();
      const view = paint.level !== 'none' && process.stdout.isTTY ? new LiveView(paint, process.stdout, named) : new PlainView(paint, process.stdout);
      const r = await runMergeBatchBenchmark({
        repo: full,
        mergeBatch: mb,
        arms,
        adapters: makeBatchAdapters(arms, prices),
        setting: await loadModelSetting(modelsName),
        settingName: modelsName,
        prices,
        runsDir,
        view,
        signal: ac.signal,
        ...(repeats !== undefined ? { repeats } : {}),
      });
      out(renderMergeBatch(paint, mergeBatchFigures(r.meta, r.records), cols));
      out(paint('quiet', `stored in ${r.dir}\n`));
      return r.meta.status === 'finished' ? 0 : 130;
    }
    case 'report': {
      const current = await loadRun(runsDir, need(pos[0], '<run>'));
      const { dir, meta, records, torn } = current;
      if (meta.mergeBatch) {
        // a merge batch run has its own figures; they never enter a per-task score
        const fig = mergeBatchFigures(meta, await loadMergeBatchRecords(dir));
        if (v.html) return writeHtml(renderMergeBatchHtml(fig), v.out);
        out(v.json ? JSON.stringify(fig, null, 2) + '\n' : renderMergeBatch(paint, fig, cols));
        return 0;
      }
      if (v.history && !v.html && !v.json) throw new UsageError('--history goes with --html or --json');
      const graderTails = v.html || v.json ? await loadGraderTails(dir, meta, records) : undefined;
      const history = v.history ? historyFigures(current, (await loadRuns(path.resolve(v.history))).filter((r) => !r.meta.mergeBatch)) : undefined;
      const fig = runFigures(meta, records, {}, { torn, ...(graderTails ? { graderTails } : {}), ...(history ? { history } : {}) });
      if (v.html) return writeHtml(renderRunHtml(fig), v.out);
      out(v.json ? JSON.stringify(fig, null, 2) + '\n' : renderRun(paint, fig, cols));
      return 0;
    }
    case 'compare': {
      const a = await loadRun(runsDir, need(pos[0], '<runA>'));
      const b = await loadRun(runsDir, need(pos[1], '<runB>'));
      if (a.meta.mergeBatch || b.meta.mergeBatch) {
        // a merge batch's figures are its own: never read as a per-task run
        throw new UsageError(`compare does not read merge batch runs (${[a.meta, b.meta].filter((m) => m.mergeBatch).map((m) => m.id).join(', ')}): report each one (docs/merge-batch.md)`);
      }
      const pickArm = (meta: typeof a.meta, flag: string | undefined, other: typeof a.meta) => {
        if (flag) return flag;
        if (meta.arms.length === 1) return meta.arms[0]!;
        const shared = meta.arms.filter((x) => other.arms.includes(x));
        if (shared.length === 1) return shared[0]!;
        throw new UsageError(`run ${meta.id} has arms ${meta.arms.join(', ')}: name one with --arm-a / --arm-b`);
      };
      const c = compareRuns(
        { ...a, arm: pickArm(a.meta, v['arm-a'], b.meta) },
        { ...b, arm: pickArm(b.meta, v['arm-b'], a.meta) },
        { margin: declaredMargin(b.meta, margin), ...(b.meta.options.bootstrap ? { seed: b.meta.options.bootstrap.seed, resamples: b.meta.options.bootstrap.resamples } : {}), ...(v.force ? { force: true } : {}) },
      );
      if (v.html) return writeHtml(renderComparisonHtml(c), v.out);
      out(v.json ? JSON.stringify(c, null, 2) + '\n' : renderComparison(paint, c, cols));
      return 0;
    }
    case 'stamp':
    case 'seal':
    case 'unseal': {
      const repo = await loadTaskRepo(v.tasks, { only: pos });
      for (const id of repo.taskIds) {
        const task = repo.tasks.get(id)!;
        if (cmd === 'unseal') {
          out(`${id}: ${(await unsealTask(task.dir, v.keep)) ? 'unsealed' : 'nothing to unseal'}\n`);
          continue;
        }
        // the canary header goes on before sealing, so a sealed solution always carries it
        const stamped = await stampSolutionCanary(path.join(task.dir, 'solutions'), repo.canary);
        const note = stamped.length ? `canary header added to ${stamped.join(', ')}` : task.sealedSolutions && cmd === 'stamp' ? 'solutions are sealed: unseal to stamp them' : 'every solution patch already carries the canary header';
        if (cmd === 'stamp') out(`${id}: ${note}\n`);
        else out(`${id}: ${await sealTask(task.dir, v.keep, repo.canary)}${stamped.length ? ` (${note})` : ''}\n`);
      }
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
}

/**
 * Before a run or validate: fetch what the real tasks need now (said on
 * stderr), so no attempt waits on the network; with --offline only say what
 * is missing: those attempts end as infra, those tasks fail validate.
 */
async function prefetch(repo: TaskRepo, offline: boolean, paint: ReturnType<typeof painter>): Promise<void> {
  const lines = await fetchAll(repo.taskIds.map((id) => repo.tasks.get(id)!.fixture), { offline });
  for (const l of lines.filter((x) => x.state === 'missing')) process.stderr.write(paint('failed', `✗ ${l.error}\n`));
}

/** Run only as the program, not when a test imports main(). */
function isEntry(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    const paint = painter(detectColor({ noColorFlag: process.argv.includes('--no-color'), isTTY: process.stderr.isTTY }));
    if (e instanceof UsageError) process.stderr.write(`${paint('failed', `✗ ${e.message}`)}\n\n${USAGE}`);
    else if (e instanceof TaskFormatError) process.stderr.write(`${paint('failed', '✗')} ${e.message}\n`);
    else process.stderr.write(`${paint('failed', `✗ ${(e as Error).message}`)}\n`);
    process.exit(2);
  },
);
