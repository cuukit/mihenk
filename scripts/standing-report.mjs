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

/** The attempts of a run, one per task, arm and repeat. */
function attempts(root, id) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name === 'attempt.json') out.push(read(join(dir, e.name)));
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
        out.push({ id, batch, setting: meta.models?.setting?.description ?? meta.models?.name ?? '', d });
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

/** On a gap, only a question put before any work of the tool's own is asking. */
const asked = (a) => a.outcome === 'asked' && !a.branch;
const count = (as, f) => as.filter(f).length;

/**
 * The team of the projection. It is the same in every report, and no report file can
 * change it: a team chosen after the figures would be a figure chosen.
 */
export const TEAM = Object.freeze({ people: 7, months: 6, daysAMonth: 21, hoursADay: 8 });

/**
 * What that team would have at the end if every working hour went at the pace of one
 * delivery, each person on a machine of their own and work always waiting. A projection:
 * writing the issues, reading the result and everything else a team does are not in it.
 */
export function projection(d) {
  const took = tookDelivery(d);
  const days = TEAM.people * TEAM.months * TEAM.daysAMonth;
  const deliveries = (days * TEAM.hoursADay * 60) / took.done;
  return {
    right: deliveries * d.solvedOnMain,
    wrong: deliveries * Math.max(0, d.merged - d.solvedOnMain),
    rightADay: (deliveries * d.solvedOnMain) / days,
    stepsADay: (deliveries * took.steps) / days,
    cost: deliveries * took.cost,
  };
}

/** Three figures that count: a projection is not known any closer. */
const round3 = (x) => (x === 0 ? 0 : Number(x.toPrecision(3)));
const whole = (x) => { const s = String(Math.round(round3(x))).replace(/\B(?=(\d{3})+$)/g, ','); return T(s, s.replace(/,/g, '.')); };
const dollars = (x) => { const s = whole(x); return T(`$${s.en}`, `${s.tr} $`); };

/** The data of templates/summary-report.html, from the report file and the records it names. */
export function build(spec, root) {
  for (const k of ['date', 'tool', 'delivery', 'app', 'gaps', 'verdict']) if (!spec[k]) throw new Error(`the report file has no "${k}"`);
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
  const team = [projection(l), projection(v)];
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
      { title: T('What it asks of the person', 'Kişiden ne istiyor'), note: T('Waiting is not counted: both sides can notify the person.', 'Beklemek sayılmaz: iki taraf da kişiye bildirim verebilir.'), measures: [
        measure('steps', times, T('Times they step in', 'Kaç kez devreye giriyor'), T('less often', 'daha az'), { what: T('Handing over, answering, trying the app.', 'İş vermek, cevaplamak, uygulamayı denemek.') }),
        measure('works', working, T('Working time', 'Çalıştığı süre'), T('needs less', 'daha az istiyor'), { what: T("A model plays the person; a real person's time would differ.", 'Kişiyi bir model oynuyor; gerçek bir insanın süresi farklı olur.'), zero: T('none needed', 'gerekmedi') }),
      ] },
      { title: T('Time and cost', 'Süre ve maliyet'), note: T('As measured, with no score: neither has a reference that does not depend on the other side.', 'Ölçüldüğü gibi, skorsuz: ikisinin de karşı taraftan bağımsız bir referansı yok.'), measures: [
        measure('done', minutes, T('Until the work is done', 'İşin bitme süresi'), T('is faster', 'daha hızlı')),
        measure('cost', money, T('Cost', 'Maliyet'), T('is cheaper', 'daha ucuz'), { what: T("The tool's own use at list price.", 'Aracın liste fiyatıyla kendi kullanımı.') }),
      ] },
      { title: T(`A team of ${TEAM.people} over ${TEAM.months} months`, `${TEAM.people} kişilik bir ekip, ${TEAM.months} ayda`),
        note: T(
          `Worked out, not measured: the newest delivery's pace, kept up for ${TEAM.daysAMonth} days a month and ${TEAM.hoursADay} hours a day, a machine for each person and work always waiting. Writing issues, reading the result and meetings are not in it, so a real team would have less on both sides.`,
          `Ölçüm değil, hesap: son teslimin hızı ayda ${TEAM.daysAMonth} gün, günde ${TEAM.hoursADay} saat sürerse. Herkesin bir makinesi var ve iş hiç bitmiyor. İş yazmak, sonucu okumak ve toplantılar dahil değil; gerçek bir ekipte iki tarafın rakamı da daha düşük olur.`),
        measures: [{ name: T('Work delivered right', 'Doğru teslim edilen iş'), what: T('Issues whose hidden tests pass.', 'Gizli testlerden geçen işler.'), more: true, better: T('delivers more', 'daha çok'),
          rows: [{ label: '', values: { tool: { v: team[0].right, text: whole(team[0].right) }, vibe: { v: team[1].right, text: whole(team[1].right) } } }] }],
        rows: [
          row(T('Right, per person and day', 'Doğru iş, kişi başına günde'), whole(team[0].rightADay), whole(team[1].rightADay)),
          less(T('Delivered but wrong', 'Teslim edilen ama yanlış iş'), team[0].wrong, team[1].wrong, whole),
          less(T('A person steps in, times a day', 'Bir kişi günde kaç kez devreye girer'), team[0].stepsADay, team[1].stepsADay, whole),
          less(T('Cost', 'Maliyet'), team[0].cost, team[1].cost, dollars),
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
