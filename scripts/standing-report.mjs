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
const tasksDone = (x) => { const s = say(daily(x), 'en'); return T(`${s} tasks`, `${comma(s)} görev`); };
const daily = (x) => times(x < 10 ? Math.round(x * 10) / 10 : Math.round(x));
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
 * A working day and what a person can give in it. They are the same in every report, and no
 * report file can change them: a person chosen after the figures would be a figure chosen.
 * What is known is taken from studies and what is not is said to be assumed
 * (docs/summary-report.md, "What one person gets done"). `slow` and `quick` are the ends the figure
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
  const big = [tookDelivery(l), tookDelivery(v)];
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
  const asking = [asks(l, { issueWords }), asks(v, { issueWords, read: wordsToRead(theirs[0].dir) })];
  const day = (o = {}) => {
    const trying = o.tried ? attention(asking[1], o.h).look : 0;
    return [workingDay(l, asking[0], { ...o, trying }), workingDay(v, asking[1], { ...o, trying, alone: false })];
  };
  const [plain, tried, written] = [day(), day({ tried: true }), day({ tried: true, writing: true })];
  // The same day with a slow and with a quick person. A difference is reported only when it is there, the same way round, with each of them.
  const ends = (o) => [day({ ...o, h: HUMAN.slow }), day({ ...o, h: HUMAN.quick })];
  const surely = (o, of) => { const x = [day(o), ...ends(o)].map((two) => { const [a, b] = of(two); return a / b; }); return x.every((y) => y >= 1.05) || x.every((y) => y <= 1 / 1.05); };
  /** The person's own minutes for the whole of the connected tasks. */
  const own = (label, two, o) => ({ label, open: !surely(o, (x) => x.map((y) => y.each)), values: { tool: { v: two[0].each * l.n, text: minutes(two[0].each * l.n) }, vibe: { v: two[1].each * l.n, text: minutes(two[1].each * l.n) } } });
  // Under the rule the newest delivery ran under: an older rule's result says nothing of this one's.
  const pooled = [mine, theirs].map((all) => { const same = all.filter((x) => x.d.protocol === all[0].d.protocol); return { right: same.reduce((a, x) => a + x.d.solvedOnMain, 0), n: same.reduce((a, x) => a + x.d.n, 0), runs: same.length }; });
  const rightShare = pooled.map((p) => p.right / p.n);
  const unseen = rightShare.map((x, i) => plain[i].issues * (1 - x));
  /** What an hour of attention brings: the issues it covers that come out right. The day's length and the number of machines are not in it. */
  const anHour = (two) => two.map((x, i) => (60 / x.each) * rightShare[i]);
  const sure = (o) => surely(o, anHour);
  const perHour = (name, what, two, o) => { const [a, b] = anHour(two); return { name, what, more: true, rough: true, better: T('more with {name}', '{name} ile daha çok'), rows: [{ label: '', open: !sure(o), values: { tool: { v: a, text: tasksDone(a) }, vibe: { v: b, text: tasksDone(b) } } }] }; };
  const upTo = (i) => { const [a, b] = ends({}).map((two) => Math.round(anHour(two)[i])).sort((x, y) => x - y); return a === b ? same(`${a}`) : T(`${a} to ${b}`, `${a}–${b}`); };
  // How often each unclear task was given, where that is one number for all of them.
  const given = [...new Set(gap.tasks.map((t) => gap.at(t, arm).length))];
  const each = given.length === 1 ? given[0] : null;
  const writes = minutes(Math.round(written[0].each - tried[0].each));
  const latest = mine.length + theirs.length > 2;
  const share = (a, n) => Math.round((100 * a) / n);
  const waits = one.waiting ? T(` ${one.waiting} more ${one.waiting === 1 ? 'is' : 'are'} still to run.`, ` ${one.waiting} görev daha koşulacak.`) : T('', '');
  const tests = (d) => (d.mainGreen ? T('all pass', 'hepsi geçiyor') : T('some fail', 'kalan var'));
  const short = spec.tool.short ?? spec.tool.name;

  return {
    langs: ['en', 'tr'],
    title: T(`${spec.tool.name} vs Claude vibe coding`, `${spec.tool.name} ile Claude vibe coding karşılaştırması`),
    subtitle: spec.subtitle ? T(`${spec.date}. ${say(spec.subtitle, 'en')}`, `${spec.date}. ${say(spec.subtitle, 'tr')}`) : spec.date,
    verdict: spec.verdict,
    series: [
      { id: 'tool', name: spec.tool.name, ...(spec.tool.sub ? { sub: spec.tool.sub } : {}), short: spec.tool.short ?? spec.tool.name },
      { id: 'vibe', name: 'Claude vibe coding', sub: T('the person works with Claude Code in one session, tries the app after each step and says what is wrong', 'kişi tek bir oturumda Claude Code ile çalışır, her adımda uygulamayı dener ve neyin yanlış olduğunu söyler'), short: 'vibe coding' },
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
      { title: T('Checks on the finished app', 'Bitmiş uygulamanın kontrolü'), note: T('Everywhere on this page, right means that the hidden tests pass. Neither side could see them, and what a tool says of its own work does not count.', 'Bu sayfanın her yerinde doğru, gizli testlerin geçmesi demek. Bu testleri iki taraf da göremedi; aracın kendi işi için söylediği sayılmıyor.'), charts: [], rows: [
        ...(l.journeys && v.journeys ? [more(T('User journeys that work from start to finish', 'Baştan sona çalışan kullanıcı akışı'), l.journeys.worked, v.journeys.worked, l.journeys.of, T(`each uses several of the ${l.n} connected tasks`, `her akış, birbirine bağlı ${l.n} görevden birkaçını birlikte kullanıyor`))] : []),
        row(T('Tests the project already had', 'Projede önceden var olan testler'), tests(l), tests(v), { best: l.mainGreen === v.mainGreen ? undefined : [l.mainGreen ? 'tool' : 'vibe'] }),
      ] },
      { title: T('What one person gets done', 'Bir kişi kaç görev bitirebiliyor'),
        note: T(`An estimate; nobody was timed. It takes everything the person had to read, click and write for the ${l.n} connected tasks at average human speed.`, `Bu bir tahmin, kimsenin süresi ölçülmedi. Birbirine bağlı ${l.n} görev için kişinin okuması, tıklaması ve yazması gereken her şey ortalama bir insan hızıyla hesaplandı.`),
        measures: [
          perHour(T("Tasks done right in an hour of the person's attention", 'Kişinin bir saatiyle doğru biten görev'), asking[0].looks ? T('The person does only what they did when it was measured.', 'Kişi, ölçüm sırasında ne yaptıysa yalnızca onu yapıyor.') : T(`With ${short} the person does not check the results. With vibe coding they check as they go.`, `${short} kullanan kişi sonuçları kontrol etmiyor. Vibe coding yapan kişi her adımda kendisi kontrol ediyor.`), plain, {}),
          perHour(T('Tasks done right in that hour if the person checks every result', 'Kişi her sonucu kendisi kontrol ederse, o bir saatte doğru biten görev'), T(`Each task ${short} finishes is also tried once in the app. For vibe coding nothing changes.`, `${short} ile biten her görev uygulamada bir kez de elle deneniyor. Vibe coding'de bir şey değişmiyor.`), tried, { tried: true }),
        ],
        rows: [
          row(T(`Tasks done right in a working day of ${DAY_HOURS} hours`, `${DAY_HOURS} saatlik bir günde doğru biten görev`), daily(plain[0].issues - unseen[0]), daily(plain[1].issues - unseen[1]), { sub: T(`${short} stops when its one computer has worked ${DAY_HOURS} hours. Vibe coding stops when the person has given ${HUMAN.typical.hours} hours of full attention, which is what we assume a person can give in a day.`, `${short}, tek bilgisayarın ${DAY_HOURS} saatlik çalışmasıyla sınırlı. Vibe coding ise kişinin bir günde verebileceği ${HUMAN.typical.hours} saatlik tam dikkatle sınırlı; bu ${HUMAN.typical.hours} saat bizim varsayımımız.`) }),
          less(T('Attention the person gives for that', 'Bunun için kişinin ayırdığı süre'), plain[0].attention, plain[1].attention, minutes),
          less(T('Tasks finished wrong that day', 'O gün yanlış biten görev'), unseen[0], unseen[1], daily, T(`Out of ${say(daily(plain[0].issues), 'en')} and ${say(daily(plain[1].issues), 'en')} finished. Counted over every run under the current rules, not the latest alone: ${short} got ${pooled[0].right} of ${pooled[0].n} tasks right, vibe coding ${pooled[1].right} of ${pooled[1].n}.`, `Biten ${say(daily(plain[0].issues), 'tr')} ve ${say(daily(plain[1].issues), 'tr')} görevden. Yalnızca son deneme değil, bugünkü kurallarla yapılan bütün denemeler sayıldı: ${short} ${pooled[0].n} görevin ${pooled[0].right} tanesini, vibe coding ${pooled[1].n} görevin ${pooled[1].right} tanesini doğru yaptı.`)),
          row(T('Attention per task if the person also writes its text by hand', 'Kişi görevin metnini de elle yazarsa görev başına süresi'), minutes(written[0].each), minutes(written[1].each), { sub: T(`Every other figure takes the text as already there. Writing it takes about ${say(writes, 'en')} on either side; every result is checked here.`, `Diğer bütün rakamlar metni hazır sayıyor. Metni yazmak iki tarafta da yaklaşık ${say(writes, 'tr')} sürüyor; burada her sonuç kontrol ediliyor.`) }),
        ] },
      { title: T('What it asks of the person', 'Kişiye düşen iş'), note: T('Waiting is not counted, because both sides can notify the person when they are needed.', 'Bekleme süresi sayılmıyor, çünkü iki taraf da kişiye ihtiyaç olunca bildirim gönderebiliyor.'), measures: [
        measure('steps', times, T('How often the person steps in', 'Kişi kaç kez devreye giriyor'), T('less often with {name}', '{name} ile daha az'), { what: T('To give a task, answer a question or try the app.', 'Görev vermek, soru cevaplamak ya da uygulamayı denemek için.') }),
        { name: T(`Attention for the ${l.n} tasks, estimated`, `Kişinin ${l.n} göreve ayırdığı süre, tahmini`), what: T(`Reading, clicking and writing at average human speed. The second pair adds a check of every result ${short} delivers.`, `Ortalama bir insan hızıyla okumak, tıklamak ve yazmak. İkinci karşılaştırmada ${short} ile biten her sonuç da kontrol ediliyor.`), rough: true, better: T('less with {name}', '{name} ile daha az'), rows: [
          own(together, plain, {}), own(T('with checks', 'kontrol dahil'), tried, { tried: true }),
        ] },
      ] },
      { title: T('Time and cost', 'Süre ve maliyet'), note: T(`For the ${l.n} connected tasks together, and for one of the ${one.tasks.length} separate tasks on average.`, `Birbirine bağlı ${l.n} görevin tamamı ve bağımsız ${one.tasks.length} görevin ortalaması için.`), measures: [
        measure('done', minutes, T('Time', 'Süre'), T('faster with {name}', '{name} ile daha hızlı'), { what: T('Until the finished result, with an AI model in the place of the person. A real person reads and clicks more slowly, so with one it takes longer.', 'Bitmiş sonuca kadar; kişinin yerinde bir yapay zekâ modeli vardı. Gerçek bir kişi daha yavaş okuyup tıkladığı için onunla daha uzun sürer.') }),
        measure('cost', money, T('Cost', 'Maliyet'), T('cheaper with {name}', '{name} ile daha ucuz'), { what: T(`The use of Claude at list price. What ${short} itself costs is not included.`, `Claude kullanımının liste fiyatı. ${short} ücreti dahil değil.`) }),
      ] },
      { title: T('The unclear tasks, one by one', 'Belirsiz görevler, tek tek'), note: T('What was missing or unclear, and how many times the tool asked before it wrote code.', 'Eksik ya da belirsiz olan bilgi ve aracın kod yazmadan önce kaç kez soru sorduğu.'), charts: [], rows: gap.tasks.map((t) => {
        const [a, b] = [gap.at(t, arm), gap.at(t, VIBE)];
        return more(spec.gapNames?.[t] ?? gap.title(t), count(a, asked), count(b, asked), a.length);
      }) },
    ],
    notes: [
      T('The AI model that played the person is the same on both sides. Its own cost is not included.', 'Kişiyi canlandıran yapay zekâ modeli iki tarafta da aynı. Bu modelin maliyeti dahil değil.'),
      T(`The estimates take an average person. With a slower or a faster one, an hour of attention gets ${say(upTo(0), 'en')} tasks done right with ${short} and ${say(upTo(1), 'en')} with vibe coding.`, `Tahminler ortalama bir kişiye göre. Daha yavaş ya da daha hızlı bir kişinin bir saatiyle doğru biten görev: ${short} ile ${say(upTo(0), 'tr')}, vibe coding ile ${say(upTo(1), 'tr')}.`),
      ...(spec.notes ?? []),
    ],
    ...(spec.footer ? { footer: spec.footer } : {}),
  };
}

/** The results a corrected check changed, by task: for whoever makes the report, not for its page. */
export function regradedResults(spec, root) {
  const { one, gap } = singles(spec, root);
  return [...one.tool, ...one.vibe, ...gap.tool, ...gap.vibe].filter((a) => a.regraded && a.regraded !== a.outcome).map((a) => `${a.task}, ${a.arm} #${a.n}: ${a.regraded}, now ${a.outcome}`);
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
