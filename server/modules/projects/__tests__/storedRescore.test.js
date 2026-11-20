// ── Stored SEO & GEO pages under today's rules, the cards' evidence lines, ──
// ── and the code version a run is written by ────────────────────────────────
//
// SG-1: bot walls stored before the detector were scored as the site — 8x8's
// whole SEO & GEO card was a Vercel checkpoint page (45), and a Cloudflare
// "Just a moment…" page scoring 15 held an Eventgroove site at 72. SG-2: no
// stored page used the v2 scoring. Both are applied on read now
// (moduleEvidence.rescoreSeoGeoRuns), as Agent Readiness is.
//
// Also: the cards say what their figure covers and when (`evidenceLine`), a
// refused audit is `blocked` with no score, AI Visibility shows no percentage
// below 10 answers (AV-6) or "Run failed" for a project with no questions
// (AV-14), and a worker of another build refuses to claim jobs (plan 0.2).
//
// No database: every read is stubbed.
//
// Run: node --test modules/projects/__tests__/storedRescore.test.js

const assert = require('node:assert/strict');
const { test } = require('node:test');

const db = require('../../../services/db');
const moduleEvidence = require('../moduleEvidence');
const overview = require('../overview');
const seoGeo = require('../../../checks/seoGeoChecks');
const codeVersion = require('../../../services/codeVersion');

const { rescoreSeoGeoRuns, rescoreSeoGeoPageRow, seoGeoPageRescore } = moduleEvidence;

// A real page's stored checks, as the facts projection carries them.
function pageChecks({ title = 'Acme — Event ticketing', words = 900, extra = [] } = {}) {
  return [
    { id: 'A1', status: 'pass', severity: 'info', category: 'Title Tag', value: title },
    { id: 'A2', status: 'pass', severity: 'info', category: 'Title Tag' },
    { id: 'B1', status: 'fail', severity: 'warning', category: 'Meta Description' },
    { id: 'E1', status: 'pass', severity: 'info', category: 'Headings' },
    { id: 'F1', status: 'pass', severity: 'info', category: 'Content Quality', value: String(words) },
    { id: 'J1', status: 'notice', severity: 'notice', category: 'Schema' },
    { id: 'T3', status: 'pass', severity: 'info', category: 'GEO Signals', value: '8/10' },
    { id: 'M5', status: 'pass', severity: 'info', category: 'Technical' },
    ...extra,
  ];
}
const facts = (checks, status = 200) => ({ status, intent: 'informational', blocked: null, checks });

// 8x8: a Vercel Security Checkpoint, HTTP 429, 11 words, stored at 45.
const VERCEL_WALL = facts(pageChecks({ title: 'Vercel Security Checkpoint', words: 11 }), 429);
// Eventgroove: a Cloudflare "Just a moment..." page, HTTP 429, 0 words, stored at 15.
const CLOUDFLARE_WALL = facts(pageChecks({ title: 'Just a moment...', words: 0 }), 429);

const OLD_BASIS = 'the SEO & GEO audit (rule-based bucket scores, weighted composite, capped by blocking issues)';

function withDb(t, handler) {
  t.mock.method(db, 'isDatabaseConfigured', () => true);
  const calls = [];
  t.mock.method(db, 'rows', async (sql, params) => { calls.push({ sql, params }); return handler(sql, params); });
  return calls;
}

test('a bot-wall page is not scored, whatever its stored score', () => {
  const r = seoGeoPageRescore(45, { checks: VERCEL_WALL.checks, meta: { http_status: 429 } });
  assert.equal(r.score, null);
  assert.equal(r.unscored, true);
  assert.equal(r.blocked, true);
  assert.equal(r.band, 'HTTP 429 — not scored');
  const cf = seoGeoPageRescore(15, { checks: CLOUDFLARE_WALL.checks, meta: { http_status: 429 } });
  assert.equal(cf.score, null);
  // A wall served with 200 is still a wall.
  const ok200 = seoGeoPageRescore(15, { checks: pageChecks({ title: 'Just a moment...', words: 0 }), meta: { http_status: 200 } });
  assert.equal(ok200.band, 'Blocked — not measured');
});

test('a real page is re-scored with today\'s scoring from its stored checks', () => {
  const checks = pageChecks();
  const r = seoGeoPageRescore(80, { checks, meta: { http_status: 200, page_intent: 'informational' } });
  assert.equal(r.rescored, true);
  assert.equal(r.score, seoGeo.calculateScores(checks, 'informational').overall);
  assert.equal(r.v1Checks, false);
  // An unscored page stays unscored; a page without checks keeps its score.
  assert.deepEqual(seoGeoPageRescore(null, { checks }), { score: null, rescored: false });
  assert.deepEqual(seoGeoPageRescore(70, null), { score: 70, rescored: false });
});

test('SG-2: v2 counts a duplicate check once, and a v1 page says it keeps v1 checks', () => {
  // H5 and Q4 are the same test (empty anchors); v1 charged both.
  const checks = pageChecks({ extra: [
    { id: 'H5', status: 'fail', severity: 'error', category: 'Internal Links' },
    { id: 'Q4', status: 'fail', severity: 'error', category: 'Accessibility' },
    { id: 'D8', status: 'skipped', severity: 'info', category: 'Canonical', detail: 'Skipped — Run HTTP checks separately' },
  ] });
  const out = seoGeo.rescoreStoredReport({ checks, scores: { overall: 70 }, meta: { page_intent: 'informational' } });
  assert.equal(out.v1Checks, true);
  assert.equal(out.scores.counts.na >= 1, true, 'Q4 is not applicable beside H5');
  assert.equal(seoGeo.rescoreStoredReport({ checks, scores: { overall: null } }), null, 'no score to replace');
  assert.equal(seoGeo.rescoreStoredReport({ checks: [], scores: { overall: 70 } }), null);
});

test('SG-1: 8x8 — a homepage run that was a Vercel checkpoint is blocked, with no score', async (t) => {
  withDb(t, (sql) => (/from project_module_page_runs/.test(sql)
    ? [{ run_id: 'r1', id: 'p1', url: 'https://www.8x8.com/', status: 'completed', score: 45, band: 'Poor',
      counts: { error: 4, warning: 3, notice: 1, info: 0 }, findings: [{ ruleId: 'seogeo-E1', severity: 'error' }],
      storedFacts: VERCEL_WALL }]
    : []));
  const run = {
    id: 'r1', module_key: 'seo_geo', status: 'completed', score: 45, score_basis: OLD_BASIS, band: 'Homepage audited',
    counts: { error: 4, warning: 3, notice: 1, info: 0 }, findings: [{ ruleId: 'seogeo-E1' }],
    finished_at: '2026-10-19T09:00:00Z',
  };
  const [out] = await rescoreSeoGeoRuns([run]);
  assert.equal(out.score, null);
  assert.equal(out.blocked, true);
  assert.equal(out.band, 'Blocked — not measured');
  assert.deepEqual(out.findings, []);
  assert.equal(run.score, 45, 'the stored row is not changed');

  // The card: blocked, no score, "Blocked — not measured".
  const card = overview.withPerPageEvidence({ key: 'seo_geo', scored: true, score: 45, headline: '45/100' }, out);
  assert.equal(card.blocked, true);
  assert.equal(card.score, null);
  assert.equal(card.scored, false);
  assert.equal(card.statusText, 'Blocked — not measured');
  assert.equal(card.evidenceLine, '19 Oct');
});

test('SG-1: Eventgroove — a Cloudflare page leaves the mean: "4 of 5 pages scored"', async (t) => {
  const good = facts(pageChecks());
  const expected = seoGeo.calculateScores(good.checks, 'informational').overall;
  const page = (id, score, storedFacts) => ({
    run_id: 'r2', id, url: `https://www.eventgroove.com/${id}`, status: 'completed', score, band: 'Good',
    counts: { error: 1, warning: 1, notice: 0, info: 0 }, findings: [{ ruleId: `seogeo-${id}`, severity: 'warning', title: id }],
    storedFacts,
  });
  withDb(t, () => [page('a', 87, good), page('b', 85, good), page('c', 87, good), page('d', 84, good), page('e', 15, CLOUDFLARE_WALL)]);
  const run = {
    id: 'r2', module_key: 'seo_geo', status: 'completed', score: 72, band: '5 pages audited',
    score_basis: `Mean of 5 page score(s) from ${OLD_BASIS}`,
    counts: { error: 5, warning: 5, notice: 0, info: 0 },
    payload: { pages: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ pageRunId: id, score: 80, band: 'Good' })) },
    finished_at: '2026-10-12T09:00:00Z',
  };
  const [out] = await rescoreSeoGeoRuns([run]);
  assert.equal(out.score, expected, 'the mean of the four real pages, re-scored');
  assert.equal(out.band, '4 of 5 pages scored');
  assert.match(out.score_basis, /^Mean of 4 page score\(s\) from the SEO & GEO audit v2 scoring/);
  assert.match(out.score_basis, /1 page not scored/);
  assert.match(out.score_basis, /were not re-run/);
  assert.equal(out.blocked, undefined);
  assert.deepEqual(out.counts, { error: 4, warning: 4, notice: 0, info: 0 }, 'the wall\'s findings are left out');
  assert.equal(out.payload.pages[4].score, null);

  const card = overview.withPerPageEvidence({ key: 'seo_geo', scored: true, score: out.score }, out);
  assert.equal(card.evidenceLine, '4 of 5 pages scored · 12 Oct');
  assert.equal(card.blocked, undefined);
});

test('a run already on v2 is not read again; a failed read shows rows as stored', async (t) => {
  const calls = withDb(t, () => []);
  const current = { id: 'r3', module_key: 'seo_geo', score: 80, score_basis: 'the SEO & GEO audit v2 (rule-based …)' };
  const [out] = await rescoreSeoGeoRuns([current]);
  assert.equal(out, current);
  assert.equal(calls.length, 0);

  t.mock.method(db, 'rows', async () => { throw new Error('boom'); });
  t.mock.method(console, 'error', () => {});
  const old = { id: 'r4', module_key: 'seo_geo', score: 45, score_basis: OLD_BASIS };
  assert.equal((await rescoreSeoGeoRuns([old]))[0], old);
});

test('a stored page report that was a wall opens as blocked, a real one with today\'s scores', () => {
  const wall = {
    id: 'p1', module_key: 'seo_geo', score: 45, band: 'Poor', error: null,
    payload: { native: { findings: { checks: VERCEL_WALL.checks, meta: { http_status: 429 }, scores: { overall: 45 } }, ai: { summary: 'x' } } },
  };
  const out = rescoreSeoGeoPageRow(wall);
  assert.equal(out.score, null);
  assert.deepEqual(out.payload.native.findings.checks, []);
  assert.equal(out.payload.native.ai, null);
  assert.match(out.error, /refused our requests \(HTTP 429\)/);

  const checks = pageChecks();
  const real = { id: 'p2', module_key: 'seo_geo', score: 79, band: 'Good',
    payload: { native: { findings: { checks, meta: { http_status: 200 }, scores: { overall: 79 } } } } };
  const re = rescoreSeoGeoPageRow(real);
  const today = seoGeo.calculateScores(checks, 'informational');
  assert.equal(re.score, today.overall);
  assert.equal(re.payload.native.findings.scores.overall, today.overall);
  assert.equal(re.band, today.band.label);
});

test('the Agent Readiness card says what it covers, and a refused run is blocked', () => {
  const card = overview.withPerPageEvidence(
    { key: 'agent_readiness', scored: true, score: 70 },
    { status: 'completed', band: 'Homepage audited', finished_at: '2026-11-16T10:00:00Z' },
  );
  assert.equal(card.evidenceLine, 'Homepage · 16 Nov');
  const many = overview.withPerPageEvidence(
    { key: 'agent_readiness', scored: true, score: 70 },
    { status: 'completed', band: '5 pages audited', finished_at: '2026-11-16T10:00:00Z' },
  );
  assert.equal(many.evidenceLine, '5 pages · 16 Nov');
  // A run refused by new code: insufficient_data with reason site_blocked.
  const refused = overview.withPerPageEvidence(
    { key: 'agent_readiness', scored: false, score: null },
    { status: 'insufficient_data', reason: 'site_blocked', band: 'Homepage audited', finished_at: '2026-11-11T10:00:00Z' },
  );
  assert.equal(refused.blocked, true);
  assert.equal(refused.headline, 'Blocked — not measured');
});

// ── AI Visibility ───────────────────────────────────────────────────────────

async function aivTerminal(t, meta, named = 0.3) {
  const routesPath = require.resolve('../../aiVisibilityLite/routes');
  const saved = require.cache[routesPath];
  require.cache[routesPath] = {
    id: routesPath, filename: routesPath, loaded: true,
    exports: { buildLiveReport: async () => ({ built: { headline: { score: { value: 40 }, namedRate: { value: named } }, meta } }) },
  };
  t.after(() => { if (saved) require.cache[routesPath] = saved; else delete require.cache[routesPath]; });
  return overview.liveAiVisibilityTerminal(
    { id: `proj-${Math.random()}` },
    { id: 'run1', status: 'completed', finished_at: '2026-09-22T10:00:00Z' },
  );
}

test('AV-6: below 10 answers there is no percentage — "3 answers — too few"', async (t) => {
  const out = await aivTerminal(t, { answersMeasured: 3, enginesMeasured: 1, enginesAsked: 3, period: { to: '2026-09-22' } }, 0);
  assert.equal(out.metric.value, null);
  assert.equal(out.metric.display, '—');
  assert.equal(out.metric.unit, '3 answers — too few');
  assert.equal(out.evidenceLine, 'To 22 Sep · 3 answers · 1 of 3 engines');
});

test('AV-5/AV-11: the card carries the window end, the answers and the engines', async (t) => {
  const out = await aivTerminal(t, { answersMeasured: 60, enginesMeasured: 3, enginesAsked: 3, period: { to: '2026-09-22' } });
  assert.equal(out.metric.display, '30%');
  assert.equal(out.evidenceLine, 'To 22 Sep · 60 answers · 3 engines');
  const card = overview.withAiVisibilityEvidence({ key: 'ai_visibility_lite' }, out);
  assert.equal(card.evidenceLine, 'To 22 Sep · 60 answers · 3 engines');
});

test('AV-14: a failed run over a project with no questions says so', async (t) => {
  t.mock.method(db, 'maybeOne', async (sql) => {
    assert.match(sql, /from aiv_lite_prompts/);
    return { n: 0 };
  });
  const failed = { id: 'r9', status: 'failed', error: 'Worker stopped responding after 3 attempt(s).' };
  const marked = await moduleEvidence.withNoQuestions('proj', failed);
  assert.equal(marked.noQuestions, true);
  const card = overview.withAiVisibilityEvidence({ key: 'ai_visibility_lite', headline: 'Run failed' }, marked);
  assert.equal(card.headline, 'No questions written — redo setup');
  // With questions on file, the run's own error stands.
  t.mock.method(db, 'maybeOne', async () => ({ n: 10 }));
  assert.equal(await moduleEvidence.withNoQuestions('proj', failed), failed);
});

// ── Code version ────────────────────────────────────────────────────────────

test('the code version comes from the host, then git, then "unknown"', () => {
  assert.equal(codeVersion.resolveVersion({ env: { RAILWAY_GIT_COMMIT_SHA: 'abc1234def' }, git: () => 'ffff' }), 'abc1234def');
  assert.equal(codeVersion.resolveVersion({ env: {}, git: () => 'cc686de1234567\n' }), 'cc686de1234567');
  assert.equal(codeVersion.resolveVersion({ env: {}, git: () => { throw new Error('no git'); } }), 'unknown');
  assert.equal(codeVersion.shortVersion('cc686de1234567'), 'cc686de');
});

test('a worker of another build refuses to claim; the expected build claims', async (t) => {
  assert.equal(codeVersion.claimCheck({ expected: '', actual: 'abc1234' }).ok, true, 'no expectation, no guard');
  assert.equal(codeVersion.claimCheck({ expected: 'cc686de', actual: 'cc686de1234567' }).ok, true);
  assert.equal(codeVersion.claimCheck({ expected: '93a0ea8', actual: 'cc686de1234567' }).ok, false);
  assert.equal(codeVersion.claimCheck({ expected: 'cc686de', actual: 'unknown' }).ok, false);

  const queue = require('../../../services/moduleQueue');
  t.mock.method(db, 'isDatabaseConfigured', () => true);
  const claims = [];
  t.mock.method(db, 'maybeOne', async (sql) => { claims.push(sql); return { id: 'run1' }; });
  const warned = [];
  t.mock.method(console, 'warn', (line) => warned.push(line));
  const env = { CODE_VERSION: process.env.CODE_VERSION, EXPECTED_CODE_VERSION: process.env.EXPECTED_CODE_VERSION };
  t.after(() => {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    codeVersion._reset();
  });
  process.env.CODE_VERSION = 'cc686de1234567';
  codeVersion._reset();

  process.env.EXPECTED_CODE_VERSION = '93a0ea8';
  assert.equal(await queue.claimNext({ workerId: 'w1' }), null);
  assert.equal(claims.length, 0, 'no claim was attempted');
  assert.match(warned.join('\n'), /not claiming jobs: this build is cc686de, and EXPECTED_CODE_VERSION is 93a0ea8/);

  process.env.EXPECTED_CODE_VERSION = 'cc686de';
  assert.deepEqual(await queue.claimNext({ workerId: 'w1' }), { id: 'run1' });
  assert.equal(claims.length, 1);

  // The worker id carries the short commit.
  assert.match(require('../../../services/moduleWorker').workerId(), /@cc686de$/);
});

test('a run payload carries the code version that wrote it', async (t) => {
  t.mock.method(db, 'isDatabaseConfigured', () => true);
  let written = null;
  t.mock.method(db, 'updateWhere', async (_table, values) => { written = values; return [{ id: 'r1', ...values }]; });
  t.mock.method(require('../../../services/auditEvents'), 'record', () => {});
  await moduleEvidence.completeRun({ access: { project: { id: 'p' } }, runId: 'r1', payload: { note: 'x' } });
  assert.equal(written.payload.codeVersion, codeVersion.codeVersion());
  assert.ok(written.payload.codeVersion);
  await moduleEvidence.completeRun({ access: { project: { id: 'p' } }, runId: 'r1', payload: null });
  assert.equal(written.payload, null, 'a run with no report stays without one');
});
