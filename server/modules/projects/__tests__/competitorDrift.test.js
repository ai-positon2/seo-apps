// ── Overview competitor card vs the Competitor Analysis page's list ──────────
//
// Run: node --test modules/projects/__tests__/competitorDrift.test.js
//
// Beta Bionics: the Overview card said "2nd of 4" against the project's rivals
// while the Competitor Analysis page said "#4 of 4" against its own list. When
// the sets differ the card keeps the run's figure and says what each screen
// compares (CR-3). The page's set is the snapshot it shows, host-normalised,
// not the tool's saved list (CR-1). DB and the tool's store are stubbed.

const test = require('node:test');
const assert = require('node:assert');

const db = require('../../../services/db');
const caStore = require('../../competitorAnalysis/store');
const { competitorListDrift, withCompetitorDrift } = require('../overview');
const executive = require('../insights/executive');

const runCard = {
  key: 'competitor', label: 'Competitor Research', source: 'project_run', score: 30,
  headline: '9,874 vs 32,432 estimated monthly visits',
  metric: { value: 30, display: '30%', unit: 'of ccsmed.com’s traffic', rank: '2nd of 4 tracked' },
};
const drift = { pageCompetitors: ['tandemdiabetes.com'], projectCompetitors: ['ccsmed.com'], note: 'The Competitor Analysis page compares a different list (tandemdiabetes.com)' };

test('a project-run card keeps its figure while the lists differ, and says what each screen compares', () => {
  const card = withCompetitorDrift({ ...runCard, evidenceLine: 'vs 3 competitors · 9 Oct' }, drift);
  // CR-3: the run's figure, not "—".
  assert.strictEqual(card.metric.display, '30%');
  assert.strictEqual(card.metric.value, 30);
  assert.strictEqual(card.metric.rank, '2nd of 4 tracked');
  assert.notStrictEqual(card.metric.withheld, true);
  assert.strictEqual(card.headline, runCard.headline);
  assert.strictEqual(card.comparisonNote, drift.note);
  assert.strictEqual(card.evidenceLine, 'vs 3 competitors · 9 Oct · the Competitor Analysis page compares other rivals');
  assert.match(card.detail, /Use the project’s competitors/);
});

test('the executive Market chip shows the run’s % whether or not the page compares other rivals', () => {
  const market = (mods) => executive.buildExecutiveSummary({ overview: { modules: mods }, backlog: null }).market;
  assert.strictEqual(market([withCompetitorDrift(runCard, drift)]).find((m) => m.key === 'competitor').display, '30%');
  assert.strictEqual(market([runCard]).find((m) => m.key === 'competitor').display, '30%');
});

test('AI suggestions awaiting review turn an empty competitor card into a "Review N" prompt', () => {
  const { withCompetitorReview } = require('../overview');
  const proposed = [{ host: 'adidas.com', source: 'accepted' }, { host: 'puma.com', source: 'accepted' }];
  const card = withCompetitorReview({ key: 'competitor', status: 'insufficient_data', metric: null }, [], proposed);
  assert.strictEqual(card.status, 'needs_setup');
  assert.strictEqual(card.headline, 'Review 2 suggested competitors');
  assert.strictEqual(card.setupLink, '/projects#competitors');
  assert.match(card.detail, /adidas\.com, puma\.com/);
  // Already-accepted competitors keep the card's figures; the prompt is added.
  const kept = withCompetitorReview(runCard, [{ host: 'ccsmed.com' }], proposed.slice(0, 1));
  assert.strictEqual(kept.metric.display, '30%');
  assert.match(kept.detail, /Review 1 suggested competitor in project settings/);
  // Nothing waiting: unchanged.
  assert.strictEqual(withCompetitorReview(runCard, [{ host: 'x.com' }], []), runCard);
});

test('a card read from the tool keeps its % (it is the page\'s own figure), only the rank goes', () => {
  const card = withCompetitorDrift({ ...runCard, source: 'competitor_analysis_tool' }, drift);
  assert.strictEqual(card.metric.display, '30%');
  assert.strictEqual(card.metric.rank, null);
});

const project = {
  primaryDomain: { host: 'www.betabionics.com' },
  competitors: [{ host: 't1dnutritionist.com' }, { host: 'ccsmed.com' }],
};

// `snapshotRivals` are the rivals in the snapshot the page shows (null: no
// snapshot); `toolList` the tool client's saved list, which the comparison no
// longer reads.
function stub(t, snapshotRivals, runRivals, { toolList = snapshotRivals || [], capturedAt = '2026-10-09T15:40:00Z' } = {}) {
  t.mock.method(caStore, 'getClients', async () => [
    { id: 'c1', domain: 'betabionics.com', competitors: toolList.map((domain) => ({ domain })) },
  ]);
  t.mock.method(caStore, 'getSnapshot', async () => (snapshotRivals === null ? null : {
    capturedAt,
    domains: [{ domain: 'betabionics.com', isClient: true }, ...snapshotRivals.map((domain) => ({ domain, isClient: false }))],
  }));
  t.mock.method(db, 'maybeOne', async () => ({
    domains: [{ domain: 'betabionics.com', isClient: true }, ...runRivals.map((domain) => ({ domain, isClient: false }))],
  }));
}

test('a project run measured against a different set than the page shows is flagged', async (t) => {
  stub(t, ['tandemdiabetes.com', 'insulet.com'], ['t1dnutritionist.com', 'ccsmed.com']);
  const found = await competitorListDrift(project, { source: 'project_run' }, 'run-1');
  assert.deepStrictEqual(found.pageCompetitors, ['tandemdiabetes.com', 'insulet.com']);
  assert.match(found.note, /run against t1dnutritionist\.com, ccsmed\.com; the Competitor Analysis page compares tandemdiabetes\.com, insulet\.com \(run of 9 Oct\)/);
});

test('the same set (ignoring www and order) is not flagged', async (t) => {
  stub(t, ['www.ccsmed.com', 't1dnutritionist.com'], ['t1dnutritionist.com', 'ccsmed.com']);
  assert.strictEqual(await competitorListDrift(project, { source: 'project_run' }, 'run-1'), null);
});

test('CR-1: the page’s snapshot matches the run, so stale and duplicate list entries do not flag it', async (t) => {
  // Gentle Dental: run and page both measured aspendental.com in one snapshot;
  // the saved list also held www.aspendental.com and another client's site.
  stub(t, ['aspendental.com'], ['aspendental.com'], {
    toolList: ['www.aspendental.com', 'aspendental.com', 'www.brushandfloss.com'],
  });
  assert.strictEqual(await competitorListDrift(project, { source: 'project_run' }, 'run-1'), null);
});

test('a page with no snapshot has no figure to disagree with', async (t) => {
  stub(t, null, ['ccsmed.com'], { toolList: ['tandemdiabetes.com'] });
  assert.strictEqual(await competitorListDrift(project, { source: 'project_run' }, 'run-1'), null);
});

test('a card read from the tool is flagged when the project lists other rivals', async (t) => {
  stub(t, ['tandemdiabetes.com'], []);
  const found = await competitorListDrift(project, { source: 'competitor_analysis_tool' }, null);
  assert.match(found.note, /not this project's competitors/);
});

test('CR-16: a failed automatic search is named, not offered again', () => {
  const { discoveryFailure } = require('../overview');
  assert.strictEqual(discoveryFailure({ status: 'insufficient_data', note: 'Auto-discovery found no competitors: Semrush answered 403 ' }),
    'Semrush answered 403.');
  assert.match(discoveryFailure({ status: 'insufficient_data', note: 'Auto-discovery found no competitor candidates for this site. Add them manually instead. ' }),
    /no competitor candidates/);
  assert.strictEqual(discoveryFailure({ status: 'completed', note: 'Auto-discovery found no competitors: x' }), null);
  assert.strictEqual(discoveryFailure(null), null);
});

test('the tool’s list takes a site once, with or without www (CR-1)', async (t) => {
  let call = null;
  t.mock.method(db, 'maybeOne', async (sql, params) => {
    if (/^\s*update competitor_analysis_clients/.test(sql)) { call = { sql, params }; return null; }
    return { data: { id: 'c1', competitors: [{ id: 'comp_1', domain: 'aspendental.com' }] } };
  });
  const existing = await caStore.addCompetitor('c1', { domain: 'https://www.AspenDental.com/' });
  assert.strictEqual(existing.id, 'comp_1', 'the entry already listed comes back; nothing is appended');
  assert.match(call.sql, /and not exists/);
  assert.strictEqual(call.params[3], 'aspendental.com');
  assert.strictEqual(caStore.hostKey('WWW.ccsmed.com/path'), 'ccsmed.com');
});
