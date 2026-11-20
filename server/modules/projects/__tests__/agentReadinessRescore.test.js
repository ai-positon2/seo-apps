// ── Stored Agent Readiness runs are re-scored on read ────────────────────────
//
// The overall score changed formula (v5: 70 points for core access, 20 for the
// other checks a site can do today, 10 for emerging standards). Runs stored before that keep their old score,
// so the dashboard works the new one out from each page's stored checks rather
// than paying to re-run the audits.
//
// Run: node --test modules/projects/__tests__/agentReadinessRescore.test.js

const assert = require('node:assert/strict');
const { test } = require('node:test');

const db = require('../../../services/db');
const moduleEvidence = require('../moduleEvidence');
const agentScore = require('../../../checks/agentReadinessScore');

const { rescoreAgentRuns, rescoreAgentPageRow, rescoreAgentPayload, agentPageScore } = moduleEvidence;

const IDS = Object.keys(agentScore.WEIGHTS);
const checksPassing = (passing) => IDS.map((id) => ({
  id, status: passing.includes(id) ? 'pass' : (id === 'webbotauth' ? 'info' : 'fail'),
  effort: ['robots', 'linkheaders', 'aibots', 'contentsignals'].includes(id) ? 'quick' : 'medium',
}));
const V2 = 'the agent readiness audit v2 (weighted HTTP plus on-page checks; agent-relevant Link headers, '
  + 'allow-all robots counts for AI bots, WebMCP detected in the page, no SearchAction)';

// robots, sitemap and AI bots pass: 25 under the old formula, 70 under the new
// (70 × 25 ÷ 25).
const pagePayload = () => ({
  native: {
    site: { url: 'example.com', score: 25, level: 'Level 0 — Not started', httpScore: 25, onPageMax: 0 },
    cats: [{ id: 'Discoverability', score: 70, passed: 2, total: 3 }],
    checks: checksPassing(['robots', 'sitemap', 'aibots']),
    onPageChecks: [],
  },
  site: { url: 'example.com', score: 25 },
  cats: [],
});

function withDb(t, handler) {
  t.mock.method(db, 'isDatabaseConfigured', () => true);
  const calls = [];
  t.mock.method(db, 'rows', async (sql, params) => { calls.push({ sql, params }); return handler(sql, params); });
  return calls;
}

test('a stored page report: score, level and payload in the new formula, categories untouched', () => {
  const row = { id: 'p1', module_key: 'agent_readiness', score: 25, band: 'Level 0 — Not started', payload: pagePayload() };
  const out = rescoreAgentPageRow(row);
  assert.equal(out.score, 70);
  assert.equal(out.payload.native.site.score, 70);
  assert.equal(out.payload.site.score, 70, 'the copy of site beside native follows');
  assert.equal(out.band, agentScore.levelFromScore(70));
  assert.deepEqual(out.payload.native.cats, row.payload.native.cats);
  assert.equal(row.score, 25, 'the stored row is not changed');
});

test('a page whose report lacks its checks keeps its stored score', () => {
  const truncated = { id: 'p2', module_key: 'agent_readiness', score: 41, band: 'Level 1 — Early steps', payload: { _truncated: true } };
  assert.equal(rescoreAgentPageRow(truncated).score, 41);
  assert.deepEqual(agentPageScore(41, null), { score: 41, rescored: false });
  assert.deepEqual(agentPageScore(null, { checks: checksPassing([]) }), { score: null, rescored: false }, 'an unscored page stays unscored');
  assert.equal(rescoreAgentPayload({ native: { site: { score: null }, blocked: 'HTTP 403', checks: [] } }).native.site.score, null);
});

test('other modules are left alone', () => {
  const seo = { id: 'x', module_key: 'seo_geo', score: 25, payload: pagePayload() };
  assert.equal(rescoreAgentPageRow(seo), seo);
});

test('a run\'s mean is worked out again from its pages\' stored checks', async (t) => {
  const pageChecks = (passing) => ({ checks: checksPassing(passing), onPageChecks: null, blocked: null });
  const calls = withDb(t, (sql) => {
    assert.match(sql, /from project_module_page_runs/);
    return [
      { run_id: 'r1', id: 'p1', status: 'completed', score: 25, storedChecks: pageChecks(['robots', 'sitemap', 'aibots']) }, // → 70
      { run_id: 'r1', id: 'p2', status: 'completed', score: 32, storedChecks: pageChecks(['robots', 'sitemap', 'aibots', 'mcp']) }, // → 71 (70 + 10 × 10 ÷ 69)
      { run_id: 'r1', id: 'p3', status: 'failed', score: null, storedChecks: null },
    ];
  });
  const run = {
    id: 'r1', module_key: 'agent_readiness', status: 'completed', score: 29,
    score_basis: `Mean of 2 page score(s) from ${V2}; 1 page not scored (an error page, a refused request or a failed audit)`,
    band: '2 of 3 pages scored',
    payload: { pages: [{ pageRunId: 'p1', score: 25, band: 'Level 0 — Not started' }, { pageRunId: 'p2', score: 32 }, { pageRunId: 'p3', score: null }] },
  };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(calls.length, 1, 'one query for every page of every run');
  assert.equal(out.score, 71); // mean of 70 and 71 = 70.5
  assert.match(out.score_basis, /^Mean of 2 page score\(s\) from the agent readiness audit v5/);
  assert.match(out.score_basis, /1 page not scored/);
  assert.deepEqual(out.payload.pages.map((p) => p.score), [70, 71, null]);
  assert.equal(out.payload.pages[0].band, agentScore.levelFromScore(70));
  assert.equal(run.score, 29, 'the stored row is not changed');
});

test('a run already on the current formula is not read again', async (t) => {
  const calls = withDb(t, () => []);
  const current = { id: 'r2', module_key: 'agent_readiness', score: 30, score_basis: `Mean of 1 page score(s) from ${agentScore.SCORE_BASIS}` };
  const other = { id: 'r3', module_key: 'seo_geo', score: 70, score_basis: 'x' };
  const out = await rescoreAgentRuns([current, other]);
  assert.equal(calls.length, 0);
  assert.equal(out[0], current);
  assert.equal(out[1], other);
});

test('a run with a page it cannot re-score keeps the old basis, so it reads as a method change', async (t) => {
  withDb(t, () => [
    { run_id: 'r4', id: 'p1', status: 'completed', score: 25, storedChecks: { checks: checksPassing(['robots', 'sitemap', 'aibots']) } },
    { run_id: 'r4', id: 'p2', status: 'completed', score: 40, storedChecks: null },
  ]);
  const run = { id: 'r4', module_key: 'agent_readiness', score: 33, score_basis: `Mean of 2 page score(s) from ${V2}` };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out.score, 55); // mean of 70 (re-scored) and 40 (kept)
  assert.equal(out.score_basis, run.score_basis);
});

test('a single-page run is re-scored from the report on the run row', async (t) => {
  withDb(t, (sql) => (/from project_module_page_runs/.test(sql)
    ? []
    : [{ id: 'r5', storedChecks: { checks: checksPassing(['robots', 'sitemap', 'aibots']) } }]));
  const run = { id: 'r5', module_key: 'agent_readiness', score: 25, score_basis: V2, band: 'Level 0 — Not started' };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out.score, 70);
  // The weights are today's; the checks are not (AR-8).
  assert.equal(out.score_basis, agentScore.RESCORED_BASIS);
});

test('a run stored under the v4 (90/10) basis is re-scored too', async (t) => {
  withDb(t, (sql) => (/from project_module_page_runs/.test(sql)
    ? []
    : [{ id: 'r7', storedChecks: { checks: checksPassing(['robots', 'sitemap', 'aibots']) } }]));
  const V4 = 'the agent readiness audit v4 (90 points for checks any site can ship today — robots.txt, sitemap, '
    + 'Link headers, AI bot rules, on-page checks — 10 for emerging standards)';
  const run = { id: 'r7', module_key: 'agent_readiness', score: 73, score_basis: V4 };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out.score, 70);
  assert.equal(out.score_basis, agentScore.RESCORED_BASIS);
});

test('a failed read shows the rows as stored', async (t) => {
  t.mock.method(db, 'isDatabaseConfigured', () => true);
  t.mock.method(db, 'rows', async () => { throw new Error('boom'); });
  t.mock.method(console, 'error', () => {});
  const run = { id: 'r6', module_key: 'agent_readiness', score: 25, score_basis: V2 };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out, run);
});

test('the per-page list re-scores each Agent Readiness page from its projected checks', async (t) => {
  const calls = withDb(t, (sql, params) => {
    if (/"storedChecks"/.test(sql)) {
      assert.deepEqual(params, [['p1']], 'only the scored Agent Readiness pages are read again');
      return [{ id: 'p1', storedChecks: { checks: checksPassing(['robots', 'sitemap', 'aibots']) } }];
    }
    // The SEO & GEO page is read again by its own re-score (no stored facts here).
    if (/"storedFacts"/.test(sql)) return [];
    return [
      { id: 'p1', module_key: 'agent_readiness', score: 25, band: 'Level 0 — Not started' },
      { id: 'p2', module_key: 'seo_geo', score: 70, band: 'Good' },
    ];
  });
  const pages = await moduleEvidence.pageRunsForRun('r1');
  assert.equal(calls.length, 3);
  assert.equal(pages[0].score, 70);
  assert.equal(pages[0].band, agentScore.levelFromScore(70));
  assert.equal(pages[1].score, 70);
  assert.ok(!('storedChecks' in pages[0]), 'the projected checks are not passed on');
});

test('a failed read of the stored checks leaves the page list as stored', async (t) => {
  t.mock.method(console, 'error', () => {});
  withDb(t, (sql) => {
    if (/"storedChecks"/.test(sql)) throw new Error('unsupported');
    return [{ id: 'p1', module_key: 'agent_readiness', score: 25, band: 'Level 0 — Not started' }];
  });
  const [page] = await moduleEvidence.pageRunsForRun('r1');
  assert.equal(page.score, 25);
});

test('both run scores paths store the v5 basis', () => {
  const moduleRunners = require('../moduleRunners');
  const streaming = require('../streamingAudit');
  assert.equal(moduleRunners.SCORE_BASIS.agent_readiness, agentScore.SCORE_BASIS);
  assert.equal(streaming.SCORE_BASIS.agent_readiness, agentScore.SCORE_BASIS);
  assert.ok(agentScore.SCORE_BASIS.includes(agentScore.SCORE_BASIS_MARK));
  assert.equal(agentScore.SCORE_BASIS_MARK, 'agent readiness audit v5');
});

// ── Stored data the old rules scored (AR-1, AR-3, AR-7, AR-8) ───────────────

const OLD_AIBOTS = agentScore.OLD_AIBOTS_FAIL;
// robots and sitemap pass, AI bot rules failed by the retired rule.
const oldAibotsChecks = () => checksPassing(['robots', 'sitemap'])
  .map((c) => (c.id === 'aibots' ? { ...c, tech: OLD_AIBOTS } : c));
// 8x8 / Affordable Dentures: robots.txt answered 429, the on-page checks
// "passed" on the refusal page.
const refusedChecks = (what = '429') => checksPassing(['linkheaders'])
  .map((c) => (c.id === 'robots' ? { ...c, tech: `robots.txt returned ${what}` } : c));

test('AR-1: an old-rule AI bot fail is left out of a page\'s score, not counted as a fail', () => {
  // Counted as a fail: core 14 of 25 → 39. Left out: 14 of 14 → 70.
  assert.deepEqual(agentPageScore(54, { checks: oldAibotsChecks() }), { score: 70, rescored: true });
  // A v5 report never carries the old text; it is scored as stored.
  const current = agentPageScore(54, { checks: checksPassing(['robots', 'sitemap']), current: true });
  assert.equal(current.score, 39);
});

test('AR-1/AR-7: a stored report marks the old AI bot fail "not re-checked" and the quick wins leave it out', () => {
  const stored = { site: { url: 'nike.com', score: 54, level: 'Level 1 — Early steps', quickWinScore: 91 }, cats: [], checks: oldAibotsChecks(), onPageChecks: [] };
  const out = agentScore.rescoreStoredReport(stored);
  const aibots = out.checks.find((c) => c.id === 'aibots');
  assert.equal(aibots.status, 'info');
  assert.equal(aibots.olderRule, true);
  assert.deepEqual(out.olderRules, ['aibots']);
  assert.equal(out.site.score, 70);
  // linkheaders (now: 20) and contentsignals (future: 10 × 9 ÷ 69 = 1.3);
  // the retired AI bot rule is not a 31-point "quick win".
  assert.equal(out.site.quickWinScore, 91);
  assert.equal(out.site.quickWinCount, 2);
  assert.equal(agentScore.rescoreStoredReport(out), out, 'a re-scored report is not re-scored again');
});

test('AR-3: a page whose robots.txt was refused is not scored, and a run of them is blocked', async (t) => {
  for (const what of ['401', '403', '429', 'no response']) {
    assert.deepEqual(agentPageScore(11, { checks: refusedChecks(what) }), { score: null, rescored: true, blocked: true }, what);
  }
  // A 404 robots.txt is no refusal.
  assert.equal(agentPageScore(11, { checks: refusedChecks('404') }).blocked, undefined);
  // Under v5 a refused robots.txt with a readable page is scored (the page decides).
  assert.equal(agentPageScore(11, { checks: refusedChecks('429'), current: true }).blocked, undefined);

  withDb(t, (sql) => (/from project_module_page_runs/.test(sql)
    ? [{ run_id: 'r8', id: 'p1', status: 'completed', score: 12, storedChecks: { checks: refusedChecks('429') } }]
    : []));
  const run = {
    id: 'r8', module_key: 'agent_readiness', status: 'completed', score: 11, score_basis: V2, band: 'Homepage audited',
    counts: { error: 9, warning: 0, notice: 3, info: 0 }, findings: [{ ruleId: 'agent-robots' }],
  };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out.score, null);
  assert.equal(out.blocked, true);
  assert.equal(out.band, 'Blocked — not measured');
  assert.equal(out.score_basis, null);
  assert.deepEqual(out.findings, []);
});

test('AR-3: one refused page leaves the mean and the coverage line counts it out', async (t) => {
  withDb(t, () => [
    ...['p1', 'p2', 'p3', 'p4'].map((id) => ({ run_id: 'r9', id, status: 'completed', score: 44, storedChecks: { checks: oldAibotsChecks() } })),
    { run_id: 'r9', id: 'p5', status: 'completed', score: 0, storedChecks: { checks: refusedChecks('429') } },
  ]);
  const run = {
    id: 'r9', module_key: 'agent_readiness', status: 'completed', score: 36, band: '5 pages audited',
    score_basis: `Mean of 5 page score(s) from ${V2}`,
    payload: { pages: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({ pageRunId: id, score: 44, band: 'Level 1 — Early steps' })) },
  };
  const [out] = await rescoreAgentRuns([run]);
  assert.equal(out.score, 70, 'the refused page (0) no longer pulls the mean down');
  assert.equal(out.band, '4 of 5 pages scored');
  assert.match(out.score_basis, /^Mean of 4 page score\(s\) from the agent readiness audit v5 weights/);
  assert.match(out.score_basis, /1 page not scored/);
  assert.equal(out.payload.pages[4].score, null);
  assert.equal(out.payload.pages[4].band, 'Blocked — not measured');
});

test('AR-3: a stored page report whose robots.txt was refused reads blocked, with no brief or quick wins', () => {
  const payload = {
    native: {
      site: { url: '8x8.com', score: 11, level: 'Level 0 — Not started', quickWinScore: 68 },
      cats: [{ id: 'x', score: 10 }],
      checks: refusedChecks('429'),
      onPageChecks: [{ id: 'js_rendering', status: 'pass', maxScore: 8, score: 8 }],
      cmoBrief: { headline: 'completely locked out of AI-driven discovery' },
    },
    site: { url: '8x8.com', score: 11 },
    cats: [{ id: 'x', score: 10 }],
  };
  const out = rescoreAgentPageRow({ id: 'p1', module_key: 'agent_readiness', score: 11, band: 'Level 0 — Not started', payload });
  assert.equal(out.score, null);
  assert.equal(out.band, 'Blocked — not measured');
  assert.match(out.payload.native.blocked, /robots\.txt \(HTTP 429\)/);
  assert.equal(out.payload.native.site.score, null);
  assert.equal(out.payload.native.site.quickWinScore, null);
  assert.equal(out.payload.native.cmoBrief, null);
  assert.equal(out.payload.blocked, out.payload.native.blocked);
});

test('AR-8: the basis of a re-scored run says the checks were re-weighted, not re-run', () => {
  assert.ok(agentScore.RESCORED_BASIS.includes(agentScore.SCORE_BASIS_MARK), 'never re-scored twice');
  assert.match(agentScore.RESCORED_BASIS, /re-applied to the checks stored with this run/);
  assert.match(agentScore.RESCORED_BASIS, /were not re-run/);
  assert.doesNotMatch(agentScore.RESCORED_BASIS, /allow-all robots counts/);
});
