// ── Tests for the executive answer ───────────────────────────────────────────
//
// This layer says things in English to the person who signs off on the work, so
// it is the easiest place in the product to say something confident and wrong.
// Everything below protects one of five properties:
//
//   1. An absent measurement is never reported as good news (§16.11).
//   2. No number is invented that no measurement produced (§6.2) — in
//      particular, nothing here is ever denominated in money or traffic.
//   3. A serious defect outranks a flattering average.
//   4. What was NOT looked at is stated, every time (§30).
//   5. "Improved" is only ever claimed over pages that were audited twice.

const assert = require('assert');

const executive = require('../insights/executive');
const backlogModule = require('../insights/backlog');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
    failed += 1;
  }
}

function section(title) { console.log(`\n${title}`); }

// ── Fixtures ────────────────────────────────────────────────────────────────

const MODULE_KEYS = ['technical', 'hub_spoke', 'competitor', 'seo_geo', 'agent_readiness', 'ai_visibility'];

/** Six module cards, all measured, scoring `score` unless overridden. */
function modules(overrides = {}) {
  return MODULE_KEYS.map((key) => ({
    key,
    label: key,
    status: 'completed',
    scored: true,
    score: 80,
    updatedAt: new Date().toISOString(),
    ...(overrides[key] || {}),
  }));
}

function overview({ mods = modules(), value = 80, scoredModules = 6, status = 'complete' } = {}) {
  return { modules: mods, composite: { value, scoredModules, totalModules: mods.length, status } };
}

/** Build a real backlog from real items, so `totals` is the shipped shape. */
function backlogOf(items, crawledPages = 100) {
  const built = backlogModule.buildBacklog({
    crawl: { internalPages: crawledPages },
    items: items.map((i, n) => ({
      key: i.key || `m:rule${n}`,
      moduleKey: 'seo_geo',
      moduleLabel: 'SEO & GEO',
      title: i.title || `Finding ${n}`,
      severity: i.severity,
      scope: i.scope || 'page',
      priority: null,
      pages: i.pages || [],
      pageCount: (i.pages || []).length,
      instanceCount: (i.pages || []).length,
      detail: null,
    })),
  });
  return { actions: built.actions, totals: built.totals };
}

const page = (n) => `https://example.com/p${n}`;
const somePages = (n, from = 0) => Array.from({ length: n }, (_, i) => page(i + from));

// ── 1. Nothing measured is never good news ──────────────────────────────────

section('An absent measurement is not a clean bill of health');

test('a project nothing has run against says so, and claims nothing else', () => {
  const mods = modules(Object.fromEntries(
    MODULE_KEYS.map((k) => [k, { status: 'not_run', scored: false, score: null, updatedAt: null }]),
  ));
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods, value: null, scoredModules: 0, status: 'insufficient_data' }),
    backlog: backlogOf([]),
  });
  assert.strictEqual(s.verdict.state, 'not_measured');
  assert.match(s.verdict.sentence, /nothing to report/i);
  // The three words that would be a lie here.
  assert.doesNotMatch(s.verdict.sentence, /healthy|good shape|no issues/i);
  assert.strictEqual(s.standing.score, null);
  assert.strictEqual(s.confidence.level, 'none');
});

test('a module that has produced findings but no score is still "audited"', () => {
  // Hub and Spoke reports findings and has no rubric. Calling that project
  // "not audited yet" is wrong in the direction that loses trust fastest.
  const mods = modules(Object.fromEntries(
    MODULE_KEYS.map((k) => [k, { status: k === 'hub_spoke' ? 'completed' : 'not_run', scored: false, score: null }]),
  ));
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods, value: null, scoredModules: 0, status: 'insufficient_data' }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(2) }]),
  });
  assert.notStrictEqual(s.verdict.state, 'not_measured');
  assert.strictEqual(s.standing.score, null);
  assert.match(s.standing.basis, /no module has produced a score/i);
});

test('a score is never minted here — the composite is echoed', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview({ value: 73, scoredModules: 4, status: 'partial' }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(3) }]),
  });
  assert.strictEqual(s.standing.score, 73);
  assert.strictEqual(s.standing.scoredModules, 4);
  assert.strictEqual(s.standing.status, 'partial');
});

// ── 2. Nothing is denominated in money or traffic ───────────────────────────

section('No invented economics');

test('no block quotes money, traffic or a conversion figure', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview({ value: 42 }),
    backlog: backlogOf([
      { severity: 'error', scope: 'template', pages: somePages(60) },
      { severity: 'warning', pages: somePages(8, 60) },
    ]),
  });
  const text = JSON.stringify(s);
  // §6.2: this product has no traffic or revenue data unless Search Console is
  // connected, and the backlog states that it is not. A currency figure in front
  // of the person who approves budget is the most expensive thing it could say.
  assert.doesNotMatch(text, /\$|revenue|USD|conversion rate|sessions lost|clicks lost/i);
  // Reach is stated in pages, and the layer says the two are not the same.
  assert.match(s.leverage.basis, /pages, not traffic/i);
});

test('reach is counted in pages and labelled as such', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([{ severity: 'warning', scope: 'template', pages: somePages(40) }], 100),
  });
  assert.strictEqual(s.leverage.pagesAffected, 40);
  assert.strictEqual(s.leverage.crawledPages, 100);
  assert.strictEqual(s.leverage.siteShare, 40);
});

// ── 3. A serious defect outranks a flattering average ───────────────────────

section('An error outranks a good mean');

test('a high average does not become "healthy" while errors cost real points', () => {
  // A mean hides a broken thing. 84 out of 100 with eleven pages losing points
  // to errors is not a healthy site, and saying so would be worse than saying nothing.
  const built = backlogOf([{ severity: 'error', pages: somePages(11) }]);
  built.totals.impact = { technical: { errorPoints: 12, errorPages: 11, scoredPages: 180 } };
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods: modules({ technical: { score: 84 } }), value: 84 }),
    backlog: built,
  });
  assert.strictEqual(s.verdict.state, 'action_needed');
  assert.match(s.verdict.headline, /action needed/i);
  // The size is stated, not a count of rules.
  assert.match(s.verdict.sentence, /^Errors cost 12 points of Tech Audit health across 6% of audited pages \(11 pages of 180\)/);
  assert.deepStrictEqual(s.verdict.setBy, ['technical']);
  // The composite is a mean the dashboard no longer shows, so it is not quoted.
  assert.doesNotMatch(s.verdict.sentence, /out of 100/);
});

test('one small error no longer makes a good site "Action needed" (OV-5)', () => {
  // Englert: Tech 94, SEO & GEO 91, Agent Readiness 84 read "Action needed"
  // over two duplicate pages. The size decides, not the presence.
  const built = backlogOf([{ severity: 'error', pages: somePages(2) }]);
  built.totals.impact = { technical: { errorPoints: 0.4, errorPages: 2, scoredPages: 255 } };
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods: modules({ technical: { score: 94 }, seo_geo: { score: 91 }, agent_readiness: { score: 84 }, hub_spoke: { score: 80 } }) }),
    backlog: built,
  });
  assert.strictEqual(s.verdict.state, 'healthy');
  assert.match(s.verdict.sentence, /Errors cost under 1 point of Tech Audit health/);
  // Still the box's figure: one critical issue is listed.
  assert.strictEqual(s.issues.critical, 1);
});

test('"in good shape" needs an average of 80 and nothing costing much', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview({ value: 88 }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(2) }]),
  });
  assert.strictEqual(s.verdict.state, 'healthy');
  assert.match(s.verdict.sentence, /average 80\/100/);
});

test('a low average with no errors reads as below par, not as broken', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods: modules({ technical: { score: 45 }, seo_geo: { score: 52 }, agent_readiness: { score: 48 }, hub_spoke: { score: 55 } }) }),
    backlog: backlogOf([{ severity: 'notice', pages: somePages(5) }]),
  });
  assert.strictEqual(s.verdict.state, 'needs_attention');
  assert.strictEqual(s.verdict.headline, 'Below where it should be');
  // The module that set the band is named.
  assert.match(s.verdict.sentence, /average 50\/100.*technical sets the band, at 45\/100/);
  assert.doesNotMatch(s.verdict.sentence, /costing this site search visibility/i);
});

test('the middle band names the module that set it, Agent Readiness included', () => {
  // Centered Health: Tech 88, SEO & GEO 89, Agent Readiness 44 read "Worth
  // attention" with no module named (OV-11).
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods: modules({ technical: { score: 88 }, seo_geo: { score: 89 }, agent_readiness: { score: 44, label: 'Agent Readiness' }, hub_spoke: { score: 80 } }) }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(3) }]),
  });
  assert.strictEqual(s.verdict.state, 'needs_attention');
  assert.strictEqual(s.verdict.headline, 'Worth attention');
  assert.match(s.verdict.sentence, /Agent Readiness sets the band, at 44\/100/);
});

test('the bands match the ones the dashboard already colours by', () => {
  const band = (value) => executive.buildExecutiveSummary({
    overview: overview({ value }),
    backlog: backlogOf([]),
  }).standing.band;
  assert.strictEqual(band(80), 'good');
  assert.strictEqual(band(79), 'fair');
  assert.strictEqual(band(60), 'fair');
  assert.strictEqual(band(59), 'poor');
});

// ── 4. Leverage ─────────────────────────────────────────────────────────────

section('The leverage argument');

test('template-wide work is reported as a count AND a share', () => {
  const items = [
    ...Array.from({ length: 3 }, () => ({ severity: 'error', scope: 'template', pages: somePages(90) })),
    ...Array.from({ length: 7 }, (_, i) => ({ severity: 'warning', scope: 'page', pages: [page(i)] })),
  ];
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: backlogOf(items, 100) });
  assert.strictEqual(s.leverage.actions, 10);
  assert.strictEqual(s.leverage.templateWide, 3);
  assert.strictEqual(s.leverage.templateShare, 30);
  assert.match(s.leverage.sentence, /single template change/i);
});

test('an empty backlog produces no leverage sentence rather than a zero one', () => {
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: backlogOf([]) });
  assert.strictEqual(s.leverage.sentence, null);
  assert.strictEqual(s.leverage.actions, 0);
});

// ── 5. Priorities ───────────────────────────────────────────────────────────

section('What to do');

test('exactly three priorities, in the backlog\'s own order, never re-ranked', () => {
  const items = [
    { severity: 'notice', title: 'C', pages: somePages(1) },
    { severity: 'error', title: 'A', pages: somePages(2) },
    { severity: 'warning', title: 'B', pages: somePages(9) },
    { severity: 'notice', title: 'D', pages: somePages(50) },
    { severity: 'info', title: 'E', pages: somePages(1) },
  ];
  const built = backlogOf(items);
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: built });
  assert.strictEqual(s.priorities.length, 3);
  assert.deepStrictEqual(
    s.priorities.map((p) => p.title),
    built.actions.slice(0, 3).map((a) => a.title),
    'the executive view must not impose an ordering of its own',
  );
  assert.deepStrictEqual(s.priorities.map((p) => p.rank), [1, 2, 3]);
});

test('every priority carries the key that promotes it, and its own basis', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([{ severity: 'error', scope: 'template', pages: somePages(30) }]),
  });
  const [top] = s.priorities;
  // Without the key the row cannot reach POST /insights/promote, which is the
  // path that turns it into a recommendation draft.
  assert.ok(top.key, 'a priority with no key is a dead end');
  assert.ok(top.basis, 'a rank with no stated basis is an ordering nobody can check');
  assert.ok(top.reach, 'a priority with no effort hint is a decision with half its inputs');
});

test('fewer than three findings yields fewer than three priorities', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([{ severity: 'error', pages: somePages(1) }]),
  });
  assert.strictEqual(s.priorities.length, 1);
});

// ── 6. What was not looked at ───────────────────────────────────────────────

section('Confidence, and what is missing from it');

test('a module that never ran is named in the caveats', () => {
  const mods = modules({ ai_visibility: { status: 'not_run', scored: false, score: null, label: 'AI Visibility' } });
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods, scoredModules: 5, status: 'partial' }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(2) }]),
  });
  assert.strictEqual(s.confidence.modulesCovered, 5);
  assert.ok(s.confidence.caveats.some((c) => c.includes('AI Visibility')),
    `AI Visibility is unmeasured and unnamed: ${JSON.stringify(s.confidence.caveats)}`);
});

test('a failed module is reported as failed, not as covered', () => {
  const mods = modules({ agent_readiness: { status: 'failed', scored: false, score: null, label: 'On-Page' } });
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods, scoredModules: 5, status: 'partial' }),
    backlog: backlogOf([]),
  });
  assert.ok(s.confidence.failed.some((m) => m.label === 'On-Page'));
  assert.notStrictEqual(s.confidence.level, 'high', 'a failed audit must cost confidence');
});

test('an AI Visibility profile built for another site is not counted as covered (UX-108)', () => {
  const all = modules({});
  const full = executive.buildExecutiveSummary({ overview: overview({ mods: all }), backlog: backlogOf([]) });
  const mods = modules({
    ai_visibility: { status: 'completed', scored: false, score: null, label: 'AI Visibility', profileStale: { builtFor: 'position2.com' } },
  });
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([]) });
  assert.strictEqual(s.confidence.modulesCovered, full.confidence.modulesCovered - 1);
  assert.ok(s.confidence.caveats.some((c) => /profile is out of date \(built for position2\.com\)/.test(c)));
});

test('month-old evidence is described as dated', () => {
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const mods = modules(Object.fromEntries(MODULE_KEYS.map((k) => [k, { updatedAt: old }])));
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(1) }]),
  });
  assert.strictEqual(s.confidence.stale, true);
  assert.ok(s.confidence.caveats.some((c) => /month old/i.test(c)));
});

test('freshness is the newest evidence, not the oldest', () => {
  // One module not re-run must not make the whole audit read as stale.
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  assert.strictEqual(
    executive.lastEvidenceAt([{ updatedAt: old }, { updatedAt: now }]),
    now,
  );
  assert.strictEqual(executive.lastEvidenceAt([{ updatedAt: null }]), null);
});

test('unattributed findings are excluded from the page figures and said to be', () => {
  const built = backlogModule.buildBacklog({
    crawl: { internalPages: 50 },
    items: [{
      key: 'm:aggregate', moduleKey: 'seo_geo', moduleLabel: 'SEO & GEO', title: 'Aggregate',
      severity: 'warning', scope: null, priority: null,
      pages: [], pageCount: null, instanceCount: 12, detail: null,
    }],
  });
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: { actions: built.actions, totals: built.totals },
  });
  assert.strictEqual(s.leverage.pagesAffected, 0);
  assert.ok(s.confidence.caveats.some((c) => /not which pages/i.test(c)),
    `an unattributed finding must be declared: ${JSON.stringify(s.confidence.caveats)}`);
});

// ── 7. The trend ────────────────────────────────────────────────────────────

section('Direction of travel');

test('a first run is "nothing to compare", not "no change"', () => {
  const t = executive.summariseTrend({ modules: [{ state: 'first_run' }] });
  assert.strictEqual(t.state, 'first_run');
  assert.doesNotMatch(t.sentence, /no change|held steady|stable/i);
});

test('runs sharing no audited pages are not comparable, not flat', () => {
  const t = executive.summariseTrend({ modules: [{ state: 'not_comparable' }] });
  assert.strictEqual(t.state, 'not_comparable');
  assert.doesNotMatch(t.sentence, /no change|held steady/i);
});

test('pages that were not re-audited are declared beside the fix count', () => {
  const t = executive.summariseTrend({
    modules: [{
      state: 'compared',
      fixed: [{ ruleId: 'a' }, { ruleId: 'b' }],
      appeared: [],
      notRechecked: ['https://example.com/x', 'https://example.com/y', 'https://example.com/z'],
      score: { delta: 4 },
    }],
  });
  assert.strictEqual(t.fixed, 2);
  assert.strictEqual(t.direction, 'better');
  assert.ok(t.caveat && /3 pages/.test(t.caveat),
    'claiming fixes without saying what was not re-checked is the lie changes.js exists to prevent');
});

test('more new findings than fixes reads as worse, whatever the scores did', () => {
  const t = executive.summariseTrend({
    modules: [{
      state: 'compared',
      fixed: [{ ruleId: 'a' }],
      appeared: [{ ruleId: 'b' }, { ruleId: 'c' }],
      notRechecked: [],
      score: { delta: 2 },
    }],
  });
  assert.strictEqual(t.direction, 'worse');
});

test('score movement is counted by direction, never averaged across modules', () => {
  // The six scores are on six different scales — the dashboard's own caption
  // says so — so a mean of their deltas is a number about nothing.
  const t = executive.summariseTrend({
    modules: [
      { state: 'compared', fixed: [], appeared: [], notRechecked: [], score: { delta: 30 } },
      { state: 'compared', fixed: [], appeared: [], notRechecked: [], score: { delta: -1 } },
      { state: 'compared', fixed: [], appeared: [], notRechecked: [], score: { delta: -2 } },
    ],
  });
  assert.strictEqual(t.scoresUp, 1);
  assert.strictEqual(t.scoresDown, 2);
  assert.strictEqual(t.direction, 'worse', 'two modules down outweighs one big rise on another scale');
  assert.doesNotMatch(JSON.stringify(t), /"average"|"mean"/);
});

test('a null delta is not counted as flat', () => {
  const t = executive.summariseTrend({
    modules: [{ state: 'compared', fixed: [], appeared: [], notRechecked: [], score: { delta: null, direction: 'unknown' } }],
  });
  assert.strictEqual(t.scoresUp, 0);
  assert.strictEqual(t.scoresDown, 0);
});

// ── 8. Shape ────────────────────────────────────────────────────────────────

section('Contract');

test('every block states what it was built from', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview({ value: 70 }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(4) }]),
  });
  for (const block of ['verdict', 'standing', 'leverage']) {
    assert.ok(s[block].basis, `${block} has no stated basis`);
  }
  assert.ok(s.generatedAt);
});

// ── 7. What matters most ────────────────────────────────────────────────────

section('The weakest area, and the issue mix');

test('the weakest scored module is named, and percentage modules never are', () => {
  const mods = modules({
    agent_readiness: { score: 22, label: 'Agent Readiness' },
    // A traffic share of 5% is context, not a 5/100 grade.
    competitor: { score: 5, label: 'Competitor Research', metric: { value: 5.4, display: '5.4%', unit: 'of x.com’s traffic' } },
  });
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods }),
    backlog: backlogOf([{ severity: 'error', pages: somePages(3) }]),
  });
  // Under 40 is "Action needed" in its own right, and Agent Readiness can be
  // the module that sets it (it is in the average at equal weight).
  assert.strictEqual(s.verdict.state, 'action_needed');
  assert.match(s.verdict.sentence, /^Agent Readiness scores 22\/100\./);
  assert.strictEqual(s.areas[0].key, 'agent_readiness');
  assert.ok(!s.areas.some((a) => a.key === 'competitor'));
  assert.deepStrictEqual(s.market.map((m) => m.display), ['5.4%']);
});

test('a module scoring below par takes a place in the top three', () => {
  const mods = modules({ agent_readiness: { score: 22, label: 'Agent Readiness' } });
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods }),
    backlog: backlogOf([
      { severity: 'error', pages: somePages(9) },
      { severity: 'warning', pages: somePages(5) },
      { severity: 'notice', pages: somePages(1) },
    ]),
  });
  assert.strictEqual(s.priorities.length, 3);
  const area = s.priorities.find((p) => p.kind === 'area');
  assert.ok(area, 'the weakest area is missing from the priorities');
  assert.strictEqual(area.moduleKey, 'agent_readiness');
  // Below 40 it is as serious as an error, so it ranks with them.
  assert.strictEqual(area.severity, 'error');
  assert.ok(!s.priorities.some((p) => p.severity === 'notice'), 'the area should replace the least serious item');
});

test('no area is added when every module is at or above par', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([{ severity: 'error', pages: somePages(2) }]),
  });
  assert.ok(!s.priorities.some((p) => p.kind === 'area'));
});

test('the issue mix is the severity counts, as figures', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([
      { severity: 'error', pages: somePages(4) },
      { severity: 'warning', pages: somePages(2) },
      { severity: 'warning', pages: somePages(2) },
      { severity: 'notice', pages: somePages(1) },
    ]),
  });
  assert.strictEqual(s.issues.critical, 1);
  assert.strictEqual(s.issues.important, 2);
  assert.strictEqual(s.issues.minor, 1);
  assert.strictEqual(s.issues.pagesWithCritical, 4);
});

test('more pages named than crawled never prints a share over 100%', () => {
  const s = executive.buildExecutiveSummary({
    overview: overview(),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(120) }], 100),
  });
  assert.strictEqual(s.leverage.siteShare, null);
  assert.doesNotMatch(s.leverage.sentence || '', /1\d\d%/);
});

test('a module hidden from the dashboard is not counted as a gap', () => {
  const mods = [...modules(), { key: 'ai_visibility_scraped', label: 'Hidden', status: 'not_run', card: false }];
  const s = executive.buildExecutiveSummary({
    overview: overview({ mods }),
    backlog: backlogOf([{ severity: 'warning', pages: somePages(1) }]),
  });
  assert.strictEqual(s.confidence.modulesTotal, MODULE_KEYS.length);
  assert.ok(!s.confidence.caveats.some((c) => c.includes('Hidden')));
});

test('it survives a completely empty input rather than throwing', () => {
  // The dashboard must not go blank because a project has no rows yet.
  const s = executive.buildExecutiveSummary({ overview: null, backlog: null });
  assert.strictEqual(s.verdict.state, 'not_measured');
  assert.strictEqual(s.priorities.length, 0);
  assert.strictEqual(s.confidence.modulesTotal, 0);
});

// ── 9. The verdict, branch by branch (scoring plan 4.2) ─────────────────────

section('The verdict: blocked → not enough evidence → action needed → bands');

const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const withImpact = (built, impact) => ({ ...built, totals: { ...built.totals, impact } });

test('blocked is decided from data, not from card text (OV-8)', () => {
  // 8x8: SEO & GEO 45 and Agent Readiness 11 were scored off HTTP 429 pages.
  const mods = modules({
    seo_geo: { score: 45, blocked: true, blockedStatus: 429, label: 'SEO & GEO' },
    agent_readiness: { score: 11, label: 'Agent Readiness' },
    technical: { scored: false, score: null, label: 'Tech Audit' },
    hub_spoke: { scored: false, score: null },
  });
  const built = withImpact(backlogOf([{ severity: 'error', pages: somePages(1) }]), {
    // Every Agent Readiness page was refused: no card text says so.
    agent_readiness: { auditedPages: 0, refusedPages: 1, refusedStatus: 429 },
    technical: { crawlBlocked: true, scoredPages: 0 },
  });
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: built });
  assert.strictEqual(s.verdict.state, 'blocked');
  assert.match(s.verdict.sentence, /HTTP 429/);
  // Out of the areas ("Needs work"), the priorities and the audit count.
  assert.ok(!s.areas.some((a) => a.key === 'seo_geo' || a.key === 'agent_readiness'));
  assert.ok(!s.priorities.some((p) => p.moduleKey === 'seo_geo' || p.moduleKey === 'agent_readiness'));
  assert.ok(s.confidence.blocked.some((m) => m.key === 'seo_geo'));
  assert.ok(s.confidence.blocked.some((m) => m.key === 'technical'), 'a crawl that found itself blocked and scored nothing');
  assert.strictEqual(s.confidence.modulesCovered, 3, 'Hub & Spoke, Competitor and AI Visibility only');
});

test('one refused module leaves the verdict, not the whole site', () => {
  const mods = modules({
    agent_readiness: { score: 11, blocked: true, blockedStatus: 429, label: 'Agent Readiness' },
    technical: { score: 90, label: 'Tech Audit' }, seo_geo: { score: 88 }, hub_spoke: { score: 82 },
  });
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([]) });
  assert.strictEqual(s.verdict.state, 'healthy', 'Agent Readiness 11 read off a 429 is not "under 40"');
  assert.match(s.verdict.sentence, /Agent Readiness could not read the site \(HTTP 429\), so it is left out\./);
  assert.match(s.verdict.sentence, /3 of 4 areas measured\./);
});

test('the refusal sentence on a card is still a fallback', () => {
  const blocked = executive.siteBlocked([{ key: 'seo_geo', label: 'SEO & GEO', status: 'completed', detail: 'The site refused our requests (HTTP 403). Not scored.' }]);
  assert.deepStrictEqual(blocked, { status: 403, modules: ['SEO & GEO'], keys: ['seo_geo'] });
});

test('fewer than two quality scores is not enough evidence', () => {
  const mods = modules({ seo_geo: { scored: false, score: null }, agent_readiness: { scored: false, score: null }, hub_spoke: { scored: false, score: null } });
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([{ severity: 'error', pages: somePages(4) }]) });
  assert.strictEqual(s.verdict.state, 'not_enough_evidence');
  assert.match(s.verdict.sentence, /Only one area has a score/);
  assert.match(s.verdict.sentence, /1 of 4 areas measured\./);
});

test('every score older than 60 days is not enough evidence', () => {
  const old = daysAgo(75);
  const mods = modules(Object.fromEntries(MODULE_KEYS.map((k) => [k, { updatedAt: old }])));
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([]) });
  assert.strictEqual(s.verdict.state, 'not_enough_evidence');
  assert.match(s.verdict.sentence, /over 60 days old/);
});

test('scores over 28 days old say how old, beside the verdict', () => {
  const mods = modules(Object.fromEntries(MODULE_KEYS.map((k) => [k, { updatedAt: daysAgo(40) }])));
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([]) });
  assert.strictEqual(s.verdict.state, 'healthy');
  assert.match(s.verdict.sentence, /Scores are 40 days old\.$/);
  assert.strictEqual(s.verdict.oldestScoreDays, 40);
});

test('a blocking cap on 30% of SEO & GEO pages is action needed', () => {
  const built = withImpact(backlogOf([{ severity: 'error', pages: somePages(4) }]), {
    seo_geo: { auditedPages: 10, cappedPages: 4 },
  });
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: built });
  assert.strictEqual(s.verdict.state, 'action_needed');
  assert.match(s.verdict.sentence, /caps 40% of the SEO & GEO pages audited \(4 of 10\)/);
  // Below the share it is not.
  const fewer = withImpact(backlogOf([{ severity: 'error', pages: somePages(2) }]), { seo_geo: { auditedPages: 10, cappedPages: 2 } });
  assert.notStrictEqual(executive.buildExecutiveSummary({ overview: overview(), backlog: fewer }).verdict.state, 'action_needed');
});

test('the verdict says "Action needed" in its own state, never "at_risk" (OV-15)', () => {
  const built = withImpact(backlogOf([{ severity: 'error', pages: somePages(9) }]), { technical: { errorPoints: 8, errorPages: 9, scoredPages: 100 } });
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: built });
  assert.strictEqual(s.verdict.state, 'action_needed');
  assert.doesNotMatch(JSON.stringify(s.verdict), /at_risk|At risk/);
});

test('a card that needs a re-run is not covered and not averaged (OV-12)', () => {
  const mods = modules({ hub_spoke: { scored: true, score: 20, needsRerun: true, label: 'Hub & Spoke' } });
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: backlogOf([]) });
  assert.ok(!s.areas.some((a) => a.key === 'hub_spoke'));
  assert.strictEqual(s.verdict.state, 'healthy', 'its 20 would have been "under 40"');
  assert.strictEqual(s.confidence.modulesCovered, MODULE_KEYS.length - 1);
  assert.ok(s.confidence.caveats.some((c) => /Hub & Spoke needs a re-run.*covers 3 of 4 areas/.test(c)));
});

test('while Tech Audit re-crawls, the verdict says which crawl it uses (OV-9)', () => {
  const mods = modules({ technical: { status: 'running', scored: false, score: null } });
  const built = backlogOf([]);
  built.totals.crawledAt = '2026-10-09T12:00:00Z';
  const s = executive.buildExecutiveSummary({ overview: overview({ mods }), backlog: built });
  assert.match(s.verdict.sentence, /Tech Audit is re-crawling, so this uses the crawl of 9 Oct\./);
  assert.ok(s.confidence.caveats.some((c) => /re-crawling.*crawl of 9 Oct/.test(c)));
});

test('the issue box counts what the sentence counts, and lists no-impact apart (OV-6)', () => {
  const built = backlogModule.buildBacklog({
    crawl: { internalPages: 100 },
    items: [
      { key: 't:a', moduleKey: 'technical', moduleLabel: 'Tech Audit', title: 'Costing error', severity: 'error', costsPoints: true, reach: 'scored', pages: somePages(3), pageCount: 3 },
      { key: 't:b', moduleKey: 'technical', moduleLabel: 'Tech Audit', title: 'Free error', severity: 'error', costsPoints: false, reach: 'scored', pages: somePages(40), pageCount: 40 },
      { key: 't:c', moduleKey: 'technical', moduleLabel: 'Tech Audit', title: 'Site-wide', severity: 'error', costsPoints: true, reach: 'site', pages: [], pageCount: 0 },
      { key: 't:d', moduleKey: 'technical', moduleLabel: 'Tech Audit', title: 'Warning', severity: 'warning', costsPoints: true, reach: 'scored', pages: somePages(5), pageCount: 5 },
    ],
  });
  const s = executive.buildExecutiveSummary({ overview: overview(), backlog: { actions: built.actions, totals: built.totals } });
  assert.strictEqual(s.issues.critical, 1);
  assert.strictEqual(s.issues.important, 1);
  assert.strictEqual(s.issues.listedNoImpact, 1);
  assert.strictEqual(s.issues.siteWide, 1);
  assert.strictEqual(s.issues.minor, 1, 'the site-wide charge');
  assert.strictEqual(s.issues.pagesWithCritical, 3, 'not the 40 pages of the free error');
});

section('The trend follows the cards (OV-7)');

test('the trend never says "Improving" against the cards\' arrows', () => {
  // Nike: one Competitor keyword "resolved", Hub & Spoke ▼28 on its card.
  const t = executive.summariseTrend({
    modules: [
      { moduleKey: 'competitor', state: 'compared', fixed: [{ ruleId: 'kw' }], appeared: [], notRechecked: [], score: { delta: 3 } },
      { moduleKey: 'seo_geo', state: 'compared', fixed: [{ ruleId: 'a' }], appeared: [], notRechecked: [], score: { delta: -10 } },
    ],
    cardChanges: [
      { moduleKey: 'hub_spoke', direction: 'down', delta: -28 },
      { moduleKey: 'seo_geo', direction: null, delta: -10, note: 'Scoring method updated' },
      { moduleKey: 'technical', direction: null, delta: 2, note: 'Page budget changed' },
    ],
  });
  assert.strictEqual(t.direction, 'worse');
  assert.strictEqual(t.fixed, 0, 'a Competitor keyword is not a site fix, and SEO & GEO is not comparable');
  assert.strictEqual(t.scoresDown, 1);
  assert.strictEqual(t.scoresUp, 0);
});

test('Tech Audit counts in the trend through its chip', () => {
  const t = executive.summariseTrend({ modules: [], cardChanges: [{ moduleKey: 'technical', direction: 'up', delta: 4 }] });
  assert.strictEqual(t.state, 'compared');
  assert.strictEqual(t.direction, 'better');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
