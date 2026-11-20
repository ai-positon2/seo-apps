// ── The health score and the panel that shows its working ────────────────────
//
// Run: npm test --prefix client   (or node --test client/src/**/__tests__)
//
// These are pure functions over plain data, which is why they are testable at
// all: healthMetrics takes crawl results and findings, and the two presenters
// take its output. Nothing here renders a component.
//
// The property that matters is in `the parts add up to the whole`. The panel in
// components/crawlScope/report/OverviewPanel.jsx exists to show the formula
// behind a score a client is asked to trust — and it printed a total that
// disagreed with the score, because `health` rounds once at the end and the
// breakdown used to round each band separately. A score of 78 sat beside the
// words "How the 23 points were lost".

import { test } from 'node:test';
import assert from 'node:assert';

import {
  healthMetrics, healthScoreBreakdown, healthScoreExplanation,
} from '../crawlHelpers.js';

/** `html` internal HTML pages, the first N of each severity carrying an issue. */
function pages(html, { errors = 0, warnings = 0, notices = 0 } = {}) {
  return Array.from({ length: html }, (_, i) => {
    const issues = [];
    if (i < errors) issues.push({ severity: 'error' });
    if (i < warnings) issues.push({ severity: 'warning' });
    if (i < notices) issues.push({ severity: 'notice' });
    return { url: `https://example.com/${i}`, scope: 'Internal', contentType: 'text/html', issues };
  });
}

const totalLost = (metrics) => healthScoreBreakdown(metrics).reduce((sum, b) => sum + b.points, 0);

test('the parts add up to the whole, for every shape of crawl', () => {
  // Exhaustive over a range wide enough to cover every rounding boundary the
  // three weights can produce. A sampled version of this passed before the fix.
  let checked = 0;
  for (let html = 1; html <= 40; html += 1) {
    for (let errors = 0; errors <= html; errors += 1) {
      for (let warnings = 0; warnings <= html; warnings += 1) {
        for (let notices = 0; notices <= html; notices += 1) {
          const metrics = healthMetrics(pages(html, { errors, warnings, notices }), []);
          assert.strictEqual(
            totalLost(metrics), 100 - metrics.health,
            `${html} pages / ${errors}e ${warnings}w ${notices}n: score ${metrics.health} `
            + `but the breakdown says ${totalLost(metrics)} points were lost`,
          );
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked > 10000, `only ${checked} combinations were checked`);
});

test('the case that shipped broken: a loss that does not round evenly still adds up', () => {
  // v4's version: two pages, one in error, scored 78 beside "23 points lost".
  // v5 (40 points per distinct error rule per page, averaged): three pages, one
  // with an error, is 13.33 points, which rounds to a score of 87 and 13 lost.
  const metrics = healthMetrics(pages(3, { errors: 1 }), []);
  assert.strictEqual(metrics.health, 87);
  assert.strictEqual(totalLost(metrics), 13);
});

test('v6: the score moves with how many problems a page has, not only whether it has one', () => {
  // v4 scored both of these 70: every page with a warning and a notice.
  const light = healthMetrics(pages(4, { warnings: 4, notices: 4 }), []);
  const heavy = pages(4);
  for (const page of heavy) {
    page.issues = ['a', 'b', 'c', 'd', 'e'].flatMap((id) => [{ id: `w-${id}`, severity: 'warning' }, { id: `n-${id}`, severity: 'notice' }]);
  }
  // v6: notices cost nothing, so a warning and a notice is 90, and five of
  // each is 50.
  assert.strictEqual(light.health, 90);
  assert.strictEqual(healthMetrics(heavy, []).health, 50);
});

test('v5: redirects, error pages and status-only probes are not scored as pages', () => {
  const results = [
    ...pages(2),
    { url: 'https://example.com/old', scope: 'Internal', contentType: 'text/html', status: 301, issues: [] },
    { url: 'https://example.com/gone', scope: 'Internal', contentType: 'text/html', status: 404, issues: [] },
    { url: 'https://example.com/far', scope: 'Internal', contentType: 'text/html', status: 200, probe: true, issues: [] },
  ];
  results[0].issues = [{ id: 'e', severity: 'error' }];
  const metrics = healthMetrics(results, []);
  assert.strictEqual(metrics.htmlCount, 2);
  assert.strictEqual(metrics.health, 80);
});

test('no band is ever credited with a negative deduction', () => {
  for (let html = 1; html <= 12; html += 1) {
    for (let errors = 0; errors <= html; errors += 1) {
      const metrics = healthMetrics(pages(html, { errors, warnings: html, notices: html }), []);
      for (const band of healthScoreBreakdown(metrics)) {
        assert.ok(band.points >= 0, `${band.label} deducted ${band.points}`);
      }
    }
  }
});

test('a band with no affected pages deducts nothing', () => {
  const metrics = healthMetrics(pages(10, { errors: 3 }), []);
  const byLabel = Object.fromEntries(healthScoreBreakdown(metrics).map((b) => [b.label, b]));
  assert.strictEqual(byLabel.Warnings.points, 0);
  assert.strictEqual(byLabel.Notices.points, 0);
  // Every band is listed even at zero: the panel is meant to read as the whole
  // formula, not only the parts that hurt.
  assert.strictEqual(healthScoreBreakdown(metrics).length, 3);
});

test('a clean crawl scores 100 and deducts nothing', () => {
  const metrics = healthMetrics(pages(25), []);
  assert.strictEqual(metrics.health, 100);
  assert.strictEqual(totalLost(metrics), 0);
  assert.match(healthScoreExplanation(metrics), /clean 100/);
});

test('no HTML pages is not scored, rather than scored zero', () => {
  // §16.11: an absent measurement must never be reported as a bad one. A crawl
  // that fetched only redirects and images has nothing to score.
  const metrics = healthMetrics([{ url: 'https://example.com/a.png', scope: 'Internal', contentType: 'image/png', issues: [] }], []);
  assert.strictEqual(metrics.health, null);
  assert.deepStrictEqual(healthScoreBreakdown(metrics), []);
  assert.match(healthScoreExplanation(metrics), /Run a crawl/);
});

test('external results are outside the score entirely', () => {
  const internal = pages(4, { errors: 2 });
  const withExternal = [
    ...internal,
    { url: 'https://other.example/', scope: 'External', contentType: 'text/html', issues: [{ severity: 'error' }] },
  ];
  assert.strictEqual(
    healthMetrics(withExternal, []).health,
    healthMetrics(internal, []).health,
    'a broken link on somebody else\'s site must not move this site\'s score',
  );
});

test('the explanation quotes the same deductions the panel draws', () => {
  // These were two independent computations of one number and could disagree.
  const metrics = healthMetrics(pages(7, { errors: 3, warnings: 5, notices: 2 }), []);
  const sentence = healthScoreExplanation(metrics);
  for (const band of healthScoreBreakdown(metrics)) {
    if (!band.pages) continue;
    assert.ok(
      sentence.includes(`−${band.points} from ${band.pages} page(s)`),
      `the panel deducts ${band.points} for ${band.label}, the sentence says "${sentence}"`,
    );
  }
  assert.ok(sentence.includes(`${metrics.health} out of 100`), sentence);
});

test('only page-scoped findings count towards the per-page bands', () => {
  // A sitewide misconfiguration is one problem, not one per page, and inflating
  // the page tally with it would deduct up to 45 points for a single robots.txt.
  const results = pages(10);
  const findings = [
    { url: 'https://example.com/0', severity: 'error', scope: 'page' },
    { url: 'https://example.com/', severity: 'error', scope: 'site' },
    { url: 'https://example.com/app.css', severity: 'error', scope: 'resource' },
  ];
  assert.strictEqual(healthMetrics(results, findings).affectedErrorPages, 1);
});

test('v7: a problem no scored page carries costs once for the site, and the panel shows it', () => {
  // thoughtworks scored 83 while 8,000 of its pages refused the crawl: site-wide
  // and off-page problems were listed but cost nothing.
  const results = pages(10);
  const findings = [
    { url: 'https://example.com/', ruleId: 'crawl-blocked', severity: 'error', scope: 'site' },
    { url: 'https://example.com/x', ruleId: 'crawl-blocked', severity: 'error', scope: 'site' },
    { url: 'https://example.com/old', ruleId: 'redirect-chain', severity: 'warning', scope: 'page' },
  ];
  const metrics = healthMetrics(results, findings);
  // 5 for the site-wide error rule (once, not per URL) + 1 for the off-page warning.
  assert.strictEqual(metrics.health, 94);
  const site = healthScoreBreakdown(metrics).find((b) => b.key === 'site');
  assert.strictEqual(site.points, 6);
  assert.strictEqual(totalLost(metrics), 6);
  assert.match(healthScoreExplanation(metrics), /−6 for site-wide problems/);
  // A rule that is also on a scored page is charged there, not again here.
  const both = [...findings, { url: 'https://example.com/0', ruleId: 'redirect-chain', severity: 'warning', scope: 'page' }];
  assert.strictEqual(healthMetrics(results, both).bandLoss.site, 5);
});

test('pages with any problem are counted once, never more than the pages crawled', () => {
  // The issues tab read "7,895 findings on 2140 of 1136 pages": it added the
  // three per-severity page counts, which overlap whenever a page carries more
  // than one kind of problem.
  const metrics = healthMetrics(pages(10, { errors: 3, warnings: 8, notices: 10 }), []);
  assert.strictEqual(
    metrics.affectedErrorPages + metrics.affectedWarningPages + metrics.affectedNoticePages, 21,
  );
  assert.strictEqual(metrics.affectedAnyPages, 10);
  assert.ok(metrics.affectedAnyPages <= metrics.htmlCount);

  const findings = [
    { url: 'https://example.com/0', severity: 'error', scope: 'page' },
    { url: 'https://example.com/0', severity: 'warning', scope: 'page' },
    { url: 'https://example.com/1', severity: 'notice', scope: 'page' },
    { url: 'https://example.com/app.css', severity: 'error', scope: 'resource' },
  ];
  assert.strictEqual(healthMetrics(pages(10), findings).affectedAnyPages, 2);
});

test('pages that refused the crawler are neither clean nor broken: they are not counted', () => {
  // Bot protection answered 3 of 4 pages with a 403. Counted, the 403s scored
  // the site 66 for a firewall setting; left in the denominator but not the
  // numerator, they would have made it look healthier the more it refused.
  const results = pages(4);
  for (const refused of results.slice(1)) refused.crawlRefused = true;
  const findings = [
    ...results.slice(1).map((r) => ({ url: r.url, severity: 'error', scope: 'page', crawlRefused: true })),
    { url: results[0].url, severity: 'warning', scope: 'page' },
  ];
  const metrics = healthMetrics(results, findings);
  assert.strictEqual(metrics.htmlCount, 1);
  assert.strictEqual(metrics.refusedCount, 3);
  assert.strictEqual(metrics.affectedErrorPages, 0);
  assert.strictEqual(metrics.health, 100 - 10, 'one page, one warning rule');

  for (const r of results) r.crawlRefused = true;
  assert.strictEqual(healthMetrics(results, findings).health, null, 'a site that refused every page has no score');
});

test('each rule’s cost adds up to its severity’s loss, cap included', () => {
  // Page 0 fails eleven rules (3 errors, 5 warnings, 3 notices = 170 raw
  // points; notices cost nothing in v6), so the 100-point cap scales every one
  // of its rules down.
  const heavy = { url: 'https://example.com/0', scope: 'Internal', contentType: 'text/html', issues: [
    ...['e1', 'e2', 'e3'].map((id) => ({ id, severity: 'error' })),
    ...['w1', 'w2', 'w3', 'w4', 'w5'].map((id) => ({ id, severity: 'warning' })),
    ...['n1', 'n2', 'n3'].map((id) => ({ id, severity: 'notice' })),
  ] };
  const light = [1, 2, 3].map((i) => ({
    url: `https://example.com/${i}`, scope: 'Internal', contentType: 'text/html',
    issues: [{ id: 'w1', severity: 'warning' }, { id: 'w1', severity: 'warning' }, { id: 'n1', severity: 'notice' }],
  }));
  const metrics = healthMetrics([heavy, ...light], []);
  for (const severity of ['error', 'warning', 'notice']) {
    const sum = metrics.ruleLoss.filter((r) => r.severity === severity).reduce((s, r) => s + r.points, 0);
    assert.ok(Math.abs(sum - metrics.bandLoss[severity]) < 1e-9, `${severity}: ${sum} vs ${metrics.bandLoss[severity]}`);
  }
  const w1 = metrics.ruleLoss.find((r) => r.ruleId === 'w1');
  assert.strictEqual(w1.pages, 4, 'counted once per page, however often it repeats');
  assert.strictEqual(w1.cappedPages, 1);
  // Three uncapped pages at 10 points, one capped page at 10 × 100/170, over 4 pages.
  assert.ok(Math.abs(w1.points - (30 + 1000 / 170) / 4) < 1e-9);
  assert.deepStrictEqual(metrics.ruleLoss.map((r) => r.points), [...metrics.ruleLoss.map((r) => r.points)].sort((a, b) => b - a));
});

test('3.6: what fixing a rule wins back is exact on pages at the 100-point cap', async () => {
  const { fewestFixesPlan } = await import('../../chat/screenWorking.js');
  // Page 0 fails three error rules (120 raw, capped at 100); page 1 is clean.
  const results = pages(2);
  results[0].issues = [{ id: 'a', severity: 'error' }, { id: 'b', severity: 'error' }, { id: 'c', severity: 'error' }];
  const metrics = healthMetrics(results, []);
  assert.strictEqual(metrics.health, 50);
  const a = metrics.ruleLoss.find((r) => r.ruleId === 'a');
  // Its share of the capped loss is 100/3 ÷ 2 pages ≈ 16.7, but fixing it
  // leaves 80 on that page: a gain of 20 ÷ 2 = 10.
  assert.ok(Math.abs(a.points - 50 / 3) < 1e-9);
  assert.strictEqual(a.gainIfFixed, 10);
  assert.strictEqual(Math.round(100 - metrics.exactLossWithout(new Set(['error|a']))), 60);
  // Adding shares says one fix reaches 67 (50 + 16.7); page by page it is 60,
  // and 70 takes a second fix (40 left on the page: 100 − 20 = 80).
  const plan = fewestFixesPlan(metrics);
  assert.match(plan[60], /^1 fix .* the score becomes 60/);
  assert.match(plan[70], /^2 fixes .* the score becomes 80/);
});

test('TA-1: stored Cloudflare email-protection findings cost nothing and list nowhere', async () => {
  const { issueGroups, siteScopedGroups, withEffectiveIssues, isCdnManagedFinding } = await import('../crawlHelpers.js');
  // A crawl stored before the crawler skipped /cdn-cgi/l/email-protection:
  // a "broken link" to it on every page with an email link, and the address
  // itself a 404 page with page-4xx.
  const email = 'https://example.com/cdn-cgi/l/email-protection#a1b2';
  const results = [
    ...pages(2),
    { url: 'https://example.com/cdn-cgi/l/email-protection', scope: 'Internal', contentType: 'text/html', status: 404, issues: [] },
  ];
  const findings = [
    { ruleId: 'broken-internal-links', severity: 'error', scope: 'page', url: 'https://example.com/0', targetUrl: email },
    { ruleId: 'broken-internal-links', severity: 'error', scope: 'page', url: 'https://example.com/1', targetUrl: email },
    { ruleId: 'page-4xx', severity: 'error', scope: 'page', url: 'https://example.com/cdn-cgi/l/email-protection' },
    { ruleId: 'title-short', severity: 'warning', scope: 'page', url: 'https://example.com/1' },
  ];
  const effective = withEffectiveIssues(results, findings);
  const metrics = healthMetrics(effective, findings);
  // Only the warning on /1 costs points: 10 over 2 pages, and nothing at site level.
  assert.strictEqual(metrics.health, 95);
  assert.strictEqual(metrics.affectedErrorPages, 0);
  assert.deepStrictEqual(issueGroups(effective, findings).map((g) => g.id), ['title-short']);
  assert.deepStrictEqual(siteScopedGroups(findings), []);
  assert.strictEqual(isCdnManagedFinding(findings[0]), true);
  assert.strictEqual(isCdnManagedFinding(findings[3]), false);
});
