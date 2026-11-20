// ── The date, coverage and adjustment lines a card shows by default ─────────
//
// Run: npm test --prefix client
//
// TA-6, OV-10, SG-7, TA-3: the default view hid every date, coverage line and
// hand-made adjustment on the cards, and "Latest evidence" took the newest run
// of any kind.

import { test } from 'node:test';
import assert from 'node:assert';

import {
  cardEvidenceLine, cardAdjustmentNote, cardSupportLine, geoHoldLine,
  oldestScoreAt, scoresFromLabel, isCurrentHubMethod, shortDate,
} from '../cardEvidence.js';

const NOW = Date.parse('2026-11-20T12:00:00Z');

test('the server line wins; otherwise the card builds one from its date and coverage', () => {
  assert.strictEqual(cardEvidenceLine({ evidenceLine: 'Crawl of 30 Sep · 1,704 of 1,850 HTML pages' }, NOW),
    'Crawl of 30 Sep · 1,704 of 1,850 HTML pages');
  assert.strictEqual(
    cardEvidenceLine({ key: 'technical', status: 'completed', updatedAt: '2026-11-10T08:00:00Z', coverage: '2,663 of 10,000 crawled pages scored' }, NOW),
    'Crawl of 10 Nov · 2,663 of 10,000 crawled pages scored',
  );
  assert.strictEqual(
    cardEvidenceLine({ key: 'competitor', status: 'completed', updatedAt: '2026-10-01T08:00:00Z' }, NOW),
    '1 Oct (50 days old)',
  );
  assert.strictEqual(
    cardEvidenceLine({ key: 'seo_geo', status: 'completed', updatedAt: '2026-10-09T08:00:00Z', note: 'This score covers the homepage only.' }, NOW),
    'Homepage only · 9 Oct (42 days old)',
  );
  assert.strictEqual(cardEvidenceLine({ key: 'technical', status: 'running', updatedAt: '2026-11-19T08:00:00Z' }, NOW), null);
});

test('a hand-made adjustment is said once, visibly', () => {
  const m = { adjustmentNote: '2 checks hidden (+11 points; 71 with them)', detail: 'Errors on 9 pages · 2 checks hidden — excluded from this score', hiddenChecksNote: '2 checks hidden — excluded from this score' };
  assert.strictEqual(cardAdjustmentNote(m), '2 checks hidden (+11 points; 71 with them)');
  assert.strictEqual(cardAdjustmentNote({ hiddenChecksNote: '1 check hidden — excluded from this score' }), '1 check hidden — excluded from this score');
  const old = { coverage: '10 of 12 pages', detail: 'Errors on 9 pages · 1 check hidden — excluded from this score', hiddenChecksNote: '1 check hidden — excluded from this score' };
  assert.strictEqual(cardSupportLine(old, ['3 Oct · 10 of 12 pages', cardAdjustmentNote(old)]), 'Errors on 9 pages');
});

test('the GEO hold on the SEO & GEO card', () => {
  assert.match(geoHoldLine({ key: 'seo_geo', sideScores: { pages: 3, geoDetail: { capped: 3 } } }), /GEO held on 3 of 3 pages by a rule-based check/);
  assert.strictEqual(geoHoldLine({ key: 'seo_geo', sideScores: { pages: 3, geoDetail: { capped: 0 } } }), null);
  assert.strictEqual(geoHoldLine({ key: 'technical' }), null);
});

test('"Scores from" is the oldest finished score, not the newest run of any kind', () => {
  const modules = [
    { key: 'technical', status: 'completed', scored: true, score: 70, updatedAt: '2026-10-04T00:00:00Z' },
    { key: 'seo_geo', status: 'failed', scored: false, updatedAt: '2026-11-19T00:00:00Z' },
    { key: 'hub_spoke', status: 'running', scored: true, score: 60, updatedAt: '2026-11-20T00:00:00Z' },
    { key: 'ai_visibility', card: false, status: 'completed', scored: true, score: 10, updatedAt: '2026-01-01T00:00:00Z' },
    { key: 'competitor', status: 'completed', metric: { value: 40 }, updatedAt: '2026-10-20T00:00:00Z' },
    { key: 'agent_readiness', status: 'completed', blocked: true, updatedAt: '2026-09-01T00:00:00Z' },
  ];
  assert.strictEqual(oldestScoreAt(modules), '2026-10-04T00:00:00.000Z');
  assert.strictEqual(scoresFromLabel(modules, NOW), 'Scores from 4 Oct (47 days old)');
  assert.strictEqual(scoresFromLabel([{ key: 'technical', status: 'failed', updatedAt: '2026-11-19T00:00:00Z' }], NOW), null);
});

test('only an analysis stamped with the current Hub & Spoke method counts as current', () => {
  assert.strictEqual(isCurrentHubMethod(2), true);
  assert.strictEqual(isCurrentHubMethod('v2'), true);
  assert.strictEqual(isCurrentHubMethod(1), false);
  assert.strictEqual(isCurrentHubMethod(undefined), false);
  assert.strictEqual(isCurrentHubMethod(null), false);
});

test('dates read "30 Sep", with the year only when it is not this year', () => {
  assert.strictEqual(shortDate('2026-09-30T10:00:00Z', NOW), '30 Sep');
  assert.strictEqual(shortDate('2025-09-30T10:00:00Z', NOW), '30 Sep 2025');
  assert.strictEqual(shortDate(null, NOW), null);
});

