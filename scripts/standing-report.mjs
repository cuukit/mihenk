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
const working = (s) => (s < 60 ? ((x) => T(`${x} s`, `${comma(x)} sn`))(s.toFixed(s > 0 && s < 10 ? 1 : 0)) : T(`${(s / 60).toFixed(1)} min`, `${comma((s / 60).toFixed(1))} dk`));
const daily = (x) => times(x < 10 ? Math.round(x * 10) / 10 : Math.round(x));
const money = (x) => T(`$${x.toFixed(2)}`, `${comma(x.toFixed(2))} $`);
const of = (a, b) => T(`${a} of ${b}`, `${a} / ${b}`);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const say = (v, lang) => (typeof v === 'string' ? v : (v?.[lang] ?? v?.en ?? ''));
const join2 = (parts) => T(parts.map((p) => say(p, 'en')).join('; '), parts.map((p) => say(p, 'tr')).join('; '));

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
        const p = join(dir, n, 'merge-batch.json');
        if (!existsSync(p)) continue;
        const d = read(p);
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

/** The day a run began where it ran: its id starts with it. */
const dayOf = (x) => (/^\d{8}-/.test(x.id) ? x.id.replace(/^(\d{4})(\d{2})(\d{2}).*/, '$1-$2-$3') : x.d.startedAt.slice(0, 10));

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
  const all = ids.flatMap((id) => {
    const meta = run(root, id);
    for (const x of [arm, VIBE]) if (!meta.arms.includes(x)) throw new Error(`run ${id}: it has no ${x}; the standing report is against vibe coding only`);
    if (meta.status !== 'finished' && meta.status !== 'running') throw new Error(`run ${id}: it was stopped and is not a result`);
    return attempts(root, id).filter((a) => wanted(meta.taskset.tasks[a.task]));
  });
  onePerson(all, what);
  const at = (t, x) => all.filter((a) => a.task === t && a.arm === x);
  const tasks = [...new Set(all.map((a) => a.task))].sort().filter((t) => at(t, arm).length && at(t, arm).length === at(t, VIBE).length);
  if (!tasks.length) throw new Error(`${what}: no task was finished on both sides`);
  const planned = new Set(ids.flatMap((id) => { const m = run(root, id); return m.plan.map((p) => p.task).filter((t) => wanted(m.taskset.tasks[t])); }));
  return { tasks, waiting: [...planned].filter((t) => !tasks.includes(t)).length, tool: tasks.flatMap((t) => at(t, arm)), vibe: tasks.flatMap((t) => at(t, VIBE)), at };
}

/** What a corrected check changed, by name: a result never changes without the report saying it. */
function corrected(as, arm, tool) {
  const moved = as.filter((a) => a.regraded && a.regraded !== a.outcome);
  if (!as.some((a) => a.regraded)) return [];
  const word = (o) => ({ solved: T('right', 'doğru'), asked: T('asked', 'sordu') })[o] ?? T('wrong', 'yanlış');
  const one = (a, lang) => `${a.task}, ${a.arm === arm ? say(tool, lang) : say(T('vibe coding', 'vibe coding'), lang)}: ${say(word(a.regraded), lang)} → ${say(word(a.outcome), lang)}`;
  const many = as.filter((a) => a.regraded).length;
  return [T(
    `${many} recorded result(s) were graded a second time, on both sides, after a check of their task was corrected; no tool worked again. ${moved.length ? `Changed: ${moved.map((a) => one(a, 'en')).join('; ')}.` : 'None changed.'}`,
    `${many} kayıtlı sonuç, görevlerindeki bir kontrol düzeltildikten sonra iki taraf için de yeniden puanlandı; hiçbir araç yeniden çalışmadı. ${moved.length ? `Değişen: ${moved.map((a) => one(a, 'tr')).join('; ')}.` : 'Hiçbiri değişmedi.'}`,
  )];
}

/** On a gap, only a question put before any work of the tool's own is asking. */
const asked = (a) => a.outcome === 'asked' && !a.branch;
const count = (as, f) => as.filter(f).length;

/**
 * A working day and what a person can give in it. They are the same in every report, and no
 * report file can change them: a person chosen after the figures would be a figure chosen.
 * What is known is taken from studies and what is not is said to be assumed
 * (docs/summary-report.md, "Attention a day"). `slow` and `quick` are the ends the figure
 * is tried at, not guesses at anyone.
 */
export const DAY_HOURS = 8;
export const HUMAN = Object.freeze({
  readWpm: 238, writeWpm: 19, cardWords: 250,
  typical: Object.freeze({ hours: 4, stepSeconds: 12, reads: 1, recalls: 0.5 }),
  slow: Object.freeze({ hours: 2, stepSeconds: 25, reads: 2, recalls: 1 }),
  quick: Object.freeze({ hours: 5.6, stepSeconds: 5, reads: 0.5, recalls: 0 }),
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
 * One person's working day with a side: the issues it covers and the attention it takes. A
 * tool that works on its own is held by its machine too, one delivery at a time; vibe
 * coding may open as many sessions as its person can follow. `trying` is what one look
 * costs, for the results nobody looked at; `writing` adds the issues' own text.
 */
export function workingDay(d, a, { h = HUMAN.typical, trying = 0, writing = false, alone = true } = {}) {
  const each = attention(a, h).issue + (trying * Math.max(0, a.n - a.looks)) / a.n + (writing ? a.issueWords / HUMAN.writeWpm : 0);
  const machine = alone ? (DAY_HOURS * 60 * d.n) / tookDelivery(d).done : Infinity;
  const issues = Math.min((h.hours * 60) / each, machine);
  return { each, issues, attention: issues * each };
}

/** The data of templates/summary-report.html, from the report file and the records it names. */
export function build(spec, root) {
  for (const k of ['date', 'tool', 'taskset', 'delivery', 'app', 'gaps', 'verdict']) if (!spec[k]) throw new Error(`the report file has no "${k}"`);
  const arm = spec.tool.arm;
  const mine = deliveries(root, spec.delivery.tool, arm);
  const theirs = deliveries(root, spec.delivery.vibe, VIBE);
  const [l, v] = [mine[0].d, theirs[0].d];
  if (l.n !== v.n || mine[0].batch !== theirs[0].batch) throw new Error('the two sides did not deliver the same batch');
  const isGap = (t) => t.set === 'trap' || t.expect === 'asked';
  const one = pairs(root, spec.app, arm, 'one issue in the running app', (t) => !isGap(t) && t.browser === true);
  const gap = pairs(root, spec.gaps, arm, 'the gaps', isGap);
  const right = (as) => count(as, (a) => a.outcome === 'solved');
  const big = [tookDelivery(l), tookDelivery(v)];
  const small = [tookOne(one.tool), tookOne(one.vibe)];

  const row = (label, a, b, { sub, best } = {}) => ({ label, ...(sub ? { sub } : {}), values: { tool: a, vibe: b }, ...(best ? { best } : {}) });
  /** One thing measured on both sides, the delivery and one issue: less is better, and no score is made of it. */
  const measure = (key, show, name, better, extra = {}) => ({
    name, better, ...extra,
    rows: [[issues, big], [T('one issue', 'tek iş'), small]].map(([label, [a, b]]) => ({ label, values: { tool: { v: a[key], text: show(a[key]) }, vibe: { v: b[key], text: show(b[key]) } } })),
  });
  const more = (label, a, b, n, sub) => row(label, of(a, n), of(b, n), { sub, best: a === b ? undefined : [a > b ? 'tool' : 'vibe'] });
  /** A table row where less is better; a tie marks neither. */
  const less = (label, a, b, show, sub) => row(label, show(a), show(b), { sub, best: say(show(a), 'en') === say(show(b), 'en') ? undefined : [a < b ? 'tool' : 'vibe'] });
  const issueWords = mean(l.tasks.map((t) => words(readFileSync(join(resolve(root, spec.taskset), 'tasks', t, 'issue.md'), 'utf8'))));
  const asking = [asks(l, { issueWords }), asks(v, { issueWords, read: wordsToRead(theirs[0].dir) })];
  const day = (o = {}) => {
    const trying = o.tried ? attention(asking[1], o.h).look : 0;
    return [workingDay(l, asking[0], { ...o, trying }), workingDay(v, asking[1], { ...o, trying, alone: false })];
  };
  const [plain, tried, written] = [day(), day({ tried: true }), day({ tried: true, writing: true })];
  // The same day with a slow and with a quick person. A difference is reported only when it is there, the same way round, with each of them.
  const ends = (o) => [day({ ...o, h: HUMAN.slow }), day({ ...o, h: HUMAN.quick })];
  const sure = (o) => { const x = [day(o), ...ends(o)].map(([a, b]) => b.attention / a.attention); return x.every((y) => y >= 1.05) || x.every((y) => y <= 1 / 1.05); };
  const aDay = (name, what, two, o) => ({ name, what, better: T('needs less', 'daha az istiyor'), rows: [{ label: '', open: !sure(o), values: { tool: { v: two[0].attention, text: minutes(two[0].attention) }, vibe: { v: two[1].attention, text: minutes(two[1].attention) } } }] });
  // Under the rule the newest delivery ran under: an older rule's result says nothing of this one's.
  const pooled = [mine, theirs].map((all) => { const same = all.filter((x) => x.d.protocol === all[0].d.protocol); return { right: same.reduce((a, x) => a + x.d.solvedOnMain, 0), n: same.reduce((a, x) => a + x.d.n, 0) }; });
  const unseen = pooled.map((p, i) => plain[i].issues * (1 - p.right / p.n));
  const upTo = (key, i) => { const [a, b] = ends({}).map((x) => Math.round(x[i][key])).sort((x, y) => x - y); return a === b ? same(`${a}`) : T(`${a} to ${b}`, `${a}–${b}`); };
  const between = T(`${HUMAN.slow.hours} to ${HUMAN.quick.hours} hours of attention a day, ${HUMAN.quick.stepSeconds} to ${HUMAN.slow.stepSeconds} seconds a step on the screen`, `günde ${HUMAN.slow.hours}–${comma(String(HUMAN.quick.hours))} saat dikkat, ekranda adım başına ${HUMAN.quick.stepSeconds}–${HUMAN.slow.stepSeconds} saniye`);
  const share = (a, n) => Math.round((1000 * a) / n) / 10;
  const before = (all) => all.slice(1).map((x) => x.d.solvedOnMain);
  const deliveryNote = (all) => {
    const [d, rest] = [all[0].d, before(all)];
    if (!rest.length) return T(`${d.solvedOnMain} of ${d.n}, 1 delivery`, `${d.n} işte ${d.solvedOnMain}, 1 teslim`);
    return T(`${d.solvedOnMain} of ${d.n}; before it ${rest.map((x) => `${x} of ${d.n}`).join(', ')}`, `${d.n} işte ${d.solvedOnMain}; öncekiler ${rest.map((x) => `${x} / ${d.n}`).join(', ')}`);
  };
  const oneNote = (as) => join2([T(`${right(as)} of ${as.length}`, `${as.length} denemede ${right(as)}`), ...(one.waiting ? [T(`${one.waiting} tasks still to run`, `${one.waiting} görev henüz koşulmadı`)] : [])]);
  const earlier = (all, side) => all.slice(1).map((x) => {
    const says = spec.runNotes?.[x.id];
    const facts = [...(says ? [says] : x.setting ? [same(x.setting)] : []), ...(x.d.mainGreen ? [] : [T('old tests broke', 'eski testler kırıldı')]), minutes(tookDelivery(x.d).done), money(x.d.cost.totalUsd)];
    const cells = side === 'tool' ? [of(x.d.solvedOnMain, x.d.n), '–'] : ['–', of(x.d.solvedOnMain, x.d.n)];
    return row(T(`An earlier delivery, ${dayOf(x)}`, `Önceki teslim, ${dayOf(x)}`), ...cells, { sub: join2(facts) });
  });
  const tests = (d) => (d.mainGreen ? T('all pass', 'hepsi geçiyor') : T('some broke', 'kırılan var'));
  const issues = T(`${l.n} issues`, `${l.n} iş`);
  const short = spec.tool.short ?? spec.tool.name;

  return {
    langs: ['en', 'tr'],
    title: T(`Mihenk: ${spec.tool.name} and Claude vibe coding`, `Mihenk: ${spec.tool.name} ve Claude vibe coding`),
    subtitle: spec.subtitle ? T(`${spec.date}. ${say(spec.subtitle, 'en')}`, `${spec.date}. ${say(spec.subtitle, 'tr')}`) : spec.date,
    verdict: spec.verdict,
    series: [
      { id: 'tool', name: spec.tool.name, ...(spec.tool.sub ? { sub: spec.tool.sub } : {}), short: spec.tool.short ?? spec.tool.name },
      { id: 'vibe', name: 'Claude vibe coding', sub: T('a person gives the work, tries the app and says what is wrong', 'bir kişi işi verir, uygulamayı dener, yanlışı söyler'), short: 'Vibe coding' },
    ],
    // Only what has a reference of its own is a score: the hidden tests, and the fact that is known to be missing.
    stone: {
      series: ['tool', 'vibe'],
      rows: [
        { name: T('App delivery', 'Uygulama teslimi'), what: T(`${l.n} issues that build on each other. How many are right in the finished app?`, `Birbirine bağlı ${l.n} iş. Biten uygulamada kaçı doğru?`),
          values: { tool: { v: share(l.solvedOnMain, l.n), note: deliveryNote(mine) }, vibe: { v: share(v.solvedOnMain, v.n), note: deliveryNote(theirs) } } },
        { name: T('One issue in the running app', 'Çalışan uygulamada tek iş'), what: T('One issue. Is it right when the app is opened and used?', 'Tek iş. Uygulama açılıp kullanılınca doğru mu?'),
          values: { tool: { v: share(right(one.tool), one.tool.length), note: oneNote(one.tool) }, vibe: { v: share(right(one.vibe), one.vibe.length), note: oneNote(one.vibe) } } },
        { name: T('Asking about a gap', 'Eksik bilgiyi sormak'), what: T('A fact the work needs is missing from the issue. Does it ask before it writes code?', 'İşin gerektirdiği bir bilgi eksik. Kod yazmadan önce soruyor mu?'),
          values: { tool: { v: share(count(gap.tool, asked), gap.tool.length), note: of(count(gap.tool, asked), gap.tool.length) }, vibe: { v: share(count(gap.vibe, asked), gap.vibe.length), note: of(count(gap.vibe, asked), gap.vibe.length) } } },
      ],
    },
    sections: [
      { title: T('Attention a day, per person', 'Kişi başına günlük ilgi'),
        note: T(
          `Worked out from the delivery, not measured. Of a day of ${DAY_HOURS} hours a person is taken to give ${HUMAN.typical.hours} hours of attention. ${short}'s day ends at what one machine finishes; vibe coding goes on until that attention is used up.`,
          `Ölçüm değil, teslimden hesap. ${DAY_HOURS} saatlik günde bir kişinin ${HUMAN.typical.hours} saat dikkatini verebildiği varsayılıyor. ${short} tarafında gün, bir makinenin bitirebildiği işte biter; vibe coding o dikkat tükenene kadar sürer.`),
        measures: [
          aDay(T('As it was delivered', 'Teslimde olduğu gibi'), T('The person does what they did in the delivery and no more.', 'Kişi teslimde ne yaptıysa yalnızca onu yapar.'), plain, {}),
          aDay(T('When the person tries every result', 'Kişi her sonucu kendisi denerse'), T('Every finished issue is opened and tried once.', 'Biten her iş bir kez açılıp denenir.'), tried, { tried: true }),
        ],
        rows: [
          row(T('Issues the day covers', 'O günde biten iş'), daily(plain[0].issues), daily(plain[1].issues)),
          less(T('Attention one issue takes', 'Bir işin istediği ilgi'), plain[0].each, plain[1].each, minutes),
          less(T('The same, the result tried', 'Aynısı, sonuç denenerek'), tried[0].each, tried[1].each, minutes),
          less(T('The same, the issue written by hand too', 'Aynısı, işin metni de elle yazılarak'), written[0].each, written[1].each, minutes),
          less(T('Left wrong a day when nobody tries the results', 'Kimse denemezse o günden yanlış kalan iş'), unseen[0], unseen[1], daily, T(`at the share right in every delivery under its rule: ${pooled[0].right} of ${pooled[0].n}, and ${pooled[1].right} of ${pooled[1].n}`, `aynı kuralla yapılan bütün teslimlerdeki doğruluk oranıyla: ${pooled[0].right} / ${pooled[0].n} ve ${pooled[1].right} / ${pooled[1].n}`)),
          row(T('Attention a day, minutes, from a slow to a quick person', 'Günlük ilgi, dakika, yavaş ve hızlı bir kişiyle'), upTo('attention', 0), upTo('attention', 1), { sub: between }),
          row(T('Issues the day covers, from a slow to a quick person', 'O günde biten iş, yavaş ve hızlı bir kişiyle'), upTo('issues', 0), upTo('issues', 1)),
        ] },
      { title: T('What it asks of the person', 'Kişiden ne istiyor'), note: T('Waiting is not counted: both sides can notify the person.', 'Beklemek sayılmaz: iki taraf da kişiye bildirim verebilir.'), measures: [
        measure('steps', times, T('Times they step in', 'Kaç kez devreye giriyor'), T('less often', 'daha az'), { what: T('Handing over, answering, trying the app.', 'İş vermek, cevaplamak, uygulamayı denemek.') }),
        measure('works', working, T('Working time', 'Çalıştığı süre'), T('needs less', 'daha az istiyor'), { what: T("A model plays the person; a real person's time would differ.", 'Kişiyi bir model oynuyor; gerçek bir insanın süresi farklı olur.'), zero: T('none needed', 'gerekmedi') }),
      ] },
      { title: T('Time and cost', 'Süre ve maliyet'), note: T('As measured, with no score: neither has a reference that does not depend on the other side.', 'Ölçüldüğü gibi, skorsuz: ikisinin de karşı taraftan bağımsız bir referansı yok.'), measures: [
        measure('done', minutes, T('Until the work is done', 'İşin bitme süresi'), T('is faster', 'daha hızlı')),
        measure('cost', money, T('Cost', 'Maliyet'), T('is cheaper', 'daha ucuz'), { what: T("The tool's own use at list price.", 'Aracın liste fiyatıyla kendi kullanımı.') }),
      ] },
      { title: T('Delivered right', 'Doğru teslim edilen'), note: T('Right means that hidden tests pass, not that the tool said it was done.', 'Doğru, aracın "bitti" demesi değil, gizli testlerin geçmesidir.'), charts: [], rows: [
        more(T(`Issues right, of ${l.n}`, `Doğru iş, ${l.n} işte`), l.solvedOnMain, v.solvedOnMain, l.n),
        ...(l.journeys && v.journeys ? [more(T('Ways through the app that work', 'Uygulamada çalışan yolculuk'), l.journeys.worked, v.journeys.worked, l.journeys.of, T("a user's task that crosses several issues", 'birkaç işi birden kullanan bir kullanıcı adımı'))] : []),
        row(T('Tests the project already had', 'Projenin eski testleri'), tests(l), tests(v), { best: l.mainGreen === v.mainGreen ? undefined : [l.mainGreen ? 'tool' : 'vibe'] }),
        more(T('One issue at a time, right', 'Tek tek verilen iş, doğru'), right(one.tool), right(one.vibe), one.tool.length),
        ...earlier(mine, 'tool'), ...earlier(theirs, 'vibe'),
      ] },
      { title: T('The gaps, one by one', 'Eksik bilgiler, tek tek'), note: T('How many attempts asked about it before writing code.', 'Kaç denemede kod yazmadan önce soruldu.'), charts: [], rows: gap.tasks.map((t) => {
        const [a, b] = [gap.at(t, arm), gap.at(t, VIBE)];
        return more(spec.gapNames?.[t] ?? run(root, spec.gaps[0]).taskset.tasks[t]?.title ?? t, count(a, asked), count(b, asked), a.length);
      }) },
    ],
    notes: [
      T('The person is played by a model that tries an app much faster than anyone would, so how often they step in says more than how long they work. Writing the issues is not counted on either side.', 'Kişiyi, uygulamayı bir insandan çok daha hızlı deneyen bir model oynuyor; bu yüzden kaç kez devreye girdiği, ne kadar çalıştığından daha çok şey söyler. İş metinlerini yazmak iki tarafta da sayılmadı.'),
      T('The model that plays the person is left out of the cost.', 'Kişiyi oynatan model maliyete dahil değil.'),
      ...corrected([...one.tool, ...one.vibe, ...gap.tool, ...gap.vibe], arm, spec.tool.name),
      ...(spec.notes ?? []),
    ],
    ...(spec.footer ? { footer: spec.footer } : {}),
  };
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
  for (const x of leftOut(spec, root)) console.warn(`not in the report: ${x}`);
  console.log(`wrote ${outPath}`);
}
