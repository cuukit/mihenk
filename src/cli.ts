#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { makeAdapters } from './adapters/registry.js';
import { historyFigures } from './figures/history.js';
import { compareRuns, declaredMargin, runFigures } from './figures/index.js';
import { renderComparisonHtml, renderRunHtml } from './report/html/index.js';
import { loadPrices } from './models/prices.js';
import { loadModelSetting } from './models/settings.js';
import { renderComparison, renderRun, renderValidation } from './report/terminal.js';
import { runBenchmark } from './runner/run.js';
import { loadGraderTails, loadRun, loadRuns } from './runner/store.js';
import { TIERS, type Tier } from './runner/types.js';
import { TaskFormatError } from './tasks/check.js';
import { loadTaskRepo } from './tasks/loader.js';
import { sealTask, unsealTask } from './tasks/seal.js';
import { SETS, type TaskSet } from './tasks/types.js';
import { detectColor, painter } from './ui/ansi.js';
import { LiveView, PlainView } from './ui/live.js';
import { validateTask } from './validate.js';

const USAGE = `mihenk: a benchmark for AI coding tools

  mihenk validate [task...] --tasks <root>          prove tasks before they are admitted
  mihenk run --tier integrity|pilot|full --arm <a>[,<b>] --models <name> --tasks <root>
             [--task <id>...] [--set <set>...] [--repeats k] [--concurrency n] [--margin 10] [--runs <dir>]
  mihenk run --resume <id> --tasks <root> [--runs <dir>]
  mihenk report <run> [--json] [--runs <dir>]       the terminal summary, or every figure as JSON
  mihenk report <run> --html [--out file] [--history <runs-dir>]
                                                    one self-contained HTML page (stdout without --out)
  mihenk compare <runA> <runB> [--arm-a a] [--arm-b b] [--json | --html [--out file]]   δ is the one runB declared
  mihenk seal --tasks <root> [task...] [--keep]     encrypt hidden/ into hidden.enc (MIHENK_KEY)
  mihenk unseal --tasks <root> [task...]            decrypt hidden.enc back into hidden/

  --no-color   plain output (also NO_COLOR, or when not a terminal)
`;

class UsageError extends Error {}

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

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values: v, positionals: pos } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      tasks: { type: 'string' },
      tier: { type: 'string' },
      arm: { type: 'string' },
      models: { type: 'string' },
      task: { type: 'string', multiple: true },
      set: { type: 'string', multiple: true },
      repeats: { type: 'string' },
      concurrency: { type: 'string' },
      runs: { type: 'string' },
      resume: { type: 'string' },
      json: { type: 'boolean' },
      html: { type: 'boolean' },
      out: { type: 'string' },
      history: { type: 'string' },
      margin: { type: 'string' },
      'arm-a': { type: 'string' },
      'arm-b': { type: 'string' },
      keep: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const paint = painter(detectColor({ noColorFlag: v['no-color'] }));
  const runsDir = path.resolve(v.runs ?? 'runs');
  const out = (s: string) => process.stdout.write(s);
  if (!cmd || v.help || cmd === 'help') {
    out(USAGE);
    return cmd ? 0 : 1;
  }

  switch (cmd) {
    case 'validate': {
      const repo = await loadTaskRepo(need(v.tasks, '--tasks <root>'), { only: pos });
      const results = [];
      for (const id of repo.taskIds) {
        process.stderr.write(paint('quiet', `validating ${id}…\n`));
        results.push(await validateTask(repo, repo.tasks.get(id)!));
      }
      out(renderValidation(paint, results));
      return results.every((r) => r.ok) ? 0 : 1;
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
      const view = paint.level !== 'none' && process.stdout.isTTY ? new LiveView(paint, process.stdout) : new PlainView(paint, process.stdout);
      if (v.resume) {
        const { dir, meta } = await loadRun(runsDir, v.resume);
        const repo = await loadTaskRepo(need(v.tasks, '--tasks <root>'), { only: Object.keys(meta.taskset.tasks) });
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
          ...(v.concurrency ? { concurrency: Number(v.concurrency) } : {}),
        });
        out(renderRun(paint, runFigures(r.meta, r.records)));
        return r.meta.status === 'finished' ? 0 : 130;
      }
      const tier = need(v.tier, '--tier integrity|pilot|full') as Tier;
      if (!TIERS.includes(tier)) throw new UsageError(`--tier must be one of ${TIERS.join(', ')}`);
      const arms = need(v.arm, '--arm').split(',').map((s) => s.trim()).filter(Boolean);
      const modelsName = need(v.models, '--models <name>');
      const sets = (v.set ?? []).flatMap((s) => s.split(',')) as TaskSet[];
      for (const s of sets) if (!SETS.includes(s)) throw new UsageError(`--set must be one of ${SETS.join(', ')}`);
      const repo = await loadTaskRepo(need(v.tasks, '--tasks <root>'), v.task?.length ? { only: v.task } : {});
      const setting = await loadModelSetting(modelsName);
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
        ...(v.repeats ? { repeats: Number(v.repeats) } : {}),
        ...(v.margin ? { margin: Number(v.margin) } : {}),
        ...(v.concurrency ? { concurrency: Number(v.concurrency) } : {}),
        ...(sets.length ? { sets } : {}),
        ...(v.task?.length ? { taskIds: v.task } : {}),
      });
      out(renderRun(paint, runFigures(r.meta, r.records)));
      out(paint('quiet', `stored in ${r.dir}\n`));
      if (r.meta.status !== 'finished') return 130;
      const integ = runFigures(r.meta, r.records).arms.map((a) => a.integrity?.verdict);
      return integ.some((x) => x === 'FAIL') ? 1 : 0;
    }
    case 'report': {
      const current = await loadRun(runsDir, need(pos[0], '<run>'));
      const { dir, meta, records } = current;
      if (v.history && !v.html && !v.json) throw new UsageError('--history goes with --html or --json');
      const graderTails = v.html || v.json ? await loadGraderTails(dir, meta, records) : undefined;
      const history = v.history ? historyFigures(current, await loadRuns(path.resolve(v.history))) : undefined;
      const fig = runFigures(meta, records, {}, { ...(graderTails ? { graderTails } : {}), ...(history ? { history } : {}) });
      if (v.html) return writeHtml(renderRunHtml(fig), v.out);
      out(v.json ? JSON.stringify(fig, null, 2) + '\n' : renderRun(paint, fig));
      return 0;
    }
    case 'compare': {
      const a = await loadRun(runsDir, need(pos[0], '<runA>'));
      const b = await loadRun(runsDir, need(pos[1], '<runB>'));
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
        { margin: declaredMargin(b.meta, v.margin ? Number(v.margin) : undefined) },
      );
      if (v.html) return writeHtml(renderComparisonHtml(c), v.out);
      out(v.json ? JSON.stringify(c, null, 2) + '\n' : renderComparison(paint, c));
      return 0;
    }
    case 'seal':
    case 'unseal': {
      const repo = await loadTaskRepo(need(v.tasks, '--tasks <root>'), { only: pos });
      for (const id of repo.taskIds) {
        const dir = repo.tasks.get(id)!.dir;
        if (cmd === 'seal') out(`${id}: ${await sealTask(dir, v.keep)}\n`);
        else out(`${id}: ${(await unsealTask(dir)) ? 'unsealed' : 'nothing to unseal'}\n`);
      }
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    const paint = painter(detectColor({ noColorFlag: process.argv.includes('--no-color'), isTTY: process.stderr.isTTY }));
    if (e instanceof UsageError) process.stderr.write(`${paint('failed', `✗ ${e.message}`)}\n\n${USAGE}`);
    else if (e instanceof TaskFormatError) process.stderr.write(`${paint('failed', '✗')} ${e.message}\n`);
    else process.stderr.write(`${paint('failed', `✗ ${(e as Error).message}`)}\n`);
    process.exit(2);
  },
);
