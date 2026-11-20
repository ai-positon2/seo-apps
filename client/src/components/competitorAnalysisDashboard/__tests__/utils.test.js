// ── Competitor dashboard: unknown is not zero ───────────────────────────────
//
// Run: npm test --prefix client
//
// A rival whose numbers failed to load was ranked as 0 (pushing the client up
// to "#1 of 4"), a site that blocked the sitemap check showed "0 pages", and a
// branded count capped at 40 rows was drawn as "100% non-branded".

import { test } from 'node:test';
import assert from 'node:assert';

import {
  computeClientStat, rankedRows, unlessFailed, brandedCountText, hasBrandedShare,
  sitemapStatusText, sitemapFootnote, isSitemapPartial,
  bumpClientLoad, isClientLoading,
  trafficOf, medianOf, sharePct, marketPositionSentence,
} from '../utils.js';

test('a reload for a client the reader left never leaves the selected one loading', () => {
  // Reader on A starts a read, switches to B (B's read starts), then A's run
  // finishes and reloads A. Every read settles; B must end not loading.
  let loads = {};
  loads = bumpClientLoad(loads, 'A', 1);
  loads = bumpClientLoad(loads, 'B', 1);
  assert.strictEqual(isClientLoading(loads, 'B'), true);
  loads = bumpClientLoad(loads, 'A', 1);   // A's run finished → reload A
  loads = bumpClientLoad(loads, 'B', -1);  // B answered
  assert.strictEqual(isClientLoading(loads, 'B'), false);
  assert.strictEqual(isClientLoading(loads, 'A'), true);
  loads = bumpClientLoad(loads, 'A', -1);
  loads = bumpClientLoad(loads, 'A', -1);
  assert.deepStrictEqual(loads, {});
  // No client, no state; never negative.
  assert.strictEqual(isClientLoading(loads, ''), false);
  assert.deepStrictEqual(bumpClientLoad({}, 'A', -1), {});
  assert.deepStrictEqual(bumpClientLoad(undefined, '', 1), {});
});

const client = { domain: 'me.com', isClient: true, v: 50 };

test('an unmeasured competitor is left out of the rank, not ranked as 0', () => {
  const domains = [client, { domain: 'a.com', v: 100 }, { domain: 'b.com', v: null }, { domain: 'c.com', v: undefined }];
  const stat = computeClientStat(domains, (d) => d.v);
  assert.strictEqual(stat.rank, 2);
  assert.strictEqual(stat.total, 2);
  assert.strictEqual(stat.unmeasured, 2);
  assert.strictEqual(stat.isLeader, false);
});

test('a failed Semrush call reads as unknown even where an old snapshot stored 0', () => {
  const authority = unlessFailed('backlinksOverview', (d) => d.authorityScore);
  const domains = [{ ...client, authorityScore: 30 }, { domain: 'x.com', authorityScore: 0, fetchErrors: ['backlinksOverview'] }];
  const stat = computeClientStat(domains, authority);
  assert.strictEqual(stat.total, 1);
  assert.strictEqual(stat.unmeasured, 1);
});

test('ranked rows put unknown rows last with no value, and the leader is measured', () => {
  const { rows, leader } = rankedRows([{ domain: 'z', v: null }, { domain: 'y', v: 5 }, { domain: 'x', v: 9 }], (d) => d.v);
  assert.deepStrictEqual(rows.map((r) => [r.id, r.value, r.unknown]), [['x', 9, false], ['y', 5, false], ['z', null, true]]);
  assert.strictEqual(leader, 9);
});

test('a blocked or missing sitemap is a status, never a 0 bar', () => {
  const blocked = { domain: '8x8.com', sitemapStatus: 'blocked', totalUrls: null, error: 'Site blocked our request (HTTP 429).' };
  const { rows } = rankedRows([blocked, { domain: 'v.com', sitemapStatus: 'found', totalUrls: 40 }], (d) => d.totalUrls, (d) => d.sitemapStatus !== 'found');
  assert.strictEqual(rows[1].unknown, true);
  assert.match(sitemapStatusText(blocked), /blocked our request/);
  assert.match(sitemapFootnote(blocked), /HTTP 429/);
  assert.strictEqual(sitemapStatusText({ sitemapStatus: 'found' }), null);
  assert.strictEqual(isSitemapPartial({ sitemapStatus: 'found', partial: true }), true);
  assert.strictEqual(isSitemapPartial({ sitemapStatus: 'found' }), false);
});

test('a capped branded count reads "40+" and has no share to draw', () => {
  const capped = { brandedKeywordCount: 40, brandedKeywordCountCapped: true, nonBrandedKeywordCount: 3786587 };
  assert.strictEqual(brandedCountText(capped), '40+');
  assert.strictEqual(hasBrandedShare(capped), false);
  const real = { brandedKeywordCount: 12, brandedKeywordCountCapped: false, nonBrandedKeywordCount: 900 };
  assert.strictEqual(brandedCountText(real), '12');
  assert.strictEqual(hasBrandedShare(real), true);
  assert.strictEqual(brandedCountText({ brandedKeywordCount: null }), '—');
});

// CR-5: Cabinet read "#1 of 2 · 2.0× vs. median" over a rival stored at 0
// traffic. A 0 is Semrush having no figure, so it is "No Semrush data".
test('zero or missing traffic is no Semrush data, not a figure', () => {
  const t = (v, extra = {}) => ({ domainRank: { organicTraffic: v }, ...extra });
  assert.strictEqual(trafficOf(t(0)), null);
  assert.strictEqual(trafficOf(t(null)), null);
  assert.strictEqual(trafficOf(t(undefined)), null);
  assert.strictEqual(trafficOf(t(1200, { fetchErrors: ['domainRank'] })), null);
  assert.strictEqual(trafficOf(t(1200)), 1200);
  const stat = computeClientStat([
    { domain: 'joincabinet.com', isClient: true, domainRank: { organicTraffic: 2000 } },
    { domain: 'rival.com', domainRank: { organicTraffic: 0 } },
  ], trafficOf);
  assert.strictEqual(stat.total, 1);
  assert.strictEqual(stat.unmeasured, 1);
  const { rows } = rankedRows([{ domain: 'z', domainRank: { organicTraffic: 0 } }, { domain: 'y', domainRank: { organicTraffic: 5 } }], trafficOf);
  assert.deepStrictEqual(rows.map((r) => [r.id, r.unknown]), [['y', false], ['z', true]]);
});

// CR-13: one median on the tab — the median rival, the client left out.
test('the KPI median is the median rival, as on the market-position line', () => {
  const domains = [
    { domain: 'nike.com', isClient: true, v: 1000 },
    { domain: 'a.com', v: 50 }, { domain: 'b.com', v: 100 }, { domain: 'c.com', v: 300 },
  ];
  const stat = computeClientStat(domains, (d) => d.v);
  assert.strictEqual(stat.medianValue, 100);
  assert.strictEqual(medianOf([50, 300, 100, 200]), 150);
  assert.strictEqual(medianOf([]), null);
});

// CR-12: the big number said 0.1% and the sentence beneath it 0%.
test('the sentence under the big number rounds like the big number', () => {
  const ts = { ratio: 0.0012, strongestDomain: 'fortinet.com' };
  assert.strictEqual(sharePct(ts.ratio), '0.1%');
  assert.match(marketPositionSentence(ts), /is 0\.1% of fortinet\.com’s/);
  assert.match(marketPositionSentence({ ratio: 9.06, strongestDomain: 'footlocker.com' }), /906% of its search traffic/);
  assert.doesNotMatch(marketPositionSentence({ ratio: null, aheadOfAll: true }), /you lead/);
});
