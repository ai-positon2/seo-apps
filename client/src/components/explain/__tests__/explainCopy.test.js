// ── The words behind every "i" ──────────────────────────────────────────────
//
// Run: npm test --prefix client
//
// The copy came from a design prototype written against sample data — a clinic
// called Harborview, a rival called Riverbend, "18.4K ÷ 23.9K = 77". Shipped as
// is, a real client would read another company's numbers in their own report.
// These tests hold the copy to three promises: every icon resolves to real
// sentences even when the screen has no data yet, a missing figure says "not
// measured yet" rather than 0 (PRD §16.11), and the figures that do appear are
// the screen's own.

import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  EXPLAINERS, EXPLAINER_KEYS_BY_SCREEN, LEGEND_BY_SCREEN, LEGEND_SHARED,
  resolveExplainer, resolveLegend, competitiveScoreSentence,
} from '../explainCopy.js';
import { SCREENS, screenOf, nextRoute } from '../explainScreens.js';

const FIELDS = ['t', 's', 'why', 'good', 'calc', 'src'];
const BROKEN = /undefined|NaN|null|\[object/;
// A lone 0 — what a missing number coerced to zero looks like in a sentence.
// "0–39" and "0%" are real copy and do not match.
const LONE_ZERO = /(^|[\s(])0([\s.,;)]|$)/;

const allKeys = Object.values(EXPLAINER_KEYS_BY_SCREEN).flat();

test('every icon resolves to real sentences with no data at all', () => {
  for (const key of allKeys) {
    const e = resolveExplainer(key, {});
    for (const f of FIELDS) {
      assert.ok(typeof e[f] === 'string' && e[f].trim(), `${key}.${f} is empty`);
      assert.doesNotMatch(e[f], BROKEN, `${key}.${f} printed "${e[f]}"`);
      assert.doesNotMatch(e[f], LONE_ZERO, `${key}.${f} printed a zero for missing data: "${e[f]}"`);
    }
    assert.ok(e.next && typeof e.next.label === 'string' && e.next.label.trim(), `${key}.next is empty`);
    assert.doesNotMatch(e.next.label, BROKEN, `${key}.next printed "${e.next.label}"`);
  }
});

test('an unknown key resolves to nothing rather than throwing', () => {
  assert.strictEqual(resolveExplainer('nope', {}), null);
});

test('every explainer belongs to exactly one screen, and every screen is known', () => {
  const seen = new Map();
  for (const [screen, keys] of Object.entries(EXPLAINER_KEYS_BY_SCREEN)) {
    assert.ok(SCREENS[screen], `screen ${screen} has no display name`);
    for (const k of keys) {
      assert.ok(!seen.has(k), `${k} is listed on ${seen.get(k)} and ${screen}`);
      seen.set(k, screen);
      assert.ok(EXPLAINERS[k], `${k} is listed on ${screen} but has no copy`);
    }
  }
  for (const k of Object.keys(EXPLAINERS)) {
    assert.ok(seen.has(k), `${k} has copy but sits on no screen`);
    assert.strictEqual(screenOf(k), seen.get(k));
  }
});

test('every "Open …" link points at a screen that exists', () => {
  for (const key of allKeys) {
    const { next } = resolveExplainer(key, {});
    if (next.screen) assert.ok(SCREENS[next.screen], `${key} links to unknown screen ${next.screen}`);
  }
});

test('every screen has a legend, and every legend line is a real sentence', () => {
  for (const screen of Object.keys(SCREENS)) {
    assert.ok(LEGEND_BY_SCREEN[screen]?.length, `no legend for ${screen}`);
    for (const row of resolveLegend(screen, {})) {
      assert.ok(row.term && row.line, `${screen} has an empty legend row`);
      assert.doesNotMatch(`${row.term} ${row.line} ${row.ex ?? ''}`, BROKEN);
      if (row.ex !== null) assert.doesNotMatch(row.ex, LONE_ZERO, `${screen} legend example printed a zero: "${row.ex}"`);
    }
  }
  for (const row of LEGEND_SHARED) assert.ok(row.term && row.line);
});

test('no sample client, rival or date from the prototype survives', () => {
  const src = readFileSync(fileURLToPath(new URL('../explainCopy.js', import.meta.url)), 'utf8');
  for (const sample of ['Harborview', 'Riverbend', 'Healthgrades', 'Yelp', 'Sports injuries', 'Oct 2026', '18.4K', '23.9K']) {
    assert.ok(!src.includes(sample), `sample text "${sample}" is still in the copy`);
  }
});

test('the legend states one set of bands (80 / 60) for every score', () => {
  // Five scales were in use and one number changed colour from screen to
  // screen; every score now switches at 80 and 60 (lib/scoreVerdict.js).
  const bands = LEGEND_SHARED.find((r) => r.key === 'bands');
  assert.match(bands.line, /80\+ Good · 60–79 Needs attention · below 60 At risk/);
  assert.match(bands.line, /same on every score/);
});

// ── Live figures ────────────────────────────────────────────────────────────

const MODULES = [
  { key: 'technical', label: 'Tech Audit', scored: true, score: 82, status: 'completed' },
  { key: 'hub_spoke', label: 'Hub and Spoke', scored: false, score: null, status: 'completed', evidence: { findingCount: 9 } },
  { key: 'competitor', label: 'Competitor Research', scored: true, score: 77, status: 'completed' },
  { key: 'agent_readiness', label: 'Agent Readiness', scored: false, score: null, status: 'not_run' },
];

test('the radar points at the lowest-scoring audit on its own axes', () => {
  // Competitor Research (77) reports a percentage and is not on the radar, so
  // the lowest axis is Tech Audit (82), not it.
  const { next } = resolveExplainer('radar', { modules: MODULES });
  assert.match(next.label, /Tech Audit/);
  assert.doesNotMatch(next.label, /Competitor Research/);
});

test('the tech health breakdown adds up to the published score', () => {
  const { calc } = resolveExplainer('t_lost', {
    health: 82,
    breakdown: [{ label: 'Errors', points: 11 }, { label: 'Warnings', points: 5 }, { label: 'Notices', points: 2 }],
  });
  assert.match(calc, /errors 11 \+ warnings 5 \+ notices 2 = 18 points lost, so 100 − 18 = 82/);
});

test('the tech health score names the pages it averaged over', () => {
  assert.match(resolveExplainer('t_health', { htmlCount: 1284 }).calc, /1,284 audited pages/);
});

test('agent readiness counts the checks that actually ran', () => {
  const http = resolveExplainer('a_score', { checkCount: 13, cats: ['Discoverability', 'Content', 'Bot Access', 'API / Auth / MCP'] });
  assert.match(http.calc, /13 automatic checks across 4 categories/);
  const full = resolveExplainer('a_score', { checkCount: 23, cats: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.match(full.calc, /23 automatic checks across 6 categories/);
});

test('market position shows its division, uncapped (D6: context, not a grade)', () => {
  const ratio = resolveExplainer('c_score', {
    trafficScore: { score: 77, ratio: 0.77, clientTraffic: 18400, strongestTraffic: 23900, strongestDomain: 'rival.com' },
  });
  assert.match(ratio.calc, /18\.4K ÷ 23\.9K = 77%/);
  const capped = resolveExplainer('c_score', {
    trafficScore: { score: 100, ratio: 1.5, clientTraffic: 30000, strongestTraffic: 20000, strongestDomain: 'rival.com', aheadOfAll: true },
  });
  assert.match(capped.calc, /30K ÷ 20K = 150%/);
  assert.doesNotMatch(capped.calc, /capped at 100(?!%)|= 100/);
  assert.strictEqual(resolveExplainer('c_score', {}).t, 'Market position');
  assert.match(resolveExplainer('c_score', { trafficScore: null }).calc, /Not measured yet/);
});

test('the competitive score card says where the client stands in one sentence', () => {
  assert.strictEqual(
    competitiveScoreSentence({ score: 77, ratio: 0.774, strongestDomain: 'rival.com' }),
    'Your search traffic is 77% of rival.com’s, the strongest competitor tracked.',
  );
  assert.strictEqual(
    competitiveScoreSentence({ score: 100, ratio: 1.4, strongestDomain: 'rival.com', aheadOfAll: true }),
    'You’re ahead of rival.com, the strongest competitor tracked.',
  );
  assert.strictEqual(
    competitiveScoreSentence({ score: 100, ratio: null, strongestDomain: 'rival.com', strongestTraffic: 0, aheadOfAll: true }),
    'Every tracked competitor shows no organic traffic, so you lead.',
  );
  assert.match(competitiveScoreSentence(null), /Not measured yet/);
});

test('the "Open …" link goes to the module card’s own report when the overview has it', () => {
  const module = { key: 'technical', runId: 'run-1', toolPath: '/crawl-scope' };
  assert.strictEqual(nextRoute('tech', { modules: [module] }), '/crawl-scope/runs/run-1');
  assert.strictEqual(nextRoute('tech', { module }), '/crawl-scope/runs/run-1');
  assert.strictEqual(nextRoute('tech', {}), '/crawl-scope');
  assert.strictEqual(nextRoute('aivisLite', {}), '/ai-visibility-lite');
});

// ── The explanations say what the code does (score audit plan 3.8) ──────────

test('the overview verdict explains the rules it is settled by (OV-13)', () => {
  const e = resolveExplainer('exec', {});
  assert.match(e.good, /In good shape/);
  assert.doesNotMatch(e.good, /Healthy/);
  assert.match(e.calc, /Not enough evidence: fewer than two of the four quality areas/);
  assert.match(e.calc, /5 points or more/);
  assert.match(e.calc, /30% or more of the audited pages/);
  assert.match(e.calc, /under 40/);
  assert.match(e.calc, /80\+ In good shape, 60–79 Worth attention, below 60 Below where it should be/);
  assert.doesNotMatch(e.calc, /most serious problem found in any audit/);
  assert.doesNotMatch(resolveExplainer('priorities', {}).s, /across every audit/);
  assert.doesNotMatch(resolveExplainer('trend', {}).calc, /Only pages checked in both audits/);
});

test('Tech Audit copy names the scored pages, the site charge and the fix ranking (TA-10/11/12)', () => {
  const health = resolveExplainer('t_health', { htmlCount: 2663 });
  assert.match(health.s, /2xx HTML pages/);
  assert.match(health.calc, /site-level charge/);
  assert.match(health.calc, /5 per kind of error and 2 per kind of warning for site-wide problems and resource files/);
  assert.match(resolveExplainer('m_technical', {}).calc, /site-level charge/);
  assert.match(resolveExplainer('t_first', {}).calc, /points each fix would win back/);
  const legend = resolveLegend('tech', {}).find((r) => r.term === 'Site health');
  assert.doesNotMatch(legend.ex, /per notice/);
});

test('SEO & GEO bands start at 80 and the GEO hold is a rule-based check (SG-10)', () => {
  for (const key of ['m_seogeo', 'g_seo', 'g_geo']) {
    assert.doesNotMatch(resolveExplainer(key, {}).good, /75/, key);
    assert.match(resolveExplainer(key, {}).good, /80 or above/, key);
  }
  assert.match(resolveExplainer('g_geo', {}).calc, /rule-based check/);
  assert.doesNotMatch(resolveExplainer('g_geo', {}).calc, /the engines report/);
});

test('AI Visibility says the figure pools recent runs (AV-10)', () => {
  const e = resolveExplainer('m_aivis', {});
  assert.match(e.calc, /up to 6 recent runs/);
  assert.doesNotMatch(e.src, /Latest AI Visibility run/);
});

test('Agent Readiness: 80+ is not "emerging protocols adopted", and the check count is real (AR-11/12)', () => {
  for (const key of ['m_agent', 'a_score']) {
    const e = resolveExplainer(key, {});
    assert.match(e.good, /worth 10 points, so a site can score 80\+ with none of them/, key);
    assert.doesNotMatch(e.good, /ready for the agent protocols now emerging/, key);
    assert.doesNotMatch(e.src, /Live scan/, key);
  }
  const card = resolveExplainer('m_agent', {});
  assert.doesNotMatch(card.calc, /Up to 23 checks/);
  assert.match(card.calc, /15 or 16 in all/);
  const dated = resolveExplainer('m_agent', { module: { key: 'agent_readiness', updatedAt: '2026-10-09T10:00:00Z', scoreBasis: 'Re-weighted from stored checks' } });
  assert.match(dated.src, /Agent Readiness scan on 9 Oct/);
  assert.match(dated.src, /re-weighted to today’s scoring, not re-checked/);
});

test('Competitor Research is context, not a grade (CR-6), with one rounding (CR-12)', () => {
  const e = resolveExplainer('m_competitor', {});
  assert.match(e.good, /no pass mark/);
  assert.doesNotMatch(`${e.s} ${e.why} ${e.good}`, /market share|100% or more/);
  assert.doesNotMatch(e.next.label, /where the gap is/);
  assert.strictEqual(
    competitiveScoreSentence({ score: 0, ratio: 0.0012, strongestDomain: 'rival.com' }),
    'Your search traffic is 0.1% of rival.com’s, the strongest competitor tracked.',
  );
});

test('Hub and Spoke quotes the current formula only for an analysis scored with it (HS-02)', () => {
  const older = resolveExplainer('m_hub', { module: { key: 'hub_spoke' } });
  assert.match(older.calc, /earlier method; re-run for the current one/);
  assert.doesNotMatch(older.calc, /a hub page 30/);
  const current = resolveExplainer('m_hub', { module: { key: 'hub_spoke', methodVersion: 2 } });
  assert.match(current.calc, /a hub page 30/);
});
