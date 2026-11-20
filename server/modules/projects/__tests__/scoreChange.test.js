// ── D7: did a score go up or down since the last measurement ────────────────
//
// Run: node --test modules/projects/__tests__/scoreChange.test.js

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { changeOf } = require('../overview');

test('a rise, a fall and no change', () => {
  assert.equal(changeOf(76, 66, '2026-10-01').direction, 'up');
  assert.equal(changeOf(76, 66, '2026-10-01').delta, 10);
  assert.equal(changeOf(60, 66).direction, 'down');
  assert.equal(changeOf(66.4, 65.6).direction, 'same', 'both round to 66');
});

test('nothing to compare gives no indicator', () => {
  assert.equal(changeOf(null, 66), null);
  assert.equal(changeOf(70, undefined), null);
});

// ── Like for like (1.14: SG-6, SG-8, HS-06, HS-07, AR-9) ────────────────────
//
// A basis string is not the page set. Per-page bases name their counts ("Mean
// of 12 page score(s) from …"), so comparing whole strings called a page-count
// change a method change, and two runs over different pages with one method
// were compared as a trend.

const db = require('../../../services/db');
const { comparability, moduleChanges } = require('../overview');

const SEO = 'the SEO & GEO audit (v4)';
const perPage = (n) => `Mean of ${n} page score(s) from ${SEO}`;

test('the same method over different pages is "Different pages audited", never "method updated"', () => {
  // Cabinet: the homepage and /contact-us scored the same in both runs; the
  // other pages differed after the model selection failed.
  assert.equal(comparability('seo_geo', { basis: perPage(5), pageSig: 'a' }, { basis: perPage(5), pageSig: 'b' }), 'pages');
  // The previous run was the homepage-only setup run (SG-8, AR-9).
  assert.equal(comparability('seo_geo', { basis: perPage(12), pageSig: 'a' }, { basis: SEO, pageSig: 'url:https://x.com/' }), 'pages');
  assert.equal(comparability('agent_readiness', { basis: perPage(12), pageSig: 'a' }, { basis: perPage(9), pageSig: 'a' }), null,
    'same pages, same method: compared, whatever the counts in the sentence');
  assert.equal(comparability('seo_geo', { basis: perPage(5), pageSig: 'a' }, { basis: 'Mean of 5 page score(s) from the SEO & GEO audit (v3)', pageSig: 'a' }), 'method');
});

test('Hub and Spoke compares only the same formula, selection and page count', () => {
  const v2 = { healthVersion: 2, selectionVersion: '3', scope: 'informational', pagesAnalyzed: 290 };
  assert.equal(comparability('hub_spoke', v2, { ...v2 }), null);
  // Nike: 793 informational pages against a 290-page analysis of every page type.
  assert.equal(comparability('hub_spoke', { ...v2, pagesAnalyzed: 793 }, v2), 'pages');
  assert.equal(comparability('hub_spoke', v2, { ...v2, selectionVersion: null, scope: null }), 'pages');
  // v1 (unstamped, basis without "(v2)") against v2.
  assert.equal(comparability('hub_spoke', v2, { ...v2, healthVersion: null, basis: 'Content Architect: mean cluster health — … spoke count in range 15' }), 'method');
  // HS-07: a card read from the saved analysis against a run, both v2: no
  // "method updated" from the two different basis sentences.
  assert.equal(comparability('hub_spoke', { ...v2, basis: 'the mean of every cluster’s health in the Content Architect analysis' },
    { ...v2, healthVersion: null, basis: 'Content Architect: mean cluster health (v2) — …' }), null);
  assert.equal(comparability('hub_spoke', v2, v2, { archived: 3 }), 'topics');
});

function withRows(t, runs, facts) {
  t.mock.method(db, 'rows', async (sql) => (/payload->>'pagesAnalyzed'/.test(sql) ? facts : runs));
}

test('a Hub and Spoke move of 5 or less is no change; a different page set is not compared', async (t) => {
  const facts = (id, pages, extra = {}) => ({
    id, score_basis: 'Content Architect: mean cluster health (v2) — …', target_url: null, page_count: 0, page_sig: null,
    pages_analyzed: String(pages), cluster_count: '20', health_version: '2', selection_version: '3', scope: 'informational', ...extra,
  });
  const card = { key: 'hub_spoke', score: 57, scoreBasis: 'Content Architect: mean cluster health (v2) — …' };
  const terminal = { id: 'now', created_at: '2026-11-16T10:00:00Z', score_basis: card.scoreBasis };
  const prev = { id: 'then', module_key: 'hub_spoke', score: 61, score_basis: card.scoreBasis, created_at: '2026-11-15T10:00:00Z' };
  const evidence = new Map([['hub_spoke', { terminal }]]);

  withRows(t, [prev], [facts('now', 290), facts('then', 300)]);
  const noise = (await moduleChanges('p', [card], evidence)).get('hub_spoke');
  assert.equal(noise.direction, 'same');
  assert.equal(noise.delta, -4);
  assert.equal(noise.withinNoise, true);

  t.mock.restoreAll();
  withRows(t, [{ ...prev, score: 81 }], [facts('now', 793), facts('then', 290)]);
  const nike = (await moduleChanges('p', [card], evidence)).get('hub_spoke');
  assert.equal(nike.direction, null);
  assert.equal(nike.notComparable, 'pages');
  assert.equal(nike.methodChanged, undefined);
  assert.match(nike.note, /^Different pages audited/);

  t.mock.restoreAll();
  withRows(t, [{ ...prev, score: 70 }], [facts('now', 290), facts('then', 290)]);
  const real = (await moduleChanges('p', [card], evidence)).get('hub_spoke');
  assert.equal(real.direction, 'down');
  assert.equal(real.delta, -13);
});

test('SEO & GEO: same pages compared, different pages named, method only when it changed', async (t) => {
  const card = { key: 'seo_geo', score: 67, scoreBasis: perPage(5) };
  const terminal = { id: 'now', created_at: '2026-11-16T10:00:00Z', score_basis: perPage(5) };
  const prev = { id: 'then', module_key: 'seo_geo', score: 76, score_basis: perPage(5), created_at: '2026-11-10T10:00:00Z' };
  const evidence = new Map([['seo_geo', { terminal }]]);
  const f = (id, sig) => ({ id, score_basis: perPage(5), target_url: null, page_count: 5, page_sig: sig });

  withRows(t, [prev], [f('now', 'x'), f('then', 'y')]);
  const cabinet = (await moduleChanges('p', [card], evidence)).get('seo_geo');
  assert.equal(cabinet.direction, null);
  assert.equal(cabinet.notComparable, 'pages');
  assert.match(cabinet.note, /Different pages audited/);

  t.mock.restoreAll();
  withRows(t, [prev], [f('now', 'x'), f('then', 'x')]);
  assert.equal((await moduleChanges('p', [card], evidence)).get('seo_geo').direction, 'down');
});

// ── HS-02: a score is explained with the formula that made it ───────────────

test('new analyses and runs carry the formula version; an unstamped one is the earlier method', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { CLUSTER_HEALTH_VERSION } = require('../../contentArchitect/config');
  const { hubSpokeMethodVersion, withHubSpokeEvidence, evidenceCard, MODULES } = require('../overview');
  assert.equal(CLUSTER_HEALTH_VERSION, 2);
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
  assert.match(read('contentArchitect/fullAnalysis.js'), /healthVersion: CLUSTER_HEALTH_VERSION/);
  assert.match(read('projects/moduleRunners.js'), /healthVersion: analysis\.healthVersion \?\?/);

  assert.equal(hubSpokeMethodVersion({ healthVersion: 2 }), 2);
  assert.equal(hubSpokeMethodVersion({ basis: 'Content Architect: mean cluster health (v2) — hub present 30' }), 2);
  assert.equal(hubSpokeMethodVersion({ basis: 'Content Architect: mean cluster health — spoke count in range 15' }), 1);
  assert.equal(hubSpokeMethodVersion({}), 1, 'an unstamped analysis predates the stamp: v1');

  const module = MODULES.find((m) => m.key === 'hub_spoke');
  const terminal = { id: 'r', status: 'completed', score: 75, score_basis: 'the mean of every cluster’s health in the Content Architect analysis', finished_at: '2026-09-30T14:22:00Z', findings: [], counts: {} };
  const old = withHubSpokeEvidence(evidenceCard(module, { terminal }), terminal, { pagesAnalyzed: 82, clusterCount: 13, healthVersion: null, basis: terminal.score_basis });
  assert.equal(old.methodVersion, 1);
  assert.equal(old.methodCurrent, false);
  assert.equal(old.methodNote, 'Scored with the earlier method; re-run for the current one');
  assert.equal(old.evidenceLine, 'Analysis of 30 Sep · 82 pages in 13 topics');
  const current = withHubSpokeEvidence(evidenceCard(module, { terminal }), terminal, { pagesAnalyzed: 82, clusterCount: 13, healthVersion: 2 });
  assert.equal(current.methodCurrent, true);
  assert.equal(current.methodNote, undefined);
});

test('HS-03: a Hub and Spoke run in flight keeps the last result’s score', () => {
  const { hubSpokeInFlightCard, MODULES } = require('../overview');
  const module = MODULES.find((m) => m.key === 'hub_spoke');
  const terminal = { id: 'last', status: 'completed', score: 66, band: '40 clusters', findings: [], counts: {} };
  const card = hubSpokeInFlightCard(module, { terminal, inFlight: { id: 'now', status: 'running' } });
  assert.equal(card.score, 66);
  assert.equal(card.scored, true);
  assert.equal(card.status, 'running');
  assert.equal(card.inFlightRunId, 'now');
  assert.match(card.detail, /^Re-analysing — showing the last result/);
  assert.doesNotMatch(card.detail, /Auditing the first page/);
  // Nothing scored to keep: the usual in-flight card is built instead.
  assert.equal(hubSpokeInFlightCard(module, { terminal: null, inFlight: { id: 'now' } }), null);
  assert.equal(hubSpokeInFlightCard(module, { terminal: { ...terminal, status: 'failed' }, inFlight: { id: 'now' } }), null);
});
