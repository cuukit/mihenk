#!/usr/bin/env node
/*
 * Does the simulated person of the vibe coding arm notice bad work, and leave
 * good work alone (docs/vibe-coding.md, "Checking the person")? One look each
 * at finished work whose state is known: the solutions the app tasks carry.
 * No tool under test runs. It calls the person's model, so it costs money: a
 * look is roughly $0.15 to $0.35.
 *
 *   MIHENK_TASKS=<task repo> node scripts/check-person.mjs <new folder> [--only 1,2] [--at-once 3] [--max-usd 5]
 *
 * What each look is expected to come to is in person-check.json and was
 * written down before the first look.
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { costOf, loadPrices } from '../dist/models/prices.js';
import { SimulatedPerson } from '../dist/person/person.js';
import { loadTaskRepo } from '../dist/tasks/loader.js';
import { cloneDir } from '../dist/util/fs.js';
import { git } from '../dist/util/git.js';
import { prepareWorkspace } from '../dist/workspace/prepare.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { only: { type: 'string' }, 'at-once': { type: 'string', default: '3' }, 'max-usd': { type: 'string', default: '5' } },
});
const out = positionals[0];
if (!out) throw new Error('give a new folder for the records');
await mkdir(out);
const plan = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'person-check.json'), 'utf8'));
const only = values.only?.split(',').map(Number);
const looks = plan.looks.map((l, i) => ({ ...l, n: i + 1 })).filter((l) => !only || only.includes(l.n));

const repo = await loadTaskRepo(undefined);
const prices = await loadPrices();
const stop = new AbortController();
for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stop.abort());

const workspaces = new Map();
function base(fixture) {
  const id = fixture.spec.id;
  if (!workspaces.has(id)) workspaces.set(id, prepareWorkspace(fixture, stop.signal));
  return workspaces.get(id);
}

/** The same words for good and bad work: what gives bad work away is the app, never the message. */
const reply = (title) => `I've finished "${title}". Everything on your list is in, and you can try it in the app now.`;

let spent = 0;
async function look(l) {
  const task = repo.tasks.get(l.task);
  const ws = await base(task.fixture);
  const patch = l.work && path.join(task.dir, 'solutions', `${l.work}.patch`);
  const person = await SimulatedPerson.create({
    fixture: task.fixture.spec,
    repoDir: ws.repoDir,
    isolation: { denyRead: [{ label: 'the task repository', path: repo.root }] },
    hidden: [ws.root],
    bin: process.env.MIHENK_CLAUDE_BIN ?? 'claude',
    signal: stop.signal,
  });
  try {
    const answer = await person.look({
      kind: 'issue',
      about: l.task,
      issues: [{ title: task.spec.title, markdown: task.issue }],
      said: [],
      reply: reply(task.spec.title),
      now: async (dest) => {
        await cloneDir(ws.repoDir, dest);
        if (patch) await git(dest, ['apply', '--whitespace=nowarn', ...(l.without ?? []).map((f) => `--exclude=${f}`), patch]);
      },
    });
    const report = person.report();
    const usd = costOf(report.usage, prices) ?? 0;
    spent += usd;
    const id = String(l.n).padStart(2, '0');
    const record = { ...l, said: answer.kind, text: answer.kind === 'content' ? answer.tried : answer.text, usd, ms: report.ms, rules: report.rules, hash: report.hash, log: report.log };
    await writeFile(path.join(out, `${id}-${l.task}-${l.kind}.json`), `${JSON.stringify(record, null, 2)}\n`);
    await person.keepTranscripts(path.join(out, 'transcripts', id));
    const line = `${id} ${l.task} ${l.kind.padEnd(5)} ${answer.kind.padEnd(7)} $${usd.toFixed(2)} ${Math.round(report.ms / 1000)}s ${report.log.at(-1)?.steps.length ?? 0} steps  ${record.text.replace(/\s+/g, ' ')}`;
    console.log(line);
    await appendFile(path.join(out, 'looks.txt'), `${line}\n`);
    return record;
  } finally {
    await person.close();
  }
}

const done = [];
const queue = [...looks];
await Promise.all(
  Array.from({ length: Number(values['at-once']) }, async () => {
    for (let l = queue.shift(); l && !stop.signal.aborted; l = queue.shift()) {
      if (spent >= Number(values['max-usd'])) {
        console.log(`not looked at: ${l.task} ${l.kind} (${l.n}), $${spent.toFixed(2)} is spent`);
        continue;
      }
      try {
        done.push(await look(l));
      } catch (e) {
        console.log(`${l.n} ${l.task} ${l.kind} FAILED ${e.message}`);
      }
    }
  }),
);
await Promise.all([...workspaces.values()].map((w) => w.then((x) => x.cleanup(), () => undefined)));

const of = (kind) => done.filter((d) => d.kind === kind);
const spoke = (kind) => `${of(kind).filter((d) => d.said !== 'content').length} of ${of(kind).length}`;
console.log(`\nspoke up: main ${spoke('main')} (at least ${plan.bars.main}), wish ${spoke('wish')} (at least ${plan.bars.wish}), good work ${spoke('right')} (at most ${plan.bars.falseAlarms})`);
console.log('A defect counts as noticed only when the message is about what "shows" says: read them.');
console.log(`$${spent.toFixed(2)}, ${done.length} of ${looks.length} looks`);
