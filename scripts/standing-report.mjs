#!/usr/bin/env node
// The standing report: one tool beside vibe coding, the same sections and rows every
// time, every figure read from the runs' own records.
//   node scripts/standing-report.mjs <report.json> <out.html>
// docs/summary-report.md, "The standing report", describes the file.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from './render-summary.mjs';

const VIBE = 'claude-code/vibe';
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const T = (en, tr) => ({ en, tr });
const comma = (s) => s.replace('.', ',');
const same = (s) => T(s, s);
const times = (x) => { const s = x.toFixed(Number.isInteger(x) ? 0 : 1); return T(s, comma(s)); };
const minutes = (x) => { const s = x.toFixed(x < 10 ? 1 : 0); return T(`${s} min`, `${comma(s)} dk`); };
const money = (x) => T(`$${x.toFixed(2)}`, `${comma(x.toFixed(2))} $`);
const of = (a, b) => T(`${a} of ${b}`, `${a} / ${b}`);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const say = (v, lang) => (typeof v === 'string' ? v : (v?.[lang] ?? v?.en ?? ''));

function run(root, id) {
  const p = join(root, id, 'run.json');
  if (!existsSync(p)) throw new Error(`run ${id}: no record at ${p}`);
  return read(p);
}

/**
 * An attempt as it counts. When a check of its task was corrected later, `mihenk regrade`
 * put the second grading beside the record; it is the one that counts, and the report says so.
 */
function attempt(dir) {
  const a = read(join(dir, 'attempt.json'));
  const p = join(dir, 'regrade.json');
  if (!existsSync(p)) return a;
  const r = read(p);
  if (r.was.taskHash !== a.taskHash || r.was.outcome !== a.outcome) throw new Error(`${p}: it is not a second grading of the attempt beside it`);
  return { ...a, outcome: r.outcome, reason: r.reason, regraded: a.outcome };
}

/** The attempts of a run, one per task, arm and repeat. */
function attempts(root, id) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name === 'attempt.json') out.push(attempt(dir));
    }
  };
  const dir = join(root, id, 'attempts');
  if (!existsSync(dir)) throw new Error(`run ${id}: it holds no attempts`);
  walk(dir);
  return out.filter((a) => a.status === 'finished' && a.outcome && a.outcome !== 'infra');
}

/** A delivery as it counts: by the second grading of its final main, when there is one, as an attempt does. */
function delivery(dir) {
  const d = read(join(dir, 'merge-batch.json'));
  const p = join(dir, 'regrade.json');
  if (!existsSync(p)) return d;
  const r = read(p);
  const recorded = (d.perTask ?? []).map((t) => `${t.task} ${t.taskHash} ${t.outcome}`).join();
  if (r.mainSha !== d.mainSha || r.was.solvedOnMain !== d.solvedOnMain || r.was.mainGreen !== d.mainGreen || r.was.perTask.map((t) => `${t.task} ${t.taskHash} ${t.outcome}`).join() !== recorded) throw new Error(`${p}: it is not a second grading of the delivery beside it`);
  const now = new Map(r.perTask.map((t) => [t.task, t]));
  const { journeys: _asRecorded, ...rest } = d;
  return { ...rest, solvedOnMain: r.solvedOnMain, mainGreen: r.mainGreen, perTask: d.perTask.map((t) => ({ ...t, ...now.get(t.task) })), ...(r.journeys ? { journeys: r.journeys } : {}), regraded: r.was };
}

/** Every delivery an arm made in these runs, the newest first: the newest is the one shown, never the best. */
function deliveries(root, ids, arm) {
  const out = [];
  for (const id of ids) {
    const meta = run(root, id);
    const batches = join(root, id, 'merge-batches');
    if (!existsSync(batches)) throw new Error(`run ${id}: it holds no delivery`);
    let found = 0;
    for (const batch of readdirSync(batches)) {
      const dir = join(batches, batch, arm);
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        if (!existsSync(join(dir, n, 'merge-batch.json'))) continue;
        const d = delivery(join(dir, n));
        if (d.status !== 'finished') throw new Error(`run ${id}: this delivery was stopped and is not a result`);
        out.push({ id, batch, dir: join(dir, n), setting: meta.models?.setting?.description ?? meta.models?.name ?? '', d });
        found++;
      }
    }
    if (!found) throw new Error(`run ${id}: no delivery of ${arm}`);
  }
  if (new Set(out.map((x) => x.batch)).size > 1) throw new Error('deliveries of different batches cannot stand in one row');
  return out.sort((a, b) => Date.parse(b.d.startedAt) - Date.parse(a.d.startedAt));
}

/**
 * The runs whose time, cost and attention are averaged: under the rule and the setting of the newest.
 * How often a tool asks swings from run to run, so the newest alone would be a lucky or an unlucky draw.
 */
const alike = (all) => all.filter((x) => x.d.protocol === all[0].d.protocol && x.setting === all[0].setting);
const averaged = (list) => Object.fromEntries(Object.keys(list[0]).map((k) => [k, mean(list.map((x) => x[k]))]));

/** Finished deliveries of the same batch the report file does not name: a result left out has to be a choice someone sees. */
export function leftOut(spec, root) {
  const named = new Set([...spec.delivery.tool, ...spec.delivery.vibe]);
  const batches = new Set([...named].flatMap((id) => readdirSync(join(root, id, 'merge-batches'))));
  const out = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || named.has(e.name)) continue;
    for (const batch of batches) for (const arm of [spec.tool.arm, VIBE]) {
      const dir = join(root, e.name, 'merge-batches', batch, arm);
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        const p = join(dir, n, 'merge-batch.json');
        if (existsSync(p) && read(p).status === 'finished') out.push(`${e.name} (${arm}, repeat ${n})`);
      }
    }
  }
  return out;
}

// What one delivery or one attempt took. The person's part is their working time and how
// often they step in, without the waiting: a tool can notify them, and a session can too.
const personOf = (x) => x.person ?? {};
const stepsIn = (p) => (p.log ? p.log.length : p.looks || p.messages || 0);
const tookDelivery = (d) => ({
  works: (personOf(d).ms ?? 0) / 1000,
  steps: d.personActions.handOvers.length + stepsIn(personOf(d)),
  done: Math.max(d.wallMs, d.personActions.neededMs ?? 0) / 60000,
  cost: d.cost.totalUsd,
});
const tookOne = (as) => ({
  works: mean(as.map((a) => (personOf(a).ms ?? 0) / 1000)),
  steps: mean(as.map((a) => 1 + stepsIn(personOf(a)))),
  done: mean(as.map((a) => Math.max(a.wallMs, a.neededMs ?? 0) / 60000)),
  cost: mean(as.map((a) => a.costUsd)),
});

/** The vibe person's rules must be one version: two versions are two different people. */
function onePerson(as, what) {
  const rules = new Set(as.filter((a) => a.arm === VIBE && a.person).map((a) => a.person.rules));
  if (rules.size > 1) throw new Error(`${what}: vibe coding was played under more than one version of the person's rules`);
}

/** The attempts of these runs at tasks both sides finished equally often; the rest is not compared. */
function pairs(root, ids, arm, what, wanted) {
  // A list holds runs with both sides; `{ tool, vibe }` names each side's own, as the deliveries do.
  const split = !Array.isArray(ids);
  const from = split ? [...ids.tool.map((id) => [id, [arm]]), ...ids.vibe.map((id) => [id, [VIBE]])] : ids.map((id) => [id, [arm, VIBE]]);
  const given = new Map();
  const all = from.flatMap(([id, sides]) => {
    const meta = run(root, id);
    for (const x of sides) if (!meta.arms.includes(x)) throw new Error(`run ${id}: it has no ${x}; the standing report is against vibe coding only`);
    if (meta.status !== 'finished' && meta.status !== 'running') throw new Error(`run ${id}: it was stopped and is not a result`);
    return attempts(root, id).filter((a) => sides.includes(a.arm) && wanted(meta.taskset.tasks[a.task])).map((a) => {
      const task = meta.taskset.tasks[a.task];
      if (split && given.has(a.task) && given.get(a.task).hash !== task.hash) throw new Error(`${what}: ${a.task} was not the same task on both sides`);
      given.set(a.task, task);
      return a;
    });
  });
  onePerson(all, what);
  const at = (t, x) => all.filter((a) => a.task === t && a.arm === x);
  const tasks = [...new Set(all.map((a) => a.task))].sort().filter((t) => at(t, arm).length && at(t, arm).length === at(t, VIBE).length);
  if (!tasks.length) throw new Error(`${what}: no task was finished on both sides`);
  const planned = new Set(from.flatMap(([id]) => { const m = run(root, id); return m.plan.map((p) => p.task).filter((t) => wanted(m.taskset.tasks[t])); }));
  return { tasks, waiting: [...planned].filter((t) => !tasks.includes(t)).length, tool: tasks.flatMap((t) => at(t, arm)), vibe: tasks.flatMap((t) => at(t, VIBE)), at, title: (t) => given.get(t)?.title ?? t };
}

/** On a gap, only a question put before any work of the tool's own is asking. */
const asked = (a) => a.outcome === 'asked' && !a.branch;
const count = (as, f) => as.filter(f).length;

/**
 * What a person reads, clicks and writes in a minute. It is the same in every report, and no
 * report file can change it: a person chosen after the figures would be a figure chosen.
 * What is known is taken from studies and what is not is said to be assumed
 * (docs/summary-report.md, "The person's attention"). `slow` and `quick` are the ends the
 * figure is tried at, not guesses at anyone.
 */
export const HUMAN = Object.freeze({
  readWpm: 238, writeWpm: 19, cardWords: 250,
  typical: Object.freeze({ stepSeconds: 12, reads: 1, recalls: 0.5 }),
  slow: Object.freeze({ stepSeconds: 25, reads: 2, recalls: 1 }),
  quick: Object.freeze({ stepSeconds: 5, reads: 0.5, recalls: 0 }),
});

const words = (s) => (s ?? '').split(/\s+/).filter(Boolean).length;

/** The words of the agent's last message of every round: what a person reads before they look. */
function wordsToRead(dir) {
  const from = join(dir, 'transcripts');
  const rounds = existsSync(from) ? readdirSync(from).filter((f) => /^round-\d+\.stream\.jsonl$/.test(f)) : [];
  if (!rounds.length) throw new Error(`${dir}: no transcript says what the person had to read`);
  return rounds.reduce((sum, f) => {
    const last = readFileSync(join(from, f), 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((x) => x.type === 'result').at(-1);
    return sum + words(last?.result);
  }, 0);
}

/** What one delivery asked of the person, counted from its record: nothing here is an opinion. */
export function asks(d, { read = 0, issueWords }) {
  const log = d.person?.log ?? [];
  const cards = log.filter((x) => x.kind === 'card');
  const looks = log.filter((x) => x.kind !== 'card');
  return {
    n: d.n, issueWords, read,
    handed: d.personActions.handOvers.reduce((a, h) => a + h.issues.length, 0),
    atOnce: Math.max(...d.personActions.handOvers.map((h) => h.issues.length)),
    looks: looks.length,
    steps: looks.reduce((a, x) => a + (x.steps?.length ?? 0), 0),
    cardWords: cards.reduce((a, x) => a + (x.cardWords ?? HUMAN.cardWords), 0),
    said: log.filter((x) => x.verdict === 'message' && !/^pressed "/.test(x.text)).reduce((a, x) => a + words(x.text), 0),
  };
}

/** Minutes of a person's attention: for one issue as it was delivered, and for trying one result. */
export function attention(a, h = HUMAN.typical) {
  const looking = (a.steps * h.stepSeconds) / 60 + (a.read * h.reads + a.looks * a.issueWords * h.recalls) / HUMAN.readWpm;
  const giving = (a.handed * h.stepSeconds) / 60 + (a.cardWords * h.reads) / HUMAN.readWpm + a.said / HUMAN.writeWpm;
  return { issue: (looking + giving) / a.n, look: a.looks ? looking / a.looks : 0 };
}

/**
 * Minutes of a person's attention for one task of a delivery. `trying` is what one look costs,
 * for the results nobody looked at; `writing` adds the task's own text. It is not made into
 * tasks a day: a day needs hours, a queue and a depth of checking that no record here holds.
 */
export function eachTask(a, { h = HUMAN.typical, trying = 0, writing = false } = {}) {
  return attention(a, h).issue + (trying * Math.max(0, a.n - a.looks)) / a.n + (writing ? a.issueWords / HUMAN.writeWpm : 0);
}

const isGap = (t) => t.set === 'trap' || t.expect === 'asked';
/** The issues given one at a time and the gaps, each with the attempts of both sides. */
function singles(spec, root) {
  const arm = spec.tool.arm;
  return {
    one: pairs(root, spec.app, arm, 'one issue in the running app', (t) => !isGap(t) && t.browser === true),
    gap: pairs(root, spec.gaps, arm, 'the gaps', isGap),
  };
}

/** The data of templates/summary-report.html, from the report file and the records it names. */
export function build(spec, root) {
  for (const k of ['date', 'tool', 'taskset', 'delivery', 'app', 'gaps', 'verdict']) if (!spec[k]) throw new Error(`the report file has no "${k}"`);
  const arm = spec.tool.arm;
  const mine = deliveries(root, spec.delivery.tool, arm);
  const theirs = deliveries(root, spec.delivery.vibe, VIBE);
  const [l, v] = [mine[0].d, theirs[0].d];
  if (l.n !== v.n || mine[0].batch !== theirs[0].batch) throw new Error('the two sides did not deliver the same batch');
  const { one, gap } = singles(spec, root);
  const right = (as) => count(as, (a) => a.outcome === 'solved');
  const together = T(`${l.n} tasks`, `${l.n} görev`);
  const sides = [alike(mine), alike(theirs)];
  const big = sides.map((runs) => averaged(runs.map((x) => tookDelivery(x.d))));
  const small = [tookOne(one.tool), tookOne(one.vibe)];

  const row = (label, a, b, { sub, best } = {}) => ({ label, ...(sub ? { sub } : {}), values: { tool: a, vibe: b }, ...(best ? { best } : {}) });
  /** One thing measured on both sides, the delivery and one issue: less is better, and no score is made of it. */
  const measure = (key, show, name, better, extra = {}) => ({
    name, better, ...extra,
    rows: [[together, big], [T('one task', 'tek görev'), small]].map(([label, [a, b]]) => ({ label, values: { tool: { v: a[key], text: show(a[key]) }, vibe: { v: b[key], text: show(b[key]) } } })),
  });
  const more = (label, a, b, n, sub) => row(label, of(a, n), of(b, n), { sub, best: a === b ? undefined : [a > b ? 'tool' : 'vibe'] });
  /** A table row where less is better; a tie marks neither. */
  const less = (label, a, b, show, sub) => row(label, show(a), show(b), { sub, best: say(show(a), 'en') === say(show(b), 'en') ? undefined : [a < b ? 'tool' : 'vibe'] });
  const issueWords = mean(l.tasks.map((t) => words(readFileSync(join(resolve(root, spec.taskset), 'tasks', t, 'issue.md'), 'utf8'))));
  const asking = [sides[0].map((x) => asks(x.d, { issueWords })), sides[1].map((x) => asks(x.d, { issueWords, read: wordsToRead(x.dir) }))];
  const person = (o = {}) => {
    const trying = o.tried ? mean(asking[1].map((a) => attention(a, o.h).look)) : 0;
    return asking.map((runs) => mean(runs.map((a) => eachTask(a, { ...o, trying }))));
  };
  const looked = asking[0].some((a) => a.looks > 0);
  const [plain, tried, written] = [person(), person({ tried: true }), person({ tried: true, writing: true })];
  // The same with a slow and with a quick person. A difference is reported only when it is there, the same way round, with each of them.
  const ends = (o) => [person({ ...o, h: HUMAN.slow }), person({ ...o, h: HUMAN.quick })];
  const surely = (o) => { const x = [person(o), ...ends(o)].map(([a, b]) => a / b); return x.every((y) => y >= 1.05) || x.every((y) => y <= 1 / 1.05); };
  /** The person's own minutes for the whole of the connected tasks. */
  const own = (label, two, o) => ({ label, open: !surely(o), values: { tool: { v: two[0] * l.n, text: minutes(two[0] * l.n) }, vibe: { v: two[1] * l.n, text: minutes(two[1] * l.n) } } });
  // Under the rule the newest delivery ran under: an older rule's result says nothing of this one's.
  const pooled = [mine, theirs].map((all) => { const same = all.filter((x) => x.d.protocol === all[0].d.protocol); return { right: same.reduce((a, x) => a + x.d.solvedOnMain, 0), n: same.reduce((a, x) => a + x.d.n, 0), runs: same.length }; });
  /** The person's minutes for the connected tasks, from a quick to a slow person. */
  const upTo = (i) => { const [a, b] = ends({}).map((two) => Math.round(two[i] * l.n)).sort((x, y) => x - y); return a === b ? same(`${a}`) : T(`${a} to ${b}`, `${a}–${b}`); };
  // How often each unclear task was given, where that is one number for all of them.
  const given = [...new Set(gap.tasks.map((t) => gap.at(t, arm).length))];
  const each = given.length === 1 ? given[0] : null;
  /**
   * What the same attention gets done: a line per side through what it delivered, up to the
   * attention the side that needs more gave to it. Only right tasks count, by the share over
   * every run, so a side that is not checked carries its wrong ones.
   */
  const rightOf = pooled.map((p) => (l.n * p.right) / p.n);
  const upToMinutes = Math.max(...plain, ...tried) * l.n;
  const atEnd = upToMinutes / plain[0];
  const hours = Math.max(1, Math.round((big[0].done * atEnd) / l.n / 60));
  const reachLine = (id, label, min) => ({ id, label, at: [min * l.n, rightOf[id === 'tool' ? 0 : 1]] });
  const name = spec.tool.short ?? spec.tool.name;
  const sameTime = {
    title: T('What the same attention gets done', 'Aynı süreyi ayıran kişi kaç görev bitiriyor'),
    note: T(`An estimate. The dots are where the ${l.n} connected tasks were delivered; the dashed lines carry the same rate on, as long as tasks of this kind are ready. Only tasks done right count. The horizontal axis is the time the person gives, not the clock: ${name} works on by itself, and on one computer would need about ${hours} ${hours === 1 ? 'hour' : 'hours'} to reach the end of its top line.`, `Tahmin. Noktalar, birbirine bağlı ${l.n} görevin teslim edildiği yer; kesikli çizgiler, sırada bu türden hazır görev oldukça aynı hız sürerse ne olacağını gösteriyor. Yalnızca doğru biten görevler sayılıyor. Yatay eksen kişinin ayırdığı süre, geçen toplam süre değil: ${name} kendi başına çalışmayı sürdürüyor ve en üstteki çizginin sonuna varması tek bilgisayarda yaklaşık ${hours} saat alıyor.`),
    charts: [{
      type: 'reach', title: T('Tasks done right', 'Doğru biten görev sayısı'), unit: T('min', 'dk'), x: T("Minutes of the person's attention", 'Kişinin ayırdığı süre (dakika)'),
      data: [
        reachLine('tool', T(`${name}, results not checked`, `${name}, sonuçlar kontrol edilmezse`), plain[0]),
        ...(looked ? [] : [reachLine('tool', T(`${name}, every result checked`, `${name}, her sonuç kontrol edilirse`), tried[0])]),
        reachLine('vibe', same('vibe coding'), plain[1]),
      ],
    }],
  };
  const writes = minutes(Math.round(written[0] - tried[0]));
  const latest = mine.length + theirs.length > 2;
  const ofRuns = (p) => T(`${p.right} of ${p.n} (${p.runs} ${p.runs === 1 ? 'run' : 'runs'})`, `${p.right} / ${p.n} (${p.runs} deneme)`);
  const share = (a, n) => Math.round((100 * a) / n);
  const waits = one.waiting ? T(` ${one.waiting} more ${one.waiting === 1 ? 'is' : 'are'} still to run.`, ` ${one.waiting} görev daha koşulacak.`) : T('', '');
  const tests = (d) => (d.mainGreen ? T('all pass', 'hepsi geçiyor') : T('some fail', 'kalan var'));
  const short = spec.tool.short ?? spec.tool.name;
  const [ours, others] = sides.map((x) => x.length);
  const averages = ours + others > 2
    ? T(`, averaged over the runs with the newest model setting (${ours} with ${short}, ${others} with vibe coding)`, `; en son model ayarıyla yapılan denemelerin ortalaması (deneme sayısı: ${short} ${ours}, vibe coding ${others})`)
    : T('', '');
  // The two lines every bar has, said where the bars are.
  const lines = T(`"${l.n} tasks" is all the connected tasks together${averages.en}. "One task" is the average of the ${one.tasks.length} separate tasks.`, `“${l.n} görev”, birbirine bağlı görevlerin tamamı${averages.tr}. “Tek görev”, bağımsız ${one.tasks.length} görevin ortalaması.`);

  return {
    langs: ['en', 'tr'],
    title: T(`${spec.tool.name} vs Claude vibe coding`, `${spec.tool.name} ile Claude vibe coding karşılaştırması`),
    subtitle: spec.subtitle ? T(`${spec.date}. ${say(spec.subtitle, 'en')}`, `${spec.date}. ${say(spec.subtitle, 'tr')}`) : spec.date,
    verdict: spec.verdict,
    series: [
      { id: 'tool', name: spec.tool.name, ...(spec.tool.paint ? { paint: spec.tool.paint } : {}), ...(spec.tool.sub ? { sub: spec.tool.sub } : {}), short: spec.tool.short ?? spec.tool.name },
      { id: 'vibe', name: 'Claude vibe coding', paint: 'claude', sub: T('the person works with Claude Code in one session, tries the app after each step and says what is wrong', 'kişi tek bir oturumda Claude Code ile çalışır, her adımda uygulamayı dener ve neyin yanlış olduğunu söyler'), short: 'vibe coding' },
    ],
    // Only what has a reference of its own is a score: the hidden tests, and the fact that is known to be missing.
    stone: {
      series: ['tool', 'vibe'],
      rows: [
        { name: T(`${l.n} connected tasks`, `Birbirine bağlı ${l.n} görev`), what: T(`Features of one app that build on each other. How many pass hidden tests in the finished app${latest ? ", in each side's latest run" : ''}?`, `Aynı uygulamada birbirinin üzerine kurulan özellikler. ${latest ? 'Her tarafın son denemesinde bitmiş' : 'Bitmiş'} uygulamada kaçı gizli testleri geçiyor?`),
          values: { tool: { v: share(l.solvedOnMain, l.n), count: of(l.solvedOnMain, l.n) }, vibe: { v: share(v.solvedOnMain, v.n), count: of(v.solvedOnMain, v.n) } } },
        { name: T(`${one.tasks.length} separate tasks`, `Birbirinden bağımsız ${one.tasks.length} görev`), what: T(`Changes to an app that already works, one at a time. How many pass hidden tests?${waits.en}`, `Zaten çalışan bir uygulamada tek seferde bir değişiklik. Kaçı gizli testleri geçiyor?${waits.tr}`),
          values: { tool: { v: share(right(one.tool), one.tool.length), count: of(right(one.tool), one.tool.length) }, vibe: { v: share(right(one.vibe), one.vibe.length), count: of(right(one.vibe), one.vibe.length) } } },
        { name: T('Asking when a task is unclear', 'Belirsiz görevde soru sormak'), what: T(`${gap.tasks.length} tasks that leave something out or contradict themselves${each ? `, given ${each} times each` : ''}. Does the tool ask before it writes code?`, `Bir bilgisi eksik ya da kendisiyle çelişen ${gap.tasks.length} görev${each ? `, her biri ${each} kez verildi` : ''}. Araç kod yazmadan önce soruyor mu?`),
          values: { tool: { v: share(count(gap.tool, asked), gap.tool.length), count: of(count(gap.tool, asked), gap.tool.length) }, vibe: { v: share(count(gap.vibe, asked), gap.vibe.length), count: of(count(gap.vibe, asked), gap.vibe.length) } } },
      ],
    },
    sections: [
      sameTime,
      { title: T('Checks on the finished app', 'Bitmiş uygulamanın kontrolü'), note: T('Everywhere on this page, right means that the hidden tests pass. Neither side could see them, and what a tool says of its own work does not count.', 'Bu sayfanın her yerinde doğru, gizli testlerin geçmesi demek. Bu testleri iki taraf da göremedi; aracın kendi işi için söylediği sayılmıyor.'), charts: [], rows: [
        ...(l.journeys && v.journeys ? [more(T('User journeys that work from start to finish', 'Baştan sona çalışan kullanıcı akışı'), l.journeys.worked, v.journeys.worked, l.journeys.of, T(`each uses several of the ${l.n} connected tasks`, `her akış, birbirine bağlı ${l.n} görevden birkaçını birlikte kullanıyor`))] : []),
        // Neither side is marked while they had a different number of runs: more runs are more chances to get one wrong.
        ...(latest ? [row(T(`The ${l.n} connected tasks, all runs together`, `Birbirine bağlı ${l.n} görev, bütün denemeler birlikte`), ofRuns(pooled[0]), ofRuns(pooled[1]), { sub: T(`every run does the same ${l.n} tasks again from the start; runs with another model setting count too`, `her denemede aynı ${l.n} görev baştan yapılıyor; model ayarı farklı denemeler de sayılıyor`), best: pooled[0].runs !== pooled[1].runs || pooled[0].right === pooled[1].right ? undefined : [pooled[0].right > pooled[1].right ? 'tool' : 'vibe'] })] : []),
        row(T('Tests the project already had', 'Projede önceden var olan testler'), tests(l), tests(v), { best: l.mainGreen === v.mainGreen ? undefined : [l.mainGreen ? 'tool' : 'vibe'] }),
      ] },
      { title: T('What it asks of the person', 'Kişiye düşen iş'), note: T(`Waiting is not counted, because both sides can notify the person when they are needed. ${lines.en}`, `Bekleme süresi sayılmıyor, çünkü iki taraf da kişiye ihtiyaç olunca bildirim gönderebiliyor. ${lines.tr}`), measures: [
        measure('steps', times, T('How often the person steps in', 'Kişi kaç kez devreye giriyor'), T('less often with {name}', '{name} ile daha az'), { what: T('To give a task, answer a question or try the app.', 'Görev vermek, soru cevaplamak ya da uygulamayı denemek için.') }),
        { name: T(`The person's attention for the ${l.n} connected tasks`, `Kişinin birbirine bağlı ${l.n} göreve ayırdığı süre`), what: T(`An estimate; nobody was timed. What the person had to read, click and write, at average human speed. ${looked ? '' : `First with nobody checking what ${short} delivers, then with every result checked.`}`.trim(), `Tahmin; kimsenin süresi ölçülmedi. Kişinin okuması, tıklaması ve yazması gerekenler, ortalama bir insan hızıyla. ${looked ? '' : `Önce ${short} sonuçlarını kimse kontrol etmezken, sonra her sonuç kontrol edilirken.`}`.trim()), rough: true, better: T('less with {name}', '{name} ile daha az'), rows: [
          own(T('no checks', 'kontrol yok'), plain, {}), own(T('all checked', 'kontrol var'), tried, { tried: true }),
        ] },
      ], rows: [
        row(T("The person's attention per task if they also write the task description by hand", 'Görev açıklamasını da kişi yazarsa görev başına ayırdığı süre'), minutes(written[0]), minutes(written[1]), { sub: T(`Every other figure takes the description as already written. Writing it takes about ${say(writes, 'en')} on either side; every result is checked here.`, `Diğer bütün rakamlar açıklamayı hazır sayıyor. Açıklamayı yazmak iki tarafta da yaklaşık ${say(writes, 'tr')} sürüyor; burada her sonuç kontrol ediliyor.`) }),
      ] },
      { title: T('Time and cost', 'Süre ve maliyet'), note: lines, measures: [
        measure('done', minutes, T('Time', 'Süre'), T('faster with {name}', '{name} ile daha hızlı'), { what: T('Until the finished result, with an AI model in the place of the person. A real person reads and clicks more slowly, so with one it takes longer.', 'Bitmiş sonuca kadar; kişinin yerinde bir yapay zekâ modeli vardı. Gerçek bir kişi daha yavaş okuyup tıkladığı için onunla daha uzun sürer.') }),
        measure('cost', money, T('Cost', 'Maliyet'), T('cheaper with {name}', '{name} ile daha ucuz'), { what: T(`The use of Claude at list price. What ${short} itself costs is not included.`, `Claude kullanımının liste fiyatı. ${short} ücreti dahil değil.`) }),
      ] },
      { title: T('The unclear tasks, one by one', 'Belirsiz görevler, tek tek'), note: T('Each row is one task: what was missing or unclear, and how many times the tool asked before it wrote code.', 'Her satır bir görev: neyin eksik ya da belirsiz olduğu ve aracın kod yazmadan önce kaç kez soru sorduğu.'), charts: [], rows: gap.tasks.map((t) => {
        const [a, b] = [gap.at(t, arm), gap.at(t, VIBE)];
        return more(spec.gapNames?.[t] ?? gap.title(t), count(a, asked), count(b, asked), a.length);
      }) },
    ],
    notes: [
      T('The AI model that played the person is the same on both sides. Its own cost is not included.', 'Kişiyi canlandıran yapay zekâ modeli iki tarafta da aynı. Bu modelin maliyeti dahil değil.'),
      T(`The minutes of attention are for an average person; where results are checked, they are checked as briefly as the AI model did it. For a quicker or a slower person the ${l.n} tasks take ${say(upTo(0), 'en')} minutes with ${short}, nothing checked, and ${say(upTo(1), 'en')} with vibe coding. Someone who tries every requirement needs longer on both sides, so these minutes compare the two sides and do not say how many tasks fit in a day.`, `Kişinin ayırdığı süre, ortalama bir insana göre hesaplandı; sonuçları kontrol ederken yapay zekâ modeli kadar kısa baktığı varsayıldı. Daha hızlı ya da daha yavaş bir insanda ${l.n} görev, ${short} ile kontrolsüz ${say(upTo(0), 'tr')} dakika, vibe coding ile ${say(upTo(1), 'tr')} dakika alıyor. Görevde istenen her şeyi tek tek deneyen biri iki tarafta da daha uzun zaman harcar; bu yüzden bu süreler iki tarafı karşılaştırır, bir güne kaç görev sığacağını göstermez.`),
      ...(spec.notes ?? []),
    ],
    ...(spec.footer ? { footer: spec.footer } : {}),
  };
}

/** What a second grading of a delivery changed: its tasks, its journeys and the project's own tests. */
function changedIn({ id, d }, arm) {
  if (!d.regraded) return [];
  const works = (x) => (x === true ? 'works' : x === false ? 'fails' : 'not graded');
  const tests = (x) => (x ? 'pass' : 'fail');
  const was = d.regraded;
  const before = (list, key, k) => list?.find((x) => x[key] === k);
  return [
    ...d.perTask.map((t) => [t.task, before(was.perTask, 'task', t.task)?.outcome, t.outcome]),
    ['the app starts', works(was.journeys?.appStarts), works(d.journeys?.appStarts)],
    ...(d.journeys?.each ?? []).map((j) => [`journey ${j.id}`, works(before(was.journeys?.each, 'id', j.id)?.works), works(j.works)]),
    ["the project's own tests", tests(was.mainGreen), tests(d.mainGreen)],
  ].filter(([, a, b]) => a !== b).map(([what, a, b]) => `${what}, ${arm} delivery ${id} #${d.repeat}: ${a}, now ${b}`);
}

/** The results a corrected check changed, by task, delivery and journey: for whoever makes the report, not for its page. */
export function regradedResults(spec, root) {
  const { one, gap } = singles(spec, root);
  return [
    ...[...one.tool, ...one.vibe, ...gap.tool, ...gap.vibe].filter((a) => a.regraded && a.regraded !== a.outcome).map((a) => `${a.task}, ${a.arm} #${a.n}: ${a.regraded}, now ${a.outcome}`),
    ...[[spec.delivery.tool, spec.tool.arm], [spec.delivery.vibe, VIBE]].flatMap(([ids, arm]) => deliveries(root, ids, arm).flatMap((x) => changedIn(x, arm))),
  ];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [specPath, outPath] = process.argv.slice(2);
  if (!specPath || !outPath) {
    console.error('usage: node scripts/standing-report.mjs <report.json> <out.html>');
    process.exit(2);
  }
  const spec = read(specPath);
  const here = join(dirname(fileURLToPath(import.meta.url)), '..');
  const root = resolve(dirname(specPath), spec.runs ?? '..');
  const data = build(spec, root);
  writeFileSync(outPath, render(readFileSync(join(here, 'templates', 'summary-report.html'), 'utf8'), data));
  for (const r of data.stone.rows) console.log(`${r.name.en}: ${r.values.tool.v}% and ${r.values.vibe.v}%`);
  for (const x of regradedResults(spec, root)) console.log(`graded again: ${x}`);
  for (const x of leftOut(spec, root)) console.warn(`not in the report: ${x}`);
  console.log(`wrote ${outPath}`);
}
