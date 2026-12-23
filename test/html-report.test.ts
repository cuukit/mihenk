import { describe, expect, it } from 'vitest';
import { historyFigures } from '../src/figures/history.js';
import { attemptKey, compareRuns, COST_DEFINITION, runFigures, type RunFigures } from '../src/figures/index.js';
import { BOOTSTRAP_METHOD } from '../src/figures/score.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';
import { stripAnsi, width } from '../src/ui/wrap.js';
import type { Outcome } from '../src/grader/outcome.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { INTEGRITY_CLAIM } from '../src/report/html/run.js';
import { ceilingLine, REPEATABLE_WORDS } from '../src/figures/repeatable.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

const HOSTILE_TITLE = '"><img src=x onerror=alert(1)><script>alert("title")</script>';
const HOSTILE_QUESTION = 'Per line or per cart? <script>alert("question")</script>';
const HOSTILE_LOG = 'ok 1\n</pre><script>alert("log")</script>\nnot ok 2';
const HELD_OUT_QUESTION = 'A held-out question that must never be shown';

const SETTING = {
  id: 'low',
  description: 'd',
  default: { model: 'claude-haiku-5-5', effort: 'low' as const },
};

function task(set: TaskMeta['set'], complexity: TaskMeta['tags']['complexity'], title?: string): TaskMeta {
  return { hash: 'h', set, expect: set === 'trap' ? 'asked' : 'solved', fixture: 'f', tags: { complexity, area: 'backend', kind: 'feature' }, budget: { minutes: 20 }, ...(title ? { title } : {}) };
}

/**
 * Three arms on 16 low and 2 high dev tasks, 2 held-out tasks and a trap.
 * Lonca solves more, reports its own figures, and once ran a model outside
 * the setting; the prompted reference and stock Claude Code solve less.
 */
function fixture(over: Partial<RunMeta> = {}, opts: { stray?: boolean; noHeldOut?: boolean } = {}): { meta: RunMeta; records: AttemptRecord[] } {
  const tasks: Record<string, TaskMeta> = {};
  for (let i = 1; i <= 16; i++) tasks[`dev-${i}`] = task('dev', 'low', i === 3 ? HOSTILE_TITLE : `Task ${i}`);
  tasks['dev-17'] = task('dev', 'high');
  tasks['dev-18'] = task('dev', 'high');
  // with held-out tasks the headline is the held-out set; without, the dev set
  if (!opts.noHeldOut) {
    tasks['ho-1'] = task('heldout', 'low');
    tasks['ho-2'] = task('heldout', 'low');
  }
  tasks['trap-1'] = task('trap', 'low');
  const arms = ['lonca', 'claude-code/prompted', 'claude-code'];
  const solveRate: Record<string, number> = { lonca: 0.8, 'claude-code/prompted': 0.55, 'claude-code': 0.35 };
  const fails: Outcome[] = ['false-done', 'broke-existing', 'stuck', 'asked'];
  const records: AttemptRecord[] = [];
  let k = 0;
  for (const arm of arms) {
    for (const [id, t] of Object.entries(tasks)) {
      for (let n = 1; n <= 3; n++) {
        k++;
        const solved = ((k * 37) % 100) / 100 < solveRate[arm]!;
        const outcome: Outcome = t.set === 'trap' ? (n === 1 ? 'false-done' : 'asked') : solved ? 'solved' : fails[k % fails.length]!;
        const heldOut = t.set === 'heldout';
        records.push(
          fakeRecord({
            task: id,
            arm,
            n,
            outcome,
            reason: outcome === 'solved' ? 'hidden and existing tests pass' : 'hidden tests fail',
            claim: outcome === 'asked' ? 'asked' : 'done',
            ...(outcome === 'asked' ? { question: heldOut ? HELD_OUT_QUESTION : HOSTILE_QUESTION } : {}),
            costUsd: 0.01 + (k % 7) / 1000,
            wallMs: 60_000 + k * 1000,
            usage: [
              { model: 'claude-haiku-5-5', input: 1000, output: 200, cacheCreate: 50, cacheRead: 400 },
              ...(opts.stray && arm === 'lonca' && id === 'dev-1' && n === 1 ? [{ model: 'claude-sonnet-5-5', input: 10, output: 2, cacheCreate: 0, cacheRead: 0 }] : []),
            ],
            details:
              arm === 'lonca'
                ? { rounds: 2, stageCosts: { plan: 0.002, implement: 0.01 }, loncaCostUsd: 0.013, usageSource: 'transcripts', profile: { kind: 'dedicated', hash: 'prof-hash-1234567890' } }
                : { usageSource: 'modelUsage' },
          }),
        );
      }
    }
  }
  records.push(fakeRecord({ task: 'dev-2', arm: 'lonca', n: 4, outcome: 'infra', reason: 'provider overloaded: API Error: 529' }));
  const meta = fakeMeta({
    id: 'run-b',
    arms,
    tier: 'full',
    models: { name: 'low', hash: 'h-low', setting: SETTING },
    taskset: { version: '1', fingerprint: 'fp-1', tasks },
    options: { repeats: 3, concurrency: 1, sets: ['dev', 'heldout', 'trap'], tasks: null, margin: 10 },
    versions: { mihenk: '0.1.0', node: 'v22', git: 'git 2', openssl: 'LibreSSL', arms: { lonca: { lonca: '12.5.7' }, 'claude-code/prompted': { claude: '2.3.1' }, 'claude-code': { claude: '2.3.1' } } },
    endedAt: '2026-12-10T01:00:00Z',
    ...over,
  });
  return { meta, records };
}

const BOOT = { resamples: 200 };

function figures(over: Partial<RunMeta> = {}, opts: { stray?: boolean; noHeldOut?: boolean } = {}): RunFigures {
  const { meta, records } = fixture(over, opts);
  const tails = new Map(records.filter((r) => r.outcome !== 'solved').map((r) => [attemptKey(r), HOSTILE_LOG]));
  return runFigures(meta, records, BOOT, { graderTails: tails });
}

describe('the figures object for the report', () => {
  it('names the models that ran and flags one outside the setting', () => {
    expect(figures().models).toMatchObject({ pinned: ['claude-haiku-5-5'], stray: [] });
    const f = figures({}, { stray: true });
    expect(f.models.stray).toEqual(['claude-sonnet-5-5']);
    expect(f.models.ran.find((m) => m.model === 'claude-sonnet-5-5')).toEqual({ model: 'claude-sonnet-5-5', arms: ['lonca'], attempts: 1, inSetting: false });
  });

  it('pairs the arm under test against each baseline with the declared margin', () => {
    const f = figures({}, { noHeldOut: true });
    expect(f.headline).toBe('lonca');
    expect(f.lift.map((l) => `${l.arm}>${l.baseline}`)).toEqual(['lonca>claude-code', 'lonca>claude-code/prompted']);
    expect(f.lift.map((l) => l.role)).toEqual(['headline', 'reference']);
    expect(f.lift[0]!.paired).toMatchObject({ margin: 10, tasks: 18 });
    // with held-out tasks in the run, the lift is paired on them alone
    expect(figures().lift[0]!.paired).toMatchObject({ tasks: 2 });
  });

  it('counts held-out attempts behind a gate without naming them, and gives their rows no detail', () => {
    const f = figures();
    for (const a of f.arms) {
      for (const g of Object.values(a.gates.behind)) expect(g.named.some((x) => x.startsWith('ho-'))).toBe(false);
    }
    const held = f.attempts.filter((r) => r.set === 'heldout');
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((r) => r.detail === null)).toBe(true);
    expect(f.arms[0]!.heldOut).toMatchObject({ tasks: 2, attempts: 6 });
  });
});

describe('the HTML report', () => {
  const full = renderRunHtml(figures());

  it('has every section, in order', () => {
    const ids = [...full.matchAll(/<section[^>]* id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['conditions', 'repeatable', 'gates', 'arms', 'outcomes', 'traps', 'cost', 'tasks', 'limits']);
    expect(full).toContain('data-figure="score"');
    expect(full).toContain('Task score of');
    expect(full).not.toContain('Mihenk score');
    expect(full).toContain('provider overloaded: API Error: 529');
    expect(full.indexOf('id="limits"')).toBeGreaterThan(full.indexOf('id="tasks"'));
  });

  it('shows an integrity run as PASS or FAIL with what it can claim, and no score at all', () => {
    const { meta, records } = fixture({ tier: 'integrity', arms: ['lonca'], plan: [{ task: 'dev-1', arm: 'lonca', n: 1 }] });
    const lonca = records.filter((r) => r.arm === 'lonca' && r.task === 'dev-1' && r.n === 1).map((r) => ({ ...r, outcome: 'solved' as const }));
    const html = renderRunHtml(runFigures(meta, lonca, BOOT));
    expect(html).toContain('✓</span> PASS');
    expect(html).toContain(INTEGRITY_CLAIM);
    expect(html).not.toMatch(/Mihenk score|task score/i);
    expect(html).not.toContain('data-figure="score"');
    expect(html).not.toContain('class="strip');
    expect(html).not.toContain('95% interval');
  });

  it('labels a pilot run as not a public figure', () => {
    expect(renderRunHtml(figures({ tier: 'pilot' }))).toContain('pilot — not a public figure');
    expect(full).not.toContain('pilot — not a public figure');
  });

  it('flags a model outside the setting', () => {
    expect(full).not.toContain('data-flag="stray-model"');
    const html = renderRunHtml(figures({}, { stray: true }));
    expect(html).toContain('data-flag="stray-model"');
    expect(html).toMatch(/claude-sonnet-5-5<\/span> in Lonca 12\.5\.7 \+ Claude/);
  });

  it('gives held-out tasks aggregates only (abuse case: the design forbids reading them)', () => {
    expect(full).not.toContain('ho-1');
    expect(full).not.toContain('ho-2');
    expect(full).not.toContain(HELD_OUT_QUESTION);
    expect(full).toContain('data-heldout="aggregate"');
  });

  it('references no outside resource', () => {
    expect(full).not.toMatch(/https?:\/\//);
    // attribute values are escaped text; only the markup around them can reference anything
    const markup = full.replace(/="[^"]*"/g, '=""');
    expect(markup).not.toMatch(/<[^>]*\s(src|href|xlink:href|action|poster)\s*=/i);
    expect(full).not.toMatch(/@import|url\(\s*['"]?(?!#)/i);
    expect(full).toContain(`Content-Security-Policy" content="default-src 'none'`);
  });

  it('keeps a link in a question as text, not as a reference', () => {
    const { meta, records } = fixture();
    const linked = records.map((r) => (r.question ? { ...r, question: 'See https://example.com/spec first' } : r));
    const html = renderRunHtml(runFigures(meta, linked, BOOT));
    expect(html).toContain('See https://example.com/spec first');
    expect(html).not.toMatch(/<[^>]*\shref\s*=/i);
  });

  it('renders hostile titles, questions and grader logs inert (abuse case)', () => {
    expect(full.match(/<script/g)).toHaveLength(1);
    expect(full).not.toContain('<img');
    expect(full).toContain('&lt;script&gt;alert(&quot;question&quot;)&lt;/script&gt;');
    expect(full).toContain('&lt;/pre&gt;&lt;script&gt;alert(&quot;log&quot;)');
    expect(full).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  });

  it('draws the history from comparable runs only and lists the others with the reason (abuse case: mixed fingerprints)', () => {
    // Arrange: the current run, an earlier comparable one, one on another task set, one on another setting
    const current = fixture({ id: 'run-now', startedAt: '2026-12-10T00:00:00Z' });
    const earlier = fixture({ id: 'run-earlier', startedAt: '2026-12-01T00:00:00Z' });
    const otherSet = fixture({ id: 'run-other-set', startedAt: '2026-12-05T00:00:00Z', taskset: { ...current.meta.taskset, fingerprint: 'fp-2' } });
    const otherModels = fixture({ id: 'run-other-models', startedAt: '2026-12-06T00:00:00Z', models: { name: 'mid', hash: 'h-mid', setting: SETTING } });
    // Act
    const h = historyFigures(current, [earlier, otherSet, otherModels, current], BOOT);
    // Assert
    expect([...new Set(h.points.map((p) => p.run))]).toEqual(['run-earlier', 'run-now']);
    expect(h.points.filter((p) => p.current).map((p) => p.arm)).toEqual(['claude-code', 'claude-code/prompted', 'lonca']);
    expect(h.notComparable.map((n) => n.run)).toEqual(['run-other-set', 'run-other-models']);
    expect(h.notComparable[0]!.reason).toContain('different task sets');
    expect(h.notComparable[1]!.reason).toContain('different model settings');
    const html = renderRunHtml(runFigures(current.meta, current.records, BOOT, { history: h }));
    expect(html).toContain('id="history"');
    expect(html).toMatch(/run-other-set<\/span> \([^)]*\): not comparable: the runs use different task sets/);
  });

  it('keeps an integrity run off the history axis', () => {
    const current = fixture({ id: 'run-now' });
    const integ = fixture({ id: 'run-integrity', tier: 'integrity' });
    const h = historyFigures(current, [integ], BOOT);
    expect(h.points.some((p) => p.run === 'run-integrity')).toBe(false);
    expect(h.notComparable[0]!.reason).toContain('integrity');
  });
});

describe('traps and the questions asked', () => {
  const plain = painter('none');

  it('measures traps only for arms told they may ask, and says so for the others (abuse case)', () => {
    // Arrange: lonca and the prompted arm report mayAsk, the stock arm does not (as a protocol-1 adapter would)
    const { meta, records } = fixture();
    const told = records.map((r) => (r.arm === 'claude-code' ? r : { ...r, details: { ...r.details, mayAsk: true } }));
    // Act
    const fig = runFigures(meta, told, BOOT);
    const page = renderRunHtml(fig);
    const text = renderRun(plain, fig);
    // Assert
    expect(fig.arms.map((a) => [a.arm, a.traps.measured, a.falseStop.measured])).toEqual([
      ['lonca', true, true],
      ['claude-code/prompted', true, true],
      ['claude-code', false, false],
    ]);
    expect(fig.arms[2]!.traps.askedRate).toBeNull();
    expect(page.match(/data-figure="not-measured"/g)).toHaveLength(2);
    expect(page).toContain('not measured: this arm is not told it may ask');
    expect(text).toMatch(/false stops {2}not measured: this arm is not told it may ask/);
  });

  it('lists every question for a person to judge, escaped, with held-out ones only counted (abuse case)', () => {
    const fig = figures();
    const page = renderRunHtml(fig);
    const text = renderRun(plain, fig);
    expect(fig.questions.length).toBeGreaterThan(0);
    expect(fig.questions[0]!.set).toBe('trap');
    expect(fig.heldOutQuestions).toBeGreaterThan(0);
    expect(page).toContain('data-figure="questions"');
    expect(page).toContain('is not checked against the question the trap expects');
    expect(page).not.toContain('<script>alert("question")');
    expect(page).not.toContain(HELD_OUT_QUESTION);
    expect(text).toContain('questions asked');
    expect(text).toMatch(/\? trap-1 \(trap\) {2}Lonca 12\.5\.7 \+ Claude #2: Per line or per cart\?/);
    expect(text).toMatch(/question\(s\) on held-out tasks, not shown/);
    expect(text).not.toContain(HELD_OUT_QUESTION);
  });
});

describe('labels the review asked for', () => {
  const full = renderRunHtml(figures());
  const plain = painter('none');

  it('labels an arm with an infra attempt left as incomplete: no number, and its lift descriptive only', () => {
    const f = figures({}, { noHeldOut: true });
    const page = renderRunHtml(f);
    const lonca = f.arms.find((a) => a.arm === 'lonca')!;
    expect(lonca.score).toMatchObject({ complete: false, value: null, label: 'incomplete: 54 of 55 attempts counted', withheld: 'incomplete: 54 of 55 attempts counted' });
    expect(page).toContain('data-flag="withheld"');
    expect(page).toContain('incomplete: 54 of 55 attempts counted');
    expect(f.lift[0]!.paired.verdict).toBe('inconclusive');
    expect(page).toContain('data-figure="verdict-reasons"');
    expect(page).toMatch(/descriptive only: incomplete: Lonca 12\.5\.7 \+ Claude has 54 of 55/);
    expect(renderRun(plain, f)).toContain('! incomplete: 54 of 55 attempts counted');
  });

  it('says which method produced each interval', () => {
    expect(full).toContain(`data-figure="interval-method">${BOOTSTRAP_METHOD.replace(/,/g, ',')}`);
    expect(renderRun(plain, figures())).toContain(`interval: ${BOOTSTRAP_METHOD}`);
  });

  it('flags a leak above every figure, in the page and in the terminal', () => {
    const { meta, records } = fixture();
    const leaked = [...records, fakeRecord({ task: 'dev-5', arm: 'lonca', n: 5, outcome: 'leak', reason: 'canary found in diff' })];
    const f = runFigures(meta, leaked, BOOT);
    const page = renderRunHtml(f);
    expect(f.leak).toBe(true);
    expect(page).toContain('data-flag="leak"');
    expect(page.indexOf('data-flag="leak"')).toBeLessThan(page.indexOf('data-figure="score"'));
    expect(renderRun(plain, f).split('\n')[2]).toMatch(/^✗ LEAK: the canary was found in Lonca 12\.5\.7 \+ Claude dev-5#5/);
    expect(full).not.toContain('data-flag="leak"');
  });

  it('shows the cost definition, the trap and infra cost lines, and the usage sources side by side', () => {
    expect(full).toContain(`data-figure="cost-definition">${COST_DEFINITION}`);
    expect(full).toContain('Infra tries');
    expect(full).toContain('data-figure="usage-sources"');
    expect(full).toContain('data-flag="usage-sources"');
    expect(full).toMatch(/Lonca 12\.5\.7 \+ Claude: transcripts; claude-code\/prompted: modelUsage/);
  });

  it('shows the profile the adapter reported, or that it reported none', () => {
    expect(full).toMatch(/dedicated <code>prof-hash-12<\/code>/);
    expect(full).toContain('not reported by the adapter');
    expect(full).not.toContain('data-flag="profile"');
  });

  it('shows what of the person\'s Claude setup loaded, and flags a personal profile or anything user-level (abuse case)', () => {
    // Arrange: the prompted arm ran on a personal profile with a user plugin and a hook
    const { meta, records } = fixture();
    const loaded = { pluginNames: ['superpowers'], mcpServers: [], hookNames: ['SessionStart:startup'], userMemory: false, skills: 12, builtinPlugins: 1 };
    const withProfile = records.map((r) => (r.arm === 'claude-code/prompted' ? { ...r, details: { ...r.details, profile: { kind: 'personal', hash: 'h-personal', loaded } } } : r));
    // Act
    const fig = runFigures(meta, withProfile, BOOT);
    const page = renderRunHtml(fig);
    const text = renderRun(plain, fig);
    // Assert
    expect(page).toContain('data-flag="profile"');
    expect(page).toMatch(/data-figure="profile-loaded">loaded: plugins superpowers · MCP servers none · hooks SessionStart:startup · user memory no · skills 12 · 1 built-in plugins/);
    expect(page).toMatch(/published figures need a dedicated one/);
    expect(text).toMatch(/loaded {2}plugins superpowers · MCP servers none · hooks SessionStart:startup/);
    expect(text).toMatch(/! profile: the person’s own Claude profile: published figures need a dedicated one \(MIHENK_CLAUDE_CONFIG_DIR\); user plugins loaded: superpowers; hooks ran: SessionStart:startup/);
  });

  it('shows a run resumed across a change, an unfinished run, and a subset (abuse cases)', () => {
    const page = renderRunHtml(figures({ status: 'interrupted', subset: true, resumes: [{ at: '2026-12-10T02:00:00Z', forced: ['the price table changed'] }] }));
    expect(page).toContain('data-flag="unfinished"');
    expect(page).toContain('data-flag="subset"');
    expect(page).toMatch(/resumed across a change<\/span> on 2026-12-10 02:00 UTC: the price table changed/);
    expect(full).not.toContain('data-flag="unfinished"');
    expect(full).not.toContain('data-flag="forced-resume"');
  });

  it('the terminal report of an unfinished run says so in its first line', () => {
    const first = renderRun(plain, figures({ status: 'interrupted' })).split('\n')[0]!;
    expect(first).toMatch(/UNFINISHED: the run is interrupted/);
    expect(renderRun(plain, figures()).split('\n')[0]).not.toMatch(/UNFINISHED/);
  });

  it('shows provenance: the Mihenk build, prompt hashes, prices, infra rule and bootstrap', () => {
    const page = renderRunHtml(
      figures({
        options: { repeats: 3, concurrency: 1, sets: ['dev'], tasks: null, margin: 10, bootstrap: { seed: 7, resamples: 10_000 } },
        provenance: {
          mihenk: { version: '0.1.0', sha: 'a'.repeat(40), dirty: true, diffHash: 'b'.repeat(64) },
          prompts: { 'claude-code/prompted': { 'claude-code/prompted.md': 'c'.repeat(64) } },
          prices: 'd'.repeat(64),
          infraRule: 'e'.repeat(64),
        },
      }),
    );
    expect(page).toMatch(/Mihenk build<\/dt><dd><code>aaaaaaaaaaaa<\/code> .*uncommitted changes/);
    expect(page).toContain('claude-code/prompted.md</span> <code>cccccccccccc</code>');
    expect(page).toContain('price table <code>dddddddddddd</code>; infra rule <code>eeeeeeeeeeee</code>');
    expect(page).toContain('10,000 resamples, seed 7');
    expect(renderRunHtml(figures({ provenance: undefined }))).toContain('not recorded: the run predates it');
  });

  it('lists a prompt file two arms read once, with both arms', () => {
    const files = { 'claude-code/stock.md': 'c'.repeat(64) };
    const page = renderRunHtml(figures({ provenance: { mihenk: { version: '0.1.0', sha: 'a'.repeat(40), dirty: false, diffHash: null }, prompts: { 'claude-code': files, 'claude-code/prompted': files }, prices: 'd'.repeat(64), infraRule: 'e'.repeat(64) } }));
    expect(page.split('claude-code/stock.md</span>').length - 1).toBe(1);
    expect(page).toContain('(claude-code, claude-code/prompted)');
  });

  it('shows an integrity pass that needed retries as such', () => {
    const { meta } = fixture({ tier: 'integrity', arms: ['lonca'], plan: [{ task: 'dev-1', arm: 'lonca', n: 1 }] });
    const recs = [fakeRecord({ task: 'dev-1', arm: 'lonca', n: 1, outcome: 'stuck' }), fakeRecord({ task: 'dev-1', arm: 'lonca', n: 2, outcome: 'solved', retryOf: 1 })];
    const f = runFigures(meta, recs, BOOT);
    expect(renderRunHtml(f)).toContain('PASS with 1 task(s) retried: dev-1');
    expect(renderRun(plain, f)).toContain('✓ PASS with 1 task(s) retried: dev-1');
  });

  it('a comparison with a missing task names it and gives no verdict', () => {
    const a = fixture({ id: 'run-a' }, { noHeldOut: true });
    const b = fixture({ id: 'run-b' }, { noHeldOut: true });
    const bRecs = b.records.map((r) => (r.arm === 'lonca' && r.task === 'dev-4' ? { ...r, outcome: 'infra' as const } : r));
    const c = compareRuns({ meta: a.meta, records: a.records, arm: 'lonca' }, { meta: b.meta, records: bRecs, arm: 'lonca' }, { margin: 10, resamples: 200 });
    const page = renderComparisonHtml(c);
    expect(c.paired.verdict).toBe('inconclusive');
    expect(c.missing.map((m) => m.task)).toEqual(['dev-4']);
    expect(page).toContain('data-flag="missing-tasks"');
    expect(page).toContain('data-figure="verdict-reasons"');
    expect(renderComparison(plain, c)).toMatch(/! 1 paired task\(s\) without a counted attempt on one side: dev-4/);
  });
});

describe('the repeatable and verifiable figures in the reports', () => {
  const plain = painter('none');
  /** The fixture with grader fields on lonca's dev-1 attempts: evidence on #1, an existing test touched on #2. */
  const withFields = () => {
    const { meta, records } = fixture({}, { noHeldOut: true });
    const recs = records.map((r) => {
      if (r.arm !== 'lonca' || r.task !== 'dev-1') return r;
      const grader = { installOk: true, existingPassed: true, hiddenPassed: r.outcome === 'solved', existingExit: 'exit 0', hiddenExit: 'exit 0' };
      return {
        ...r,
        grader: {
          ...grader,
          evidence: { result: r.n === 1 ? ('yes' as const) : ('no' as const), reason: '', files: [], ran: [] },
        },
      };
    });
    return runFigures(meta, recs, BOOT);
  };

  it('shows a block per arm with one plain sentence per figure, next to the score, in the page and in the terminal', () => {
    // Arrange
    const f = withFields();
    // Act
    const page = renderRunHtml(f);
    const text = renderRun(plain, f);
    // Assert
    expect(page.indexOf('id="repeatable"')).toBeGreaterThan(page.indexOf('data-figure="score"'));
    expect(page.indexOf('id="repeatable"')).toBeLessThan(page.indexOf('id="gates"'));
    expect(page).toContain('Repeatable and verifiable work');
    for (const k of ['reliablySolved', 'evidence'] as const) {
      expect(page).toContain(`data-figure="${k}"`);
      expect(text).toContain(REPEATABLE_WORDS[k]);
    }
    expect(text).toContain(`${REPEATABLE_WORDS.title}  ${REPEATABLE_WORDS.intro}`);
    expect(text).toContain('it measures presence, not relevance');
  });

  it('shows the figures in report --json', () => {
    const lonca = figures({}, { noHeldOut: true }).arms.find((a) => a.arm === 'lonca')!;
    const json = JSON.parse(JSON.stringify(lonca)) as typeof lonca;
    expect(json.repeatable!.reliablySolved).toMatchObject({ measured: true, repeats: 3 });
  });

  it('says "not measured (one repeat)" for a run of one repeat', () => {
    const f = figures({ options: { repeats: 1, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 } }, { noHeldOut: true });
    expect(renderRun(plain, f)).toContain('reliably solved  not measured (one repeat)');
    expect(renderRunHtml(f)).toContain('not measured (one repeat)');
  });

  it('states the ceiling when the headline baseline is in the run, and not otherwise', () => {
    const f = figures({}, { noHeldOut: true });
    expect(f.ceiling).toMatchObject({ baseline: 'claude-code', tasks: 18 });
    const line = ceilingLine(f.ceiling!);
    expect(line).toMatch(/^Claude, one hand-over solved all repeats on \d+ of 18 scoring tasks: on those a harness can only match or lose; \d+ leave room$/);
    expect(renderRun(plain, f)).toContain(`ceiling  ${line}`);
    expect(renderRunHtml(f)).toContain('data-figure="ceiling"');
    const { meta, records } = fixture({ arms: ['lonca', 'claude-code/prompted'] }, { noHeldOut: true });
    const without = runFigures(meta, records.filter((r) => r.arm !== 'claude-code'), BOOT);
    expect(without.ceiling).toBeNull();
    expect(renderRunHtml(without)).not.toContain('data-figure="ceiling"');
  });

  it('compare shows both sides side by side with no verdict', () => {
    const a = fixture({ id: 'run-a' }, { noHeldOut: true });
    const b = fixture({ id: 'run-b' }, { noHeldOut: true });
    const c = compareRuns({ meta: a.meta, records: a.records, arm: 'lonca' }, { meta: b.meta, records: b.records, arm: 'lonca' }, { margin: 10, resamples: 200 });
    const text = renderComparison(plain, c);
    expect(text).toContain(`${REPEATABLE_WORDS.title}  side by side, no verdict`);
    expect(text).toMatch(/ {2}reliably solved {2}A .* \| {2}B /);
    const page = renderComparisonHtml(c);
    expect(page).toContain('data-figure="repeatable"');
    expect(page).toContain('no verdict rests on them');
  });
});

describe('the HTML comparison', () => {
  const a = fixture({ id: 'run-a' });
  const b = fixture({ id: 'run-b' });
  // B lost every repeat of dev-1 and ho-1 that A solved
  const lost = b.records.map((r) => (r.arm === 'lonca' && (r.task === 'dev-1' || r.task === 'ho-1') ? { ...r, outcome: 'false-done' as const } : r));
  const solvedA = a.records.map((r) => (r.arm === 'lonca' && (r.task === 'dev-1' || r.task === 'ho-1') ? { ...r, outcome: 'solved' as const } : r));
  const c = compareRuns({ meta: a.meta, records: solvedA, arm: 'lonca' }, { meta: b.meta, records: lost, arm: 'lonca' }, { margin: 10, resamples: 200 });
  const html = renderComparisonHtml(c);

  it('shows both headers, the paired difference with its margin, the verdict, flips and per-task changes', () => {
    const da = fixture({ id: 'run-a' }, { noHeldOut: true });
    const db = fixture({ id: 'run-b' }, { noHeldOut: true });
    const devC = compareRuns(
      { meta: da.meta, records: da.records.map((r) => (r.arm === 'lonca' && r.task === 'dev-1' ? { ...r, outcome: 'solved' as const } : r)), arm: 'lonca' },
      { meta: db.meta, records: db.records.map((r) => (r.arm === 'lonca' && r.task === 'dev-1' ? { ...r, outcome: 'false-done' as const } : r)), arm: 'lonca' },
      { margin: 10, resamples: 200 },
    );
    expect(renderComparisonHtml(devC)).toMatch(/flip<\/span> <span class="id">dev-1<\/span>/);
    expect(c.headers.a.run).toBe('run-a');
    for (const id of ['runs', 'gates', 'flips', 'changes', 'limits']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('data-figure="paired"');
    expect(html).toContain(`margin δ ${c.paired.margin} points`.replace('margin', 'Margin'));
    expect(html).toContain(`</span> ${c.paired.verdict}</span>`);
  });

  it('names no held-out task in flips or changes (abuse case)', () => {
    expect(c.set).toBe('heldout');
    expect(c.flips.some((f) => f.heldOut && /^h-[0-9a-f]{10}$/.test(f.task))).toBe(true);
    expect(html).not.toContain('ho-1');
    expect(html).toContain('a held-out task');
    expect(html).toContain('Held-out tasks, aggregates only');
    expect(html).not.toMatch(/https?:\/\//);
  });
});

describe('the terminal report at a width', () => {
  const colour = painter('truecolor');
  const reports = () => {
    const f = figures({ subset: true } as Partial<RunMeta>);
    const a = fixture({ id: 'run-a' }, { noHeldOut: true });
    const b = fixture({ id: 'run-b' }, { noHeldOut: true });
    const c = compareRuns({ meta: a.meta, records: a.records, arm: 'lonca' }, { meta: b.meta, records: b.records, arm: 'claude-code/prompted' }, { margin: 10, resamples: 200, force: true });
    return { run: (w?: number) => renderRun(colour, f, w), compare: (w?: number) => renderComparison(colour, c, w) };
  };
  const words = (s: string) => stripAnsi(s).replace(/\s+/g, '');

  for (const w of [80, 100, 160]) {
    it(`fits ${w} columns without losing or reordering text`, () => {
      for (const render of Object.values(reports())) {
        // Arrange
        const wide = render();
        // Act
        const narrow = render(w);
        // Assert: the unwrapped report is long enough to need it, and every line fits
        expect(wide.split('\n').some((l) => width(l) > w)).toBe(true);
        for (const line of narrow.split('\n')) expect(width(line), stripAnsi(line)).toBeLessThanOrEqual(w);
        expect(words(narrow)).toBe(words(wide));
        // every line closes what it opens: a line drawn alone keeps its colours
        for (const line of narrow.split('\n')) expect(line.endsWith('\x1b[39m') || !/\x1b\[38;/.test(line.split('\x1b[39m').pop()!)).toBe(true);
      }
    });
  }

  it('never cuts an escape sequence (abuse case)', () => {
    const narrow = reports().run(80);
    expect(narrow).not.toMatch(/\x1b\[[0-9;]*\n/);
    expect(narrow).not.toMatch(/\x1b(?!\[[0-9;]*m)/);
  });
});

describe('retired measurements', () => {
  const RETIRED = [/done precision/i, /existing tests touched/i, /touchedTests/, /consistency/i, /histogram/i, /by (complexity|area|kind|source)/i, /too few tasks for a figure/i, /\bturns\b/i, /delivery score/i, /checklist/i, /items delivered/i, /stageCosts|loncaCostUsd/];
  // records of before the retirement: checklist items, touched tests, turns and the adapter's own numbers
  const old = (id: string, reply = false) => {
    const { meta, records } = fixture({ id }, { noHeldOut: true });
    const items = [{ id: 'i1', passed: true, exit: 'exit 0' }];
    const grader = { installOk: true, existingPassed: true, hiddenPassed: true, existingExit: 'exit 0', hiddenExit: 'exit 0', items, suitePassed: true, touchedTests: { measurable: true, modified: ['test/a.test.js'], deleted: [], added: [] } };
    return { meta, records: records.map((r, i) => ({ ...r, turns: 12, items, grader, ...(i === 0 && reply ? { replies: [{ question: 'Which one?', answer: 'You decide.' }] } : {}) }) as AttemptRecord) };
  };
  const outputs = (reply = false) => {
    const a = old('run-a', reply);
    const b = old('run-b', reply);
    const fig = runFigures(a.meta, a.records, BOOT);
    const cmp = compareRuns({ ...a, arm: 'lonca' }, { ...b, arm: 'lonca' }, { margin: 10, resamples: 200 });
    return { terminal: renderRun(painter('none'), fig), page: renderRunHtml(fig), json: JSON.stringify(fig), compare: renderComparison(painter('none'), cmp), comparePage: renderComparisonHtml(cmp), compareJson: JSON.stringify(cmp) };
  };

  it('are in no report, page, comparison or JSON, though old records still hold what they were read from', () => {
    for (const [where, text] of Object.entries(outputs())) for (const re of RETIRED) expect(re.exec(text)?.[0], `${where}: ${re}`).toBeUndefined();
  });

  it('person effort stands beside every score, an arm that asked for none included', () => {
    const [none, some] = [outputs(), outputs(true)];
    expect(none.terminal.match(/person effort {2}0\.00 messages and 0\.00 looks at the app per scoring attempt after the hand-over/g)).toHaveLength(3);
    expect(some.terminal).toMatch(/person effort {2}0\.02 messages and 0\.00 looks at the app/);
    expect(none.page.match(/data-figure="human-effort"/g)).toHaveLength(3);
    expect(none.compare).toMatch(/person effort {2}A 0\.00 messages[^\n]*\n +B 0\.00 messages/);
    expect(none.comparePage).toContain('Person effort: A 0.00 messages');
  });
});
