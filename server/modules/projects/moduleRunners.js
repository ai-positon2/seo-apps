// ── Running a module against a project (PRD phase 3) ─────────────────────────
//
// One runner per module. Each does exactly three things:
//
//   1. Works out what to measure from the PROJECT — its primary domain and its
//      country — instead of asking the user to paste a URL. That is the whole
//      point of a project: the target is already known.
//   2. Calls the module's own extracted service. No module logic is
//      reimplemented here; if a score exists, it is the module's score, computed
//      by the module's code (PRD §6.2, §32).
//   3. Normalises the result into findings + an optional score for
//      moduleEvidence, which stores it against the project.
//
// What is deliberately NOT here: any fallback that invents a number when a
// module fails or returns nothing. A failed run is recorded as failed, and a run
// with nothing to measure is recorded as 'insufficient_data'. Both render as an
// honest card; neither renders as a zero (PRD §16.11).

const { challengeReason, pageFacts } = require('../../checks/challengePage');
const moduleEvidence = require('./moduleEvidence');
const adminLimits = require('../../services/adminLimits');
const db = require('../../services/db');

// Modules whose evidence this file can produce. 'technical' is absent because
// CrawlScope owns its own richer tables and writes evidence there.
const RUNNABLE = ['seo_geo', 'agent_readiness', 'competitor', 'hub_spoke', 'ai_visibility', 'ai_visibility_lite'];

// Modules that spend a third-party metered budget, with the cost per unit of
// work. Everything else fetches pages and calls free-tier APIs; these bill.
//
// Declared as data rather than buried in a route so one place answers "what
// does this cost", and so the UI can state the estimate before somebody clicks.
const METERED = {
  competitor: {
    unit: 'SEMrush units',
    // From competitorAnalysis/unitCosts.js: domain_rank (10) +
    // backlinks_overview (45) + keywords (1000) + AIO (500) + branded (400).
    perDomain: 1955,
    // Charged for the client's own domain as well as each competitor.
    countsPrimaryDomain: true,
  },
};

/** What one run of a module would cost, given how many domains it touches. */
function estimateCost(moduleKey, { competitorCount = 0 } = {}) {
  const meter = METERED[moduleKey];
  if (!meter) return null;
  const domains = competitorCount + (meter.countsPrimaryDomain ? 1 : 0);
  return { unit: meter.unit, domains, estimate: domains * meter.perDomain };
}

// The default set for "Run Full Audit": everything that does NOT bill.
//
// Metered modules are excluded on purpose. "Run Full Audit" is a button people
// press repeatedly — after a fix, to check something, to show a client — and
// each press would otherwise spend thousands of SEMrush units. Excluding it
// costs a reader nothing: the card says what it needs and offers its own Run.
const DEFAULT_AUDIT_MODULES = RUNNABLE.filter((key) => !METERED[key]);

function invalid(message, code) {
  return Object.assign(new Error(message), { status: 400, code });
}

/**
 * What a module should point at, derived from the project.
 *
 * The primary domain's origin, or — for a project that predates migration 0011's
 * backfill — the legacy url column. Throws rather than guessing: a module that
 * silently audits the wrong host produces evidence that looks real and is not.
 */
function targetFor(project, domains = []) {
  const primary = domains.find((d) => d.role === 'primary' && d.status === 'active');
  const origin = primary?.normalized_origin || project.url;
  if (!origin) {
    throw invalid(
      'This project has no primary domain, so there is nothing to audit. Set one in project settings.',
      'no_primary_domain',
    );
  }
  return { origin, host: primary?.host || null, fromLegacyColumn: !primary };
}

// ── Per-page audits ─────────────────────────────────────────────────────────
//
// One function per module, each auditing ONE url and returning that page's own
// report. runAcrossCrawledPages drives them over the pages the crawl found and
// rolls the scores up; the module runners below are thin wrappers over it.
//
// Every one of these calls the module's own extracted service and stores that
// module's own report under payload.native, so a page's report is byte-for-byte
// what an individual run of that tool produces (PRD §32: service extraction, not
// a parallel implementation).

/**
 * SEO & GEO: 200+ rule-based checks plus the module's own AI analysis.
 *
 * This module DOES score itself — bucket scores, a weighted composite, capped by
 * blocking issues — and that figure is stored as-is. The AI layer runs because it
 * writes the report's recommendation sections, and a report missing them is
 * visibly not the report an individual run produces.
 */
async function auditPageSeoGeo({ url, keywords }) {
  const { runSeoGeoAudit } = require('../../routes/seoGeoAudit');

  const result = await runSeoGeoAudit({ url, keywords: keywords || [], skipAi: false });
  const scores = result.findings?.scores || {};
  // A URL that answered with an error (404, 500…) was not a page of content when
  // it was audited — its "score" describes the site's error page. Scored, it was
  // averaged in: Cabinet's /features returned a transient 404, scored 45, and
  // pulled the site average from 86 to 70. Kept as a report, left unscored.
  const httpStatus = Number(result.findings?.meta?.http_status);
  const errorPage = Number.isFinite(httpStatus) && httpStatus >= 400;
  // A bot wall ("Just a moment…", "Security Checkpoint") is not the site's page,
  // whatever status it came with — scored, it stood in for 8x8's whole site.
  const challenge = challengeReason(pageFacts(result.findings));
  const overall = Number(scores.overall);
  const hasScore = Number.isFinite(overall) && !errorPage && !challenge;
  const unread = errorPage || Boolean(challenge);

  // Checks and AI text run against an error page or a bot wall describe that
  // page, not the site's: Soteri's 429 page showed 73 findings and an AI verdict,
  // all counted in the totals (UX-036). Nothing from it is kept but its facts.
  if (unread) {
    // A refusal status names the block more exactly than the wall it served.
    const refused = errorPage && [403, 429, 503].includes(httpStatus);
    const reason = refused
      ? `${moduleEvidence.siteRefusedLine(httpStatus)} Not scored.`
      : challenge
        ? `${challenge} Not scored.`
        : `The page answered HTTP ${httpStatus}, so there was no content to audit; not scored.`;
    return {
      score: null,
      scoreMax: 100,
      scoreBasis: null,
      band: challenge && !errorPage ? 'Blocked — not measured' : `HTTP ${httpStatus} — not scored`,
      findings: [],
      error: reason,
      payload: {
        native: { findings: { ...(result.findings || {}), checks: [] }, ai: null },
        blocked: challenge || null,
        unreadable: { httpStatus: Number.isFinite(httpStatus) ? httpStatus : null, reason },
        aiAnalysisPresent: false,
        scores: {},
        bandBlurb: null,
      },
    };
  }

  const findings = (result.findings?.checks || [])
    .filter((c) => ['error', 'warning', 'notice'].includes(String(c.severity || '').toLowerCase()))
    .map((c) => ({
      ruleId: `seogeo-${c.id}`,
      title: c.title || c.name || c.id,
      severity: c.severity,
      category: c.category || null,
      count: 1,
      detail: c.detail || null,
      recommendation: c.recommendation || null,
    }));

  return {
    score: hasScore ? overall : null,
    scoreMax: 100,
    scoreBasis: hasScore ? SCORE_BASIS.seo_geo : null,
    // scores.band is an object here ({ label, blurb }); the column is text, so
    // storing it whole once put raw JSON on a card.
    band: typeof scores.band === 'string' ? scores.band : (scores.band?.label || null),
    findings,
    payload: {
      native: { findings: result.findings, ai: result.ai || null },
      blocked: challenge || null,
      aiAnalysisPresent: Boolean(result.ai && Object.keys(result.ai).length),
      scores,
      bandBlurb: typeof scores.band === 'object' ? scores.band?.blurb || null : null,
    },
  };
}

/**
 * Agent readiness: weighted HTTP checks plus on-page checks, 0-100 with a level.
 *
 * The CMO brief runs: it is a section of this module's report, and skipping it
 * would leave that section empty when the report is opened from a project.
 */
async function auditPageAgentReadiness({ url }) {
  const { runAgentReadiness: run } = require('../../routes/agentReadinessAudit');

  const result = await run({ url_homepage: url, skipBrief: false });

  // The site refused or rate-limited the audit: nothing was measured, so the
  // page is kept as a report but has no score — never a 0 labelled "Not Indexed".
  if (result.blocked) {
    return {
      score: null,
      scoreMax: 100,
      scoreBasis: null,
      band: 'Blocked — not measured',
      findings: [],
      // Why this page has no score, in the shared refusal wording (UX-036/205).
      error: `${moduleEvidence.siteRefusedLine(result.blocked?.status ?? moduleEvidence.refusedStatusIn(JSON.stringify(result.blocked)))} Not scored.`,
      payload: { native: result, site: result.site || null, cats: [], blocked: result.blocked },
    };
  }

  const findings = [...(result.checks || []), ...(result.onPageChecks || [])]
    .filter((c) => c.status && c.status !== 'pass')
    .map((c) => ({
      ruleId: `agent-${c.id}`,
      title: c.label || c.title || c.name || c.id,
      severity: c.status === 'fail' ? 'error' : 'notice',
      category: c.category || null,
      count: 1,
      detail: c.tech || c.detail || null,
      recommendation: c.recommendation || c.fix || null,
    }));

  const score = Number(result.site?.score);
  const hasScore = Number.isFinite(score);

  return {
    score: hasScore ? score : null,
    scoreMax: 100,
    scoreBasis: hasScore ? SCORE_BASIS.agent_readiness : null,
    band: result.site?.level || null,
    findings,
    payload: {
      native: result,
      site: result.site || null,
      cats: result.cats || [],
    },
  };
}

// ── The module runners ──────────────────────────────────────────────────────
// Thin: the work is per-page, and the driver owns iterating and rolling up.

async function runSeoGeo({ access, run, project, keywords, isStillOurs }) {
  if (run.trigger === 'project_setup') {
    return runHomepageAudit({ access, moduleKey: 'seo_geo', run, project, keywords, isStillOurs });
  }
  return runAcrossCrawledPages({ access, moduleKey: 'seo_geo', run, project, keywords });
}

async function runAgentReadiness({ access, run, project, keywords, isStillOurs }) {
  if (run.trigger === 'project_setup') {
    return runHomepageAudit({ access, moduleKey: 'agent_readiness', run, project, keywords, isStillOurs });
  }
  return runAcrossCrawledPages({ access, moduleKey: 'agent_readiness', run, project, keywords });
}

// ── competitor ──────────────────────────────────────────────────────────────
// A real comparison against the project's tracked competitors, using the
// competitor module's own SEMrush-backed fetcher and gap analysis. Nothing is
// reimplemented here: the keyword gap is computed by competitorAnalysis/
// gapAnalysis.js, the same code the standalone screen uses.
//
// The client shape is built from the PROJECT — its primary domain, its country,
// its competitor domains from project_domains. The competitor module also keeps
// its own client records on local disk (data/clients.json); those are left alone.
// This reads nothing from them and writes nothing to them, so the two models do
// not have to be reconciled for a project to get a comparison.
//
// THIS ONE COSTS MONEY. Every domain is roughly 1,955 SEMrush units
// (unitCosts.js: domain_rank + backlinks_overview + three keyword reports), so a
// client with four competitors is close to 10,000 units per run. That is why it
// is excluded from the default "Run Full Audit" set — see routes.js — and run
// deliberately instead. A button people click repeatedly must not quietly spend
// a metered budget.
/**
 * Runs the same SEMrush + AI discovery "Find Competitors For Me" offers on the
 * standalone Competitor Research screen (competitorAnalysis/discovery.js). The
 * top candidates are persisted as PROPOSED competitors (UX-112) for a person
 * to accept or reject; only accepted ones are ever compared (and billed).
 * Called two ways: automatically inside runCompetitor (only when a project
 * has zero tracked competitors and none awaiting approval), and on demand
 * from the Domains panel's "Find competitors with AI" button regardless of
 * how many competitors already exist — see
 * routes.js POST /:projectId/domains/competitors/discover.
 *
 * `existingCompetitors` (hosts already tracked or proposed) is passed through
 * to discovery so it never re-suggests one already on the project — without
 * it, a re-suggested duplicate silently fails to add and the caller sees
 * nothing happen.
 *
 * Still routed through the same manageCompetitors capability the manual
 * add-competitor route enforces (§7.2) — a contributor's auto-discovered picks
 * land as 'proposed', same as if they had typed the domains in by hand, rather
 * than auto-discovery quietly granting rights a manual entry would not have had.
 */
async function autoDiscoverCompetitors({ access, project, primary, existingCompetitors = [] }) {
  const verdict = access.can('manageCompetitors');
  if (!verdict) {
    return {
      competitors: [],
      reason: 'not_authorized',
      note: 'Your role cannot add competitors, so none were found automatically. ',
    };
  }

  const { hasSemrushKey } = require('../competitorAnalysis/provider');
  if (!hasSemrushKey()) {
    return {
      competitors: [],
      reason: 'no_semrush_key',
      note: 'SEMRUSH_API_KEY is not configured, so no competitors could be found automatically. Add them manually instead. ',
    };
  }

  const { discoverCompetitorsForClient, DEFAULT_DISCOVERY_LIMIT } = require('../competitorAnalysis/discovery');
  const store = require('./store');
  const hostOf = (d) => d?.host || d?.normalized_origin;

  const pseudoClient = {
    name: project.name || hostOf(primary) || project.url,
    domain: hostOf(primary) || project.url,
    country: project.country_code,
    // Told about every domain already tracked or proposed on this project —
    // not just active ones — so discovery excludes them from its suggestions
    // (discovery.js) instead of re-suggesting one that then fails to add as a
    // duplicate. Harmless to pass [] when called with zero tracked
    // competitors (runCompetitor's case), but wrong once this also runs
    // on-demand from the Domains panel against a project that already has some.
    competitors: existingCompetitors.map((host) => ({ domain: host })),
  };

  let discovery;
  try {
    discovery = await discoverCompetitorsForClient(pseudoClient, { limit: DEFAULT_DISCOVERY_LIMIT });
  } catch (e) {
    return {
      competitors: [],
      reason: 'discovery_failed',
      note: `Auto-discovery found no competitors: ${e.message} `,
    };
  }

  // UX-112: AI picks are ALWAYS stored as proposals, whoever asked — never as
  // tracked competitors. They used to go straight to 'active' for anyone who
  // could manage competitors, and the paid comparison (≈1,955 SEMrush units a
  // domain) ran against them with nobody confirming they were real rivals
  // (Nike got Foot Locker). A person accepts them with the existing
  // approve/reject flow (routes.js POST /domains/:id/approve), and approving
  // is what starts the comparison. source stays 'accepted' (= came from AI
  // discovery) so the chips keep their "AI pick" marker after acceptance.
  const status = 'proposed';
  const added = [];
  const failures = [];
  for (const candidate of discovery.candidates) {
    try {
      added.push(await store.addCompetitor({
        access, domain: candidate.domain, status, source: 'accepted',
        // Shown as the "AI pick" reason on the project's competitor chips.
        discovery: {
          reason: candidate.reason || null,
          competitorType: candidate.competitorType || null,
          // false when the AI validation was unavailable: a Semrush keyword
          // overlap only, shown as "not verified".
          verified: candidate.verified !== false,
          at: new Date().toISOString(),
        },
      }));
    } catch (e) {
      // One candidate failing to save (a duplicate, a transient DB error) is
      // not a reason to discard the others.
      console.warn(`[competitor] auto-discovery could not add ${candidate.domain}: ${e.message}`);
      failures.push(`${candidate.domain}: ${e.message}`);
    }
  }

  if (!added.length) {
    // The actual reasons, not a guess at one: "likely already tracked" was
    // printed even for a project with no competitors at all.
    return {
      competitors: [],
      reason: discovery.candidates.length ? 'discovery_add_failed' : 'discovery_found_none',
      note: discovery.candidates.length
        ? `Auto-discovery found ${discovery.candidates.length} candidate(s), but none could be saved — ${failures.slice(0, 3).join('; ')}. `
        : 'Auto-discovery found no competitor candidates for this site. Add them manually instead. ',
    };
  }

  // Proposed, not active: nothing for THIS run to compare against yet. Whoever
  // can manage competitors reviews them on the Projects page; a contributor's
  // view says an approver has to.
  const unverified = Math.min(added.length, discovery.candidates.filter((c) => c.verified === false).length);
  const n = added.length;
  return {
    competitors: [],
    proposed: added,
    reason: 'competitors_pending_approval',
    note: `AI found ${n} suggested competitor${n === 1 ? '' : 's'} — ${added.map((d) => d.host).join(', ')}`
      + `${unverified ? ` (${unverified} not verified: AI validation was unavailable)` : ''}. `
      + (verdict === 'propose'
        ? 'An approver or administrator has to accept them before a comparison can run. '
        : 'Review them in project settings: the comparison (SEMrush units) starts only once you accept them. '),
  };
}

/**
 * The project's competitor rows including proposals and rejected suggestions.
 *
 * Every caller of runModule passes store.listDomains()'s default — ACTIVE rows
 * only — so a proposal waiting for review was invisible here: each later run
 * (Overview Run, primary-domain autostart, the schedule) paid for discovery
 * again, re-proposed the same domains, and failed every save as a duplicate.
 * Read here rather than at each caller so no caller can forget it. Falls back to
 * what was passed in when the read fails.
 */
async function competitorRows(project, domains) {
  const passed = Array.isArray(domains) ? domains : [];
  let fetched = [];
  try {
    const store = require('./store');
    fetched = project?.id ? await store.listDomains(project.id, { statuses: store.WITH_REMOVED }) : [];
  } catch (e) {
    console.warn(`[competitor] could not read proposed/rejected competitors: ${e.message}`);
  }
  const seen = new Set(passed.map((d) => d.id).filter(Boolean));
  return [...passed, ...fetched.filter((d) => !d.id || !seen.has(d.id))];
}

async function runCompetitor({ access, run, project, domains }) {
  let competitors = (domains || []).filter((d) => d.role === 'competitor' && d.status === 'active');
  const primary = (domains || []).find((d) => d.role === 'primary' && d.status === 'active');
  const { isRejectedSuggestion } = require('./store');
  const history = competitors.length ? [] : await competitorRows(project, domains);
  const proposedCount = history.filter((d) => d.role === 'competitor' && d.status === 'proposed').length;

  // A project with no competitors finds its own, HERE, inside the metered run
  // rather than at setup — discovery spends SEMrush units too, so it happens
  // only when a comparison is actually started. Gated on the project having
  // zero active competitors: once any exist — auto-discovered or typed in —
  // this never overrides what the analyst has since curated. Also held back
  // while a contributor's proposals await approval, so it cannot pre-empt the
  // approver's decision about them.
  const hasProposed = proposedCount > 0;
  let autoDiscoveryNote = '';

  // Competitors the analyst already picked on the standalone Competitor
  // Analysis screen for this same site. That screen keeps its own client
  // records, and only the project → screen direction was ever mirrored (see
  // below), so a competitor added there left this project at zero — the card
  // read "no data yet" while the screen beside it showed a finished run.
  // Checked before auto-discovery, which would otherwise spend units guessing
  // at competitors someone has already chosen.
  let adoptedFrom = null;
  if (!competitors.length && !hasProposed) {
    const adopted = await adoptStandaloneCompetitors({ access, primary, project });
    if (adopted) {
      competitors = adopted.competitors;
      adoptedFrom = adopted.clientRecord;
      autoDiscoveryNote = adopted.note;
    }
  }

  if (!competitors.length && !hasProposed) {
    // Tracked, proposed AND previously rejected: discovery must not offer a
    // suggestion somebody already turned down.
    const knownCompetitors = history
      .filter((d) => d.role === 'competitor' && (d.status === 'active' || d.status === 'proposed' || isRejectedSuggestion(d)))
      .map((d) => d.host || d.normalized_origin)
      .filter(Boolean);
    // Discovery only PROPOSES (UX-112): this run spends the discovery units and
    // stops; the comparison runs once somebody accepts the suggestions.
    const discovered = await autoDiscoverCompetitors({ access, project, primary, existingCompetitors: knownCompetitors });
    if (!discovered.competitors.length) {
      return {
        status: 'insufficient_data',
        score: null,
        findings: [],
        payload: {
          competitorCount: 0,
          reason: discovered.reason,
          ...(discovered.proposed?.length ? { proposedCount: discovered.proposed.length } : {}),
        },
        note: discovered.note,
      };
    }
    competitors = discovered.competitors;
    autoDiscoveryNote = discovered.note;
  }

  // Only reachable with proposals pending — every other empty list discovered
  // its own above. Nothing was searched or compared, so nothing is billed.
  if (!competitors.length) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { competitorCount: 0, reason: 'competitors_pending_approval', proposedCount },
      note: `Waiting for you to review ${proposedCount} suggested competitor${proposedCount === 1 ? '' : 's'}. `
        + 'Accept them in project settings (someone who can manage competitors) before a comparison can run; '
        + 'no new search was run and no SEMrush units were spent.',
    };
  }

  const { hasSemrushKey } = require('../competitorAnalysis/provider');
  if (!hasSemrushKey()) {
    // The module falls back to a mock provider so its own screen still works,
    // clearly labelled "simulated". Storing simulated numbers as project
    // evidence is a different matter: they would sit on a client dashboard and
    // in an exported report as if measured. So this refuses rather than storing.
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { competitorCount: competitors.length, reason: 'no_semrush_key' },
      note:
        'SEMRUSH_API_KEY is not configured. The competitor module can run on simulated data for '
        + 'its own screen, but simulated numbers are not stored as project evidence — they would '
        + 'appear in the dashboard and the exported report as if they had been measured.',
    };
  }

  const { fetchClientDashboardData } = require('../competitorAnalysis/dataFetcher');
  const caStore = require('../competitorAnalysis/store');
  const { estimateDomainCost, MAX_UNITS_PER_RUN } = require('../competitorAnalysis/unitCosts');
  const { resolveDatabase } = require('../../utils/countryToDatabase');

  // Which SEMrush database the comparison runs against — i.e. which country's
  // search results. Resolved strictly and up front, because the lenient helper
  // defaults to 'us': a project in a market SEMrush has no database for would
  // otherwise spend its whole unit budget and come back with US rankings, with
  // nothing in the result saying so.
  const database = resolveDatabase(project.country_code);
  if (!database) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: {
        reason: 'unsupported_country',
        country: project.country_code || null,
        competitorCount: competitors.length,
      },
      note:
        `SEMrush has no search database for ${project.country_code || 'the country on this project'}, `
        + 'so a comparison would have to be measured in a different market than the project is set '
        + 'to. Nothing was spent. Set the project country to a market SEMrush covers.',
    };
  }

  const hostOf = (d) => d.host || d.normalized_origin;

  // The shape fetchClientDashboardData expects, assembled from the project.
  const client = {
    name: project.name || hostOf(primary) || project.url,
    domain: hostOf(primary) || project.url,
    // The market every comparison is measured in. A project cannot exist without
    // a country (§AC-004), so this is never a silent default.
    country: project.country_code,
    competitors: competitors.map((d) => ({ domain: hostOf(d), label: hostOf(d) })),
  };

  // The competitor module keeps its own client records, and its dashboard reads
  // them. Mirroring this project into that store is what lets "open the full
  // report" land on this project's comparison rather than an empty client picker.
  //
  // Reused when it already exists, matched on domain: creating a second record
  // for the same site every run would fill that store with duplicates and leave
  // the dashboard ambiguous about which one is current.
  let clientRecord = null;
  try {
    const existing = (await caStore.getClients().catch(() => []))
      .find((c) => sameSite(c.domain, client.domain));

    clientRecord = existing || await caStore.createClient({
      name: client.name,
      domain: client.domain,
      country: project.country_code,
      brandName: client.name,
    });

    // Keep its competitor list in step with project_domains, which is the source
    // of truth for who this project is compared against.
    const known = new Set((clientRecord.competitors || []).map((c) => c.domain.toLowerCase()));
    for (const competitor of client.competitors) {
      if (known.has(competitor.domain.toLowerCase())) continue;
      try {
        await caStore.addCompetitor(clientRecord.id, competitor);
      } catch (e) {
        // MAX_COMPETITORS in that module is 4 and a project can track more.
        // Hitting it is a real limit, not a failure of this run.
        console.warn(`[competitor] could not mirror ${competitor.domain}: ${e.message}`);
      }
    }
    clientRecord = (await caStore.getClient(clientRecord.id)) || clientRecord;
  } catch (e) {
    // A disk-store failure must not cost the comparison the units already paid
    // for. The card still works; only the deep link into that module is lost.
    console.error('[competitor] client record not mirrored:', e.message);
  }

  // When the competitors came from the standalone screen, that screen has very
  // likely just run this exact comparison. Reusing its snapshot is what makes the
  // card show the analysis that already exists, rather than paying SEMrush a
  // second time for the same numbers.
  //
  // An automatic run (a competitor was just added, or the screen just ran) may
  // reuse the screen's snapshot too, when it covers exactly this site and these
  // competitors — that is the screen's own run of this same comparison, minutes
  // old, and paying for it twice buys nothing. A manual Re-run always fetches.
  const reuseFrom = adoptedFrom || (run?.trigger === 'auto_setup' ? clientRecord : null);
  const reused = reuseFrom ? await reusableSnapshot(reuseFrom.id, client) : null;
  const snapshot = reused || await fetchClientDashboardData(client, null, MAX_UNITS_PER_RUN);
  if (reused) {
    autoDiscoveryNote += `Reused the Competitor Analysis run from ${reused.capturedAt} — no new SEMrush units spent. `;
  }

  // The snapshot its dashboard reads, saved under that module's own client id.
  if (clientRecord && !reused) {
    try {
      await caStore.saveSnapshot(clientRecord.id, snapshot);
    } catch (e) {
      console.error('[competitor] snapshot not saved to the competitor module:', e.message);
    }
  }

  const gap = snapshot.keywordGap || { strikingDistance: [], untapped: [], missing: [] };
  const findings = [];

  // Each of the three gap classes is a different action, so each is its own
  // finding rather than one merged "keyword gap" number.
  if (gap.missing.length) {
    findings.push({
      ruleId: 'competitor-missing-keywords',
      title: 'Keywords a competitor ranks for and this site does not',
      severity: 'warning',
      category: 'Keyword gap',
      count: gap.missing.length,
      detail: gap.missing.slice(0, 10)
        .map((k) => `${k.keyword} (vol ${k.searchVolume}, ${k.bestCompetitorDomain} at #${k.bestCompetitorPosition})`)
        .join('; '),
      recommendation: 'Highest-volume first: decide which of these deserve a page, and which are not this business.',
    });
  }

  if (gap.strikingDistance.length) {
    findings.push({
      ruleId: 'competitor-striking-distance',
      title: 'Keywords ranking 11–50 where a competitor is ahead',
      severity: 'warning',
      category: 'Keyword gap',
      count: gap.strikingDistance.length,
      detail: gap.strikingDistance.slice(0, 10)
        .map((k) => `${k.keyword} (#${k.clientPosition} vs ${k.bestCompetitorDomain} #${k.bestCompetitorPosition})`)
        .join('; '),
      recommendation:
        'These already rank — improving an existing page is usually cheaper than a new one.',
    });
  }

  if (gap.untapped.length) {
    findings.push({
      ruleId: 'competitor-untapped-keywords',
      title: 'Keywords ranking beyond 50 where a competitor is ahead',
      severity: 'notice',
      category: 'Keyword gap',
      count: gap.untapped.length,
      detail: gap.untapped.slice(0, 10)
        .map((k) => `${k.keyword} (#${k.clientPosition} vs #${k.bestCompetitorPosition})`)
        .join('; '),
      recommendation: null,
    });
  }

  // A domain the run could not afford or could not fetch is reported, not
  // silently dropped — a comparison against three of four competitors is a
  // different claim from a comparison against all of them.
  if ((snapshot.skipped || []).length) {
    findings.push({
      ruleId: 'competitor-domains-skipped',
      title: 'Competitor domains not included in this comparison',
      severity: 'notice',
      category: 'Coverage',
      count: snapshot.skipped.length,
      detail: snapshot.skipped
        .map((sk) => (typeof sk === 'string' ? sk : `${sk.domain || 'unknown'}${sk.reason ? ` — ${sk.reason}` : ''}`))
        .join('; '),
      recommendation: 'The per-run unit budget or a provider error left these out.',
    });
  }

  const clientDomain = (snapshot.domains || []).find((d) => d.isClient);
  const trafficScore = competitorTrafficScore(snapshot.domains);

  return {
    // Scored on organic traffic relative to the strongest tracked competitor.
    //
    // This said "no score: a single number for how you compare would be a scoring
    // methodology invented here". That was true of the shape being considered at
    // the time — some blend of keyword counts and gaps — but it is not true of
    // this one. Traffic share is a ratio of two measured figures SEMrush already
    // returns, with no weights and nothing to tune, and §6.2 forbids inventing a
    // methodology rather than dividing one measurement by another.
    //
    // Null when there is nothing to compare against, never 0: a site with no
    // competitors tracked is not a site with no traffic.
    score: trafficScore ? trafficScore.score : null,
    scoreMax: 100,
    scoreBasis: trafficScore ? SCORE_BASIS.competitor : null,
    band: trafficScore
      ? `${trafficScore.clientTraffic.toLocaleString('en-US')} vs `
        + `${trafficScore.strongestTraffic.toLocaleString('en-US')} monthly visits`
      : `${competitors.length} competitor${competitors.length === 1 ? '' : 's'}`,
    findings,
    payload: {
      capturedAt: snapshot.capturedAt,
      country: project.country_code,
      // The market actually queried. Recorded because it is the one thing a
      // reader cannot recover from the numbers afterwards.
      semrushDatabase: database,
      // So the panel can open that module's own dashboard on this data.
      competitorClientId: clientRecord?.id || null,
      reportRef: clientRecord?.id || null,
      usedUnits: snapshot.usedUnits,
      capUnits: snapshot.capUnits,
      perDomainUnitCost: estimateDomainCost(),
      competitorCount: competitors.length,
      skipped: snapshot.skipped || [],
      gapCounts: {
        missing: gap.missing.length,
        strikingDistance: gap.strikingDistance.length,
        untapped: gap.untapped.length,
      },
      // Trimmed to the comparative headline per domain; the full keyword tables
      // stay in the competitor module, which is built to display them.
      domains: (snapshot.domains || []).map((d) => ({
        domain: d.domain,
        isClient: d.isClient,
        keywordBuckets: d.keywordBuckets || null,
        // Already fetched and already paid for — it is part of the 10-unit
        // domainRank call this run makes for every domain. It simply was not
        // carried across, so the one comparative figure a non-specialist
        // understands was sitting in the competitor module's own store.
        organicTraffic: Number.isFinite(Number(d.domainRank?.organicTraffic))
          ? Number(d.domainRank.organicTraffic) : null,
        organicKeywords: Number.isFinite(Number(d.domainRank?.organicKeywords))
          ? Number(d.domainRank.organicKeywords) : null,
      })),
      clientKeywordBuckets: clientDomain?.keywordBuckets || null,
      trafficShare: trafficScore,
    },
    note:
      autoDiscoveryNote
      + (clientRecord ? '' : 'The comparison ran but could not be mirrored into the competitor module, so its own dashboard will not show it. ')
      + `Compared against ${competitors.length} competitor(s) in ${project.country_code} `
      + `(SEMrush "${database}" database) `
      + (reused
        ? `from the stored run, which used ${snapshot.usedUnits} SEMrush units when it was fetched. `
        : `using ${snapshot.usedUnits} SEMrush units. `)
      + 'Keyword gap computed by the competitor module\'s own '
      + 'gap analysis; no score, because comparative standing has no rubric.',
  };
}

/** Same site? Compared on host, so scheme and www differences do not miss. */
function sameSite(a, b) {
  const hostOf = (value) => {
    try {
      return new URL(String(value)).host.replace(/^www\./, '').toLowerCase();
    } catch {
      return String(value || '').replace(/^https?:\/\//, '').replace(/^www\./, '')
        .split('/')[0].toLowerCase();
    }
  };
  const left = hostOf(a);
  return Boolean(left) && left === hostOf(b);
}

// How old a standalone Competitor Analysis snapshot may be and still stand in
// for a fresh fetch when the project adopts that screen's competitors.
const ADOPTED_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The competitors on the standalone Competitor Analysis client for this
 * project's site, written into project_domains so the Domains panel and every
 * later run see them too. Null when that screen has none for this site.
 *
 * Saving is best-effort and goes through the same manageCompetitors check a
 * manual add does. A role that can only propose still gets this run compared
 * against them — they were already chosen on the screen this run mirrors into —
 * but they land as proposals for an approver, exactly as a manual add would.
 */
async function adoptStandaloneCompetitors({ access, primary, project }) {
  const caStore = require('../competitorAnalysis/store');
  const store = require('./store');
  const siteDomain = primary?.host || primary?.normalized_origin || project.url;

  const clientRecord = (await caStore.getClients().catch(() => []))
    .find((c) => sameSite(c.domain, siteDomain));
  const picked = (clientRecord?.competitors || []).filter((c) => c?.domain);
  if (!picked.length) return null;

  const verdict = access.can('manageCompetitors');
  const status = verdict === 'propose' ? 'proposed' : 'active';
  const competitors = [];
  for (const c of picked) {
    let saved = null;
    if (verdict) {
      try {
        saved = await store.addCompetitor({ access, domain: c.domain, status, source: 'user_entered' });
      } catch (e) {
        console.warn(`[competitor] could not save ${c.domain} from Competitor Analysis: ${e.message}`);
      }
    }
    competitors.push(saved && saved.status === 'active' ? saved : { host: c.domain, role: 'competitor', status: 'active' });
  }

  return {
    clientRecord,
    competitors,
    note: `Used the ${competitors.length} competitor${competitors.length === 1 ? '' : 's'} already set on Competitor Analysis — `
      + `${picked.map((c) => c.domain).join(', ')}. `,
  };
}

/**
 * The standalone client's stored snapshot, when it is recent and covers exactly
 * the site and competitors this run would fetch. Anything else is fetched fresh:
 * a snapshot of a different competitor set is a different comparison.
 */
async function reusableSnapshot(clientId, client) {
  const caStore = require('../competitorAnalysis/store');
  const snapshot = await caStore.getSnapshot(clientId).catch(() => null);
  if (!snapshot?.capturedAt || !Array.isArray(snapshot.domains)) return null;
  if (Date.now() - new Date(snapshot.capturedAt).getTime() > ADOPTED_SNAPSHOT_MAX_AGE_MS) return null;

  const norm = (d) => String(d || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase();
  const want = [client.domain, ...client.competitors.map((c) => c.domain)].map(norm).sort();
  const have = [
    ...snapshot.domains.map((d) => d.domain),
    ...(snapshot.skipped || []).map((s) => (typeof s === 'string' ? s : s?.domain)),
  ].map(norm).sort();
  if (want.length !== have.length || want.some((d, i) => d !== have[i])) return null;
  return snapshot;
}

// ── hub_spoke — Content Architect, run on the crawl's stored pages ──────────
//
// CrawlScope has already discovered the site's sitemaps, fetched every internal
// page, and stored the titles, headings, word counts, depths and link graph that
// Content Architect's clustering needs. So this generates the hub-and-spoke
// analysis directly from that crawl:
//
//   stored crawl  ->  crawlToArchitect (reshape, no fetching)
//                 ->  contentArchitect/fullAnalysis.analyzeCrawledPages
//                 ->  clusters, hubs, gaps, diagnostics
//
// It runs the SAME pipeline the standalone tool runs — the analysis half was
// extracted for exactly this, so both paths cluster identically. Nothing is
// re-crawled (§32). Where the standalone tool has a person confirm which URL
// patterns are articles, this run selects the informational pages itself
// (contentArchitect/informationalSelection.js): URL templates first, then a
// model judges each template from its URLs, with URL rules as the fallback.
// Location, service, people and utility pages are left out and listed.
//
// The result is saved back into Content Architect's own store, so /content-
// architect shows the same analysis rather than a parallel one.
//
// Page selection, naming and content-relevance judgements run on Claude Sonnet,
// through the shared provider factory. All three are optional: selection falls
// back to URL rules, every cluster has a mechanical name if the model is
// unavailable, and the pipeline completes regardless.
// Exclusion reasons that say something went wrong reading or marking up the
// page, not that the page is not an article. When one of these is the main
// reason, "this site has too few articles" is the wrong conclusion (UX-227).
const TECHNICAL_EXCLUSIONS = new Set([
  'canonical_to_homepage', 'canonical_elsewhere', 'not_indexable', 'fetch_failed',
  'redirected', 'not_html', 'fetch_cap', 'not_checked', 'unclassified',
]);

// Exclusions a second run can change: our checker or our page limit, not the site.
const RETRYABLE_EXCLUSIONS = new Set(['unclassified', 'not_checked', 'fetch_cap', 'fetch_failed']);

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One exclusion reason in plain words: "71 pages point search engines to the homepage…". */
function plainExclusion({ code, label, count }) {
  const n = Number(count) || 0;
  const pages = plural(n, 'page');
  const verb = n === 1 ? 'points' : 'point';
  switch (code) {
    case 'canonical_to_homepage': return `${pages} ${verb} search engines to the homepage instead of themselves`;
    case 'canonical_elsewhere': return `${pages} ${verb} search engines to a different page instead of themselves`;
    case 'not_indexable': return `${pages} ${n === 1 ? 'is' : 'are'} marked noindex`;
    case 'fetch_failed': return `${pages} could not be read (an error or not found)`;
    case 'redirected': return `${pages} redirect${n === 1 ? 's' : ''} to another address`;
    case 'unclassified': return `our page checker was briefly unavailable for ${pages}`;
    case 'not_checked':
    case 'fetch_cap': return `${pages} ${n === 1 ? 'was' : 'were'} not read this run (our per-run limit)`;
    default: return `${pages} ${n === 1 ? 'is not an article or guide' : 'are not articles or guides'} `
      + `(${String(label || code).toLowerCase()})`;
  }
}

/** What to do about the main exclusion reason, when it is a technical one. */
function exclusionAdvice(code) {
  switch (code) {
    case 'canonical_to_homepage':
    case 'canonical_elsewhere':
      return 'Point each article’s canonical tag at the article itself, then re-crawl.';
    case 'not_indexable': return 'Remove noindex from the articles you want found, then re-crawl.';
    case 'fetch_failed': return 'Check that those pages load, then retry.';
    case 'redirected': return 'List final addresses in the sitemap, then re-crawl.';
    case 'unclassified':
    case 'not_checked':
    case 'fetch_cap': return 'Retrying the analysis may pick those up.';
    default: return '';
  }
}

/**
 * The Hub and Spoke result when too few informational pages survived selection.
 *
 * Three different situations, three answers (UX-227, UX-228):
 *   - the site refused our requests: the shared blocked wording;
 *   - the site served its homepage for nearly every address (a crawler sees a
 *     shell): 'homepage_served', never "too few articles";
 *   - otherwise a plain sentence, the main reason in plain words and one thing
 *     to do. "Too few to group yet" only when the main reason is the content.
 * `retryHelps` says whether pressing Retry could change the answer.
 */
function hubSpokeTooFewResult({ input, summary = {}, crawlRunId = null, aiMissing = false }) {
  const reasons = Array.isArray(summary.excludedByReason) ? summary.excludedByReason : [];
  const found = Number(input.crawledPageCount) || 0;
  const used = Number(input.pageCount) || 0;
  const base = {
    crawlRunId,
    pagesCrawled: input.crawledPageCount,
    informationalPageCount: input.pageCount,
    minimum: input.minimum,
    excludedByReason: reasons,
    selectionMethod: summary.method || null,
    selectionVersion: summary.version ?? null,
    crawlCapped: Boolean(input.meta?.capped),
    urlCap: input.meta?.urlCap ?? null,
    limitations: summary.limitations || [],
  };

  // The site refused the requests. Its sitemap and menus were never seen, so
  // advice about publishing a sitemap would be wrong — seen on two retailers
  // whose bot protection answered every request with 403.
  const blocked = input.meta?.blocked;
  if (blocked) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: {
        ...base,
        reason: 'site_blocked',
        blockedStatus: blocked.status ?? null,
        retryHelps: false,
        cardNote: moduleEvidence.siteRefusedLine(blocked.status),
      },
      note:
        `The site answered our requests with ${blocked.status ? `HTTP ${blocked.status}` : 'a refusal'}, so its `
        + 'sitemaps, menus and articles could not be read. This is usually bot protection (a firewall or CDN rule). '
        + 'Allowing the crawler through — by its user agent or IP address — would let hub and spoke analyse the site.',
    };
  }

  const countOf = (code) => Number(reasons.find((r) => r.code === code)?.count) || 0;
  const toHome = countOf('canonical_to_homepage');
  const nonHome = Math.max(0, found - countOf('homepage'));
  // Joincabinet.com answered our crawler with its homepage on 78 of 78 article
  // addresses (canonical to /), and was told it had too few articles.
  if (toHome >= 5 && nonHome > 0 && toHome / nonHome >= 0.6) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: {
        ...base,
        reason: 'homepage_served',
        retryHelps: false,
        cardNote: `The site showed our crawler its homepage for ${toHome} of ${nonHome} addresses — its articles could not be read.`,
      },
      note:
        `Almost every address on this site (${toHome} of ${nonHome}) returned the homepage to our crawler `
        + 'instead of its own page, so its articles could not be read. This usually means the site treats '
        + 'crawlers differently from browsers. Allowing the crawler’s user agent would let hub and spoke '
        + 'analyse the site.',
    };
  }

  const top = reasons.find((r) => r.code !== 'homepage') || null;
  const technical = Boolean(top && TECHNICAL_EXCLUSIONS.has(top.code));
  const retryHelps = Boolean(aiMissing || (top && RETRYABLE_EXCLUSIONS.has(top.code)));
  const lead = used
    ? `Only ${plural(used, 'article, guide or FAQ page', 'article, guide or FAQ pages')} could be used out of the `
      + `${plural(found, 'page')} found; grouping needs at least ${input.minimum}.`
    : `None of the ${plural(found, 'page')} found could be used as an article, guide or FAQ; `
      + `grouping needs at least ${input.minimum}.`;
  const why = top ? ` The main reason: ${plainExclusion(top)}.` : '';
  const todo = technical
    ? exclusionAdvice(top.code)
    : input.meta?.noSitemap
      ? 'The site has no usable sitemap, and its menus led to too few articles — publishing a sitemap, '
        + 'or linking the blog from the main menu, would let hub and spoke find them.'
      : 'Hub and spoke organises a site’s articles and guides, and this site has too few to group yet.';
  const checker = aiMissing && top?.code !== 'unclassified'
    ? ' Our page checker was briefly unavailable for some pages; retrying may help with those.'
    : '';

  return {
    status: 'insufficient_data',
    score: null,
    findings: [],
    payload: {
      ...base,
      // status() in ./contentArchitect.js counts this crawl as attempted by it.
      reason: 'too_few_informational_pages',
      mainExclusion: top?.code || null,
      retryHelps,
      cardNote: technical
        ? `Only ${used} of ${found} pages could be used — ${plainExclusion(top)}.`
        : `Only ${plural(used, 'informational page')} among ${found} found — too few to cluster.`,
    },
    note: `${lead}${why}${todo ? ` ${todo}` : ''}${checker}`,
  };
}

/**
 * The figures a Hub and Spoke result is made of, read from one analysis.
 * Shared by runHubSpoke and by archivedClusters.js, which recomputes them on
 * read with the topics a client archived left out, so the two cannot disagree.
 */
function hubSpokeFacts(analysis) {
  const clusters = analysis.clusters || [];
  const pages = analysis.pages || [];
  const unassigned = analysis.unassignedPages || [];

  // Page flags are strings in the stored analysis and objects in the diagnostics
  // pass that builds it, so both shapes are read rather than assuming one.
  const hasFlag = (page, type) => (page.flags || [])
    .some((f) => (typeof f === 'string' ? f === type : f?.type === type));

  const gapClusters = clusters.filter((c) => c.isGap);
  const orphans = pages.filter((p) => hasFlag(p, 'orphan'));
  const buried = pages.filter((p) => hasFlag(p, 'buried'));
  const thin = pages.filter((p) => hasFlag(p, 'thin-or-stale'));
  const ambiguous = clusters.filter((c) => c.ambiguous);
  const cannibalPairs = (analysis.cannibalization || [])
    .reduce((sum, entry) => sum + (entry.pairs?.length || 0), 0);

  // The module's own formula, copied from contentArchitect/exporter.js so the
  // card and that tool's export cannot disagree about the same number.
  const meanHealth = clusters.length
    ? Math.round(clusters.reduce((sum, c) => sum + (c.health || 0), 0) / clusters.length)
    : null;

  return {
    clusters, pages, unassigned, hasFlag, gapClusters, orphans, buried, thin, ambiguous,
    cannibalPairs, cannibalClusters: (analysis.cannibalization || []).length, meanHealth,
  };
}

/** The Hub and Spoke findings for one analysis's figures (hubSpokeFacts). */
function hubSpokeFindings(facts, { capped = false } = {}) {
  const {
    gapClusters, orphans, unassigned, buried, thin, ambiguous, cannibalPairs, cannibalClusters,
  } = facts;
  const findings = [];

  if (gapClusters.length) {
    findings.push({
      ruleId: 'architect-gap-hubs',
      title: 'Topic clusters with no page broad enough to be the hub',
      severity: 'warning',
      category: 'Content architecture',
      count: gapClusters.length,
      detail: gapClusters.slice(0, 10)
        .map((c) => `${c.name}${c.gapSuggestion?.title ? ` → suggested: ${c.gapSuggestion.title}` : ''}`)
        .join('; '),
      recommendation:
        'These are the clearest content gaps: the spokes exist, the page that should tie them '
        + 'together does not. Content Architect suggests a title for each.',
    });
  }

  // Orphan detection needs a complete crawl. On a capped one, a page with no
  // inbound link is almost always linked from a page that was never fetched —
  // calling it an orphan would be a false claim about the site, so the finding is
  // withheld and the reason is carried in `limitations`.
  if (orphans.length && !capped) {
    findings.push({
      ruleId: 'architect-orphan-pages',
      title: 'Pages with no internal links pointing to them',
      severity: 'error',
      category: 'Internal linking',
      count: orphans.length,
      detail: orphans.slice(0, 15).map((p) => p.url).join(', '),
      recommendation: 'Link these from their cluster hub, or retire them.',
    });
  }

  if (unassigned.length) {
    findings.push({
      ruleId: 'architect-unassigned-pages',
      title: 'Pages that joined no topic cluster',
      severity: 'notice',
      category: 'Content architecture',
      count: unassigned.length,
      detail: unassigned.slice(0, 15).map((p) => p.url || p).join(', '),
      recommendation:
        'No cluster met the similarity bar for these. The threshold is deliberately strict — a '
        + 'wrongly merged cluster costs more trust than an honestly unassigned page.',
    });
  }

  if (buried.length) {
    findings.push({
      ruleId: 'architect-buried-pages',
      title: 'Pages buried deep in the click path',
      severity: 'warning',
      category: 'Internal linking',
      count: buried.length,
      detail: buried.slice(0, 15).map((p) => p.url).join(', '),
      recommendation: null,
    });
  }

  if (thin.length) {
    findings.push({
      ruleId: 'architect-thin-pages',
      // "Thin" only: staleness needs published/modified dates, which the crawl
      // does not record. Claiming "thin or stale" would overstate what was checked.
      title: 'Pages with thin content',
      severity: 'notice',
      category: 'Content quality',
      count: thin.length,
      detail: thin.slice(0, 15).map((p) => p.url).join(', '),
      recommendation: null,
    });
  }

  if (cannibalPairs) {
    findings.push({
      ruleId: 'architect-possible-cannibalization',
      // "Possible", not "confirmed" — the module labels it that way deliberately,
      // and hardening the claim here would misrepresent its own diagnostics.
      title: 'Possible keyword cannibalization between pages in a cluster',
      severity: 'notice',
      category: 'Content architecture',
      count: cannibalPairs,
      detail: `${cannibalPairs} page pair(s) across ${cannibalClusters} cluster(s)`,
      recommendation: 'Review each pair — similar pages are not always competing ones.',
    });
  }

  if (ambiguous.length) {
    findings.push({
      ruleId: 'architect-ambiguous-hubs',
      title: 'Clusters where the hub choice was ambiguous',
      severity: 'notice',
      category: 'Content architecture',
      count: ambiguous.length,
      detail: ambiguous.slice(0, 10).map((c) => c.name).join('; '),
      recommendation: 'Two or more pages scored within a hair of each other — worth a human decision.',
    });
  }
  return findings;
}

async function runHubSpoke({ project, domains }) {
  const crawlToArchitect = require('./crawlToArchitect');
  const { analyzeCrawledPages } = require('../contentArchitect/fullAnalysis');
  const caStore = require('../contentArchitect/store');

  const primary = (domains || []).find((d) => d.role === 'primary' && d.status === 'active');
  const origin = primary?.normalized_origin || project.url;
  if (!origin) {
    throw invalid(
      'This project has no primary domain, so there is nothing to analyse.',
      'no_primary_domain',
    );
  }

  const crawl = await crawlToArchitect.latestCompletedCrawl(project.id);
  if (!crawl) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { reason: 'no_completed_crawl' },
      note:
        'No completed crawl for this project yet. Hub and Spoke is generated from the crawl\'s '
        + 'stored pages, so run a site crawl first — then this analyses it without fetching anything again.',
    };
  }

  // Content Architect's project record for this domain, created if this is the
  // first time. Read BEFORE the crawl, because the previous analysis carries the
  // page-selection verdicts this run reuses — so the same site structure picks
  // the same pages and the clusters do not reshuffle run to run. ensureProject
  // is idempotent. Its `vertical` (detected in that tool) is passed through when
  // known, because term profiling strips practice-type words per vertical.
  const caProject = await require('./contentArchitect').ensureProject(project, domains);
  const previous = await caStore.getFullAnalysis(caProject.id).catch(() => null);

  // Candidate pages come from the site's sitemaps and the informational
  // listings its menus link to, not from the crawl's reach; only the
  // informational ones are read and clustered. The crawl supplies the link
  // graph (crawlToArchitect.buildFromDiscovery).
  const input = await crawlToArchitect.buildFromDiscovery(crawl.id, {
    origin,
    maxUrls: crawl.options?.maxUrls || null,
    crawlSummary: crawl.summary || null,
    crawlStatus: crawl.status || null,
    selectionCache: previous?.selection?.verdicts || null,
  });
  if (input.tooSmall) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { reason: 'too_few_pages', pageCount: input.pageCount, minimum: input.minimum, crawlRunId: crawl.id },
      note:
        `That crawl stored ${input.pageCount} usable internal page(s). Clustering needs at least `
        + `${input.minimum} — a cluster is three pages minimum, so below that there is nothing to `
        + 'group. Raise the crawl URL cap and re-crawl.',
    };
  }

  if (input.tooFewInformational) {
    const summary = input.selection?.summary || {};
    // Only when there was something for it to judge: with no candidates at all
    // the method reads 'rules' without the model ever having been needed.
    const aiMissing = (summary.crawledPageCount || 0) > 0
      && (summary.method === 'rules' || summary.aiChecks?.failed > 0 || summary.aiChecks?.outOfTime > 0);

    // An analysis built from EVERY crawled page, from before informational-only
    // selection, would otherwise stay on offer in Content Architect — location
    // clusters next to a verdict that says there is too little informational
    // content to cluster. A previous informational analysis is kept: it is older,
    // not wrong, and this crawl may simply have seen less of the site.
    if (previous && !previous.selection) {
      await caStore.deleteFullAnalysis(caProject.id)
        .catch((e) => console.error('[hub_spoke] could not clear the all-pages analysis:', e.message));
    }

    return hubSpokeTooFewResult({ input, summary, crawlRunId: crawl.id, aiMissing });
  }

  await caStore.updateProject(caProject.id, { workflowState: 'analyzing' });
  let analysis;
  try {
    analysis = await analyzeCrawledPages(
      input.crawlResult,
      { domain: origin, vertical: caProject.vertical || null },
      // On an incomplete crawl no page is flagged an orphan at all, so the
      // Content Architect screen and its export cannot contradict this card.
      { linkGraph: input.linkGraph, orphanDetection: !input.meta.capped },
    );
  } catch (e) {
    await caStore.updateProject(caProject.id, { workflowState: 'failed' }).catch(() => {});
    throw e;
  }

  // Hand it to Content Architect so its own screens show this analysis rather
  // than a stale or absent one. Failing to save is not failing the analysis: the
  // card's evidence is stored separately by the caller.
  try {
    await caStore.saveFullAnalysis(caProject.id, analysis);
    await caStore.updateProject(caProject.id, {
      workflowState: 'analyzed',
      crawlRunId: crawl.id,
      crawlMode: 'crawlscope',
      sitemapSource: 'crawlscope',
      stats: {
        urlsFound: input.meta.crawledPageCount ?? input.meta.pageCount,
        urlsSelected: input.meta.pageCount,
        urlsAnalyzed: (analysis.pages || []).length,
        urlsExcluded: (analysis.excludedUrls || []).length,
        clusterCount: (analysis.clusters || []).length,
        gapHubCount: (analysis.clusters || []).filter((c) => c.isGap).length,
        orphanCount: 0,
        unassignedCount: (analysis.unassignedPages || []).length,
        meanHealth: null,
      },
    });
  } catch (e) {
    console.error('[hub_spoke] analysis computed but not saved to Content Architect:', e.message);
  }

  const facts = hubSpokeFacts(analysis);
  const {
    clusters, pages, unassigned, hasFlag, gapClusters, orphans, meanHealth,
  } = facts;

  // How the clustered pages were chosen from the crawl. Present whenever the
  // informational selection ran; every field below tolerates its absence.
  const selectionSummary = input.selection?.summary || null;
  const crawledCount = input.meta.crawledPageCount ?? null;
  const incompleteSentence = {
    url_cap: input.meta.urlCap
      ? `That crawl stopped at its ${input.meta.urlCap}-URL cap`
      : 'That crawl stopped at its URL budget',
    stopped: 'That crawl was stopped before it finished',
    depth_limit: 'That crawl reached its depth limit',
    links_truncated: 'That crawl stored only part of its link graph',
  }[input.meta.incompleteReason || 'url_cap'];

  const findings = hubSpokeFindings(facts, { capped: input.meta.capped });

  return {
    score: meanHealth,
    scoreMax: 100,
    scoreBasis: meanHealth === null ? null
      : 'Content Architect: mean cluster health (v2) — hub present 30 (15 if only suggested or a glossary '
        + 'index), hub term coverage 20, hub ↔ spoke linking 30, click depth along links 20 (config.js)',
    // Health is the mean over clusters, so pages in no topic never lower it.
    // Said beside it rather than hidden (row 29).
    band: (clusters.length
      ? `${clusters.length} cluster${clusters.length === 1 ? '' : 's'}`
      : 'No clusters') + (unassigned.length
      ? ` · ${unassigned.length} page${unassigned.length === 1 ? '' : 's'} not in any topic`
      : ''),
    findings,
    payload: {
      source: 'crawlscope_run',
      crawlRunId: crawl.id,
      crawledAt: crawl.finished_at || crawl.created_at,
      contentArchitectProjectId: caProject.id,
      // The id this module's own report is keyed by. Projected onto the
      // dashboard card so opening the module goes straight there rather than to
      // a page with a button on it.
      reportRef: caProject.id,
      pagesAnalyzed: pages.length,
      edgeCount: input.meta.edgeCount,
      hasLinkGraph: input.meta.hasLinkGraph,
      clusterCount: clusters.length,
      gapHubCount: gapClusters.length,
      // Reported as null rather than 0 on a capped crawl: 0 would claim there are
      // none, and the truth is that it could not be determined.
      orphanCount: input.meta.capped ? null : orphans.length,
      orphanDetectionWithheld: input.meta.capped,
      // Counted from inbound links rather than the orphan flag, which an
      // incomplete crawl never sets: insights still reports what the crawl saw.
      pagesWithNoInboundLink: pages.filter((p) => hasFlag(p, 'orphan') || p.inboundLinkCount === 0).length,
      unassignedCount: unassigned.length,
      meanHealth,
      // The cluster health formula this run's score was made with (config.js
      // CLUSTER_HEALTH_VERSION, also on the analysis). Two runs made with
      // different formulas are not compared, and one made with an earlier
      // formula is not explained with the current one (HS-02).
      healthVersion: analysis.healthVersion ?? require('../contentArchitect/config').CLUSTER_HEALTH_VERSION,
      crawlCapped: input.meta.capped,
      incompleteReason: input.meta.incompleteReason ?? null,
      urlCap: input.meta.urlCap,
      // What the clusters are drawn from. `scope` is what lets a reader of this
      // payload (insights, the report) say "informational pages" rather than
      // "the site" — and tells two runs apart that were built on different
      // definitions, so a comparison between them is not presented as change.
      ...(selectionSummary ? {
        scope: selectionSummary.scope,
        selectionVersion: selectionSummary.version,
        selectionMethod: selectionSummary.method,
        pagesCrawled: crawledCount,
        pagesExcluded: (analysis.excludedUrls || []).length,
        excludedByReason: selectionSummary.excludedByReason || [],
        cardNote: `${pages.length} informational page(s) of ${crawledCount} found · `
          + `${clusters.length} cluster(s), ${gapClusters.length} without a hub`,
      } : {}),
      // Named so a reader can tell what was not checked from what was checked
      // and found clean.
      limitations: input.limitations,
      clusters: clusters.slice(0, 20).map((c) => ({
        name: c.name,
        isGap: c.isGap,
        ...(c.referenceIndexUrl ? { referenceIndexUrl: c.referenceIndexUrl } : {}),
        spokes: (c.spokeIds || []).length,
        health: c.health ?? null,
        hubConfidence: c.hubConfidence ?? null,
      })),
    },
    note:
      (selectionSummary
        ? `Clustered ${input.meta.pageCount} informational page(s) (articles, guides, FAQs) of the `
          + `${crawledCount} found in the site's sitemaps and informational listings, with link data `
          + 'from the crawl of '
        : `Generated from the crawl of ${input.meta.pageCount} page(s) on `)
      + `${(crawl.finished_at || crawl.created_at || '').slice(0, 10)} — `
      + `${clusters.length} cluster(s), ${gapClusters.length} with no hub. `
      + (input.meta.capped
        ? `${incompleteSentence}, so orphan detection is withheld `
          + 'and cluster health covers only the pages crawled. '
        : '')
      + (selectionSummary
        ? 'Location, service, people and utility pages are left out of hub and spoke by design. '
        : '')
      + (selectionSummary
        ? 'The analysis also appears in Content Architect.'
        : 'Nothing was re-fetched; the analysis also appears in Content Architect.'),
  };
}

// ── Auditing every page the crawl found ─────────────────────────────────────
//
// SEO & GEO, On-Page and Agent Readiness each audit ONE page. A project has many,
// so these three run across the pages of the latest crawl and store a report per
// page (project_module_page_runs, migration 0014). The run's score is the mean of
// the pages that scored.
//
// Three properties this driver is responsible for:
//
//   1. A page that fails does not fail the audit. It becomes a failed page, and
//      the other pages still produce a report.
//   2. Pages are audited SEQUENTIALLY. They are all on one host, and firing ten
//      audits at a site at once is the opposite of the politeness the crawler is
//      careful about.
//   3. The page budget is stated, never silent. `maxPagesPerModuleAudit` bounds
//      the work — a full pass over 50 pages with all three modules is about two
//      and a half hours — and the result always says how many of the crawled
//      pages it covered.

// Per-page audit functions. Each takes { url, keywords, project } and returns the
// same shape a single-page run returns: { score, scoreBasis, band, findings,
// payload } where payload.native is the module's own report for that page.
const PAGE_AUDITS = {
  seo_geo: auditPageSeoGeo,
  agent_readiness: auditPageAgentReadiness,
};

/** Keywords configured for one URL, if any. */
function keywordsForUrl(project, url, requestKeywords) {
  if (Array.isArray(requestKeywords) && requestKeywords.length) return requestKeywords;
  const configured = Array.isArray(project?.settings?.pageKeywords) ? project.settings.pageKeywords : [];
  return configured.find((p) => p.url === url)?.keywords || [];
}

/** Project setup audits just the homepage, before any crawl data exists. */
async function runHomepageAudit({ access, moduleKey, run, project, keywords, isStillOurs }) {
  const lost = () => isStillOurs && !isStillOurs();
  if (lost()) return null;
  const { homepageUrl } = require('./homepageAutostart');
  const { canonicalKey } = require('./crawledPages');
  const url = homepageUrl({ url: run.target_url || project.url });
  // A worker can be retried after saving the page but before closing the parent.
  // Reuse that report, and reuse an unfinished row if it died during the audit.
  const prior = (await moduleEvidence.pageRunsForRun(run.id)).find((p) => p.url === url);
  const stored = prior?.status === 'completed'
    ? await moduleEvidence.getPageRun(project.id, prior.id) : null;
  const pageRun = prior || await moduleEvidence.startPageRun({
    access, runId: run.id, moduleKey, url, ordinal: 0, source: 'project_setup',
  });
  try {
    const pageKeywords = Array.isArray(project.settings?.pageKeywords) ? project.settings.pageKeywords : [];
    const configured = pageKeywords
      .find((p) => canonicalKey(p.url) === canonicalKey(url));
    const result = stored?.payload?.native ? {
      score: stored.score, scoreMax: stored.score_max, scoreBasis: SCORE_BASIS[moduleKey],
      band: stored.band, findings: stored.findings, payload: stored.payload,
    } : await PAGE_AUDITS[moduleKey]({
      url, project, keywords: keywords?.length ? keywords : configured?.keywords || [],
    });
    if (lost()) return null;
    const page = await moduleEvidence.completePageRun({
      pageRunId: pageRun.id,
      status: result.status || 'completed',
      score: result.score ?? null,
      scoreMax: result.scoreMax ?? 100,
      band: result.band ?? null,
      findings: result.findings || [],
      payload: result.payload || null,
      error: result.error || null,
    });
    // The homepage refused us (8x8's 429): the shared blocked state, unscored,
    // instead of a "completed" homepage audit of the error page (UX-036).
    const refused = moduleEvidence.allPagesRefused([page]);
    // Keep the same per-page storage that the module screens already open, and
    // explicitly label the coverage so one page cannot read as a site average.
    return {
      ...result,
      ...(refused ? {
        status: 'insufficient_data',
        note: `${moduleEvidence.siteRefusedLine(refused.status)} The homepage answered with a refusal or an `
          + 'error page instead of its content, so nothing was scored. This is usually bot protection '
          + '(a firewall or CDN rule); allowing the crawler through would let the audit read the site.',
      } : {}),
      band: 'Homepage audited',
      payload: {
        ...(refused ? {
          reason: 'site_blocked',
          blockedStatus: refused.status,
          cardNote: moduleEvidence.siteRefusedLine(refused.status),
        } : {}),
        scope: 'homepage',
        source: 'project_setup',
        pagesAudited: 1,
        pagesScored: result.score === null || result.score === undefined ? 0 : 1,
        pagesFailed: 0,
        pageSelection: 'homepage at project setup',
        pages: [{
          pageRunId: page.id, url, status: page.status, score: page.score,
          band: page.band, counts: page.counts || {}, findings: (page.findings || []).length,
        }],
      },
      ...(refused ? {} : {
        note: 'Homepage audited automatically at project setup. This score covers the homepage only.',
      }),
    };
  } catch (e) {
    if (!lost()) await moduleEvidence.completePageRun({ pageRunId: pageRun.id, status: 'failed', error: e.message });
    throw e;
  }
}

async function runAcrossCrawledPages({ access, moduleKey, run, project, keywords }) {
  const crawledPages = require('./crawledPages');
  const projectPages = require('./pages');
  const audit = PAGE_AUDITS[moduleKey];

  const crawl = await crawledPages.listCrawledPages(project.id, {
    workspaceId: project.workspace_id,
  });

  // canonical key -> project_pages id, read once rather than per page. Empty when
  // the inventory does not exist yet (migration 0015 unapplied), in which case
  // page rows simply carry no page_id and everything else works unchanged.
  const pageIds = await projectPages.keyToId(project.id).catch((e) => {
    console.error(`[${moduleKey}] page inventory unavailable:`, e.message);
    return new Map();
  });

  if (!crawl.crawl) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { reason: 'no_completed_crawl' },
      note:
        'No completed crawl for this project yet. These audits run across the pages the crawl '
        + 'finds, so run a site crawl first.',
    };
  }

  if (!crawl.pages.length) {
    return {
      status: 'insufficient_data',
      score: null,
      findings: [],
      payload: { reason: 'no_usable_pages', crawledCount: crawl.crawledCount, excluded: crawl.excluded },
      note:
        `That crawl stored no page this module can audit (${crawl.excluded.asset || 0} asset(s), `
        + `${crawl.excluded.notOk || 0} non-200 response(s)). Re-crawl and try again.`,
    };
  }

  const pageResults = [];
  for (const page of crawl.pages) {
    const pageRun = await moduleEvidence.startPageRun({
      access,
      runId: run.id,
      moduleKey,
      url: page.url,
      ordinal: page.ordinal,
      pageId: pageIds.get(crawledPages.canonicalKey(page.url)) || null,
    });

    try {
      const result = await audit({
        url: page.url,
        keywords: keywordsForUrl(project, page.url, keywords),
        project,
      });
      pageResults.push(await moduleEvidence.completePageRun({
        pageRunId: pageRun.id,
        status: result.status || 'completed',
        score: result.score ?? null,
        scoreMax: result.scoreMax ?? 100,
        band: result.band ?? null,
        findings: result.findings || [],
        payload: result.payload || null,
        error: result.error || null,
      }));
    } catch (e) {
      // One page's failure is one page's failure.
      console.error(`[${moduleKey}] ${page.url} failed:`, e.message);
      pageResults.push(await moduleEvidence.completePageRun({
        pageRunId: pageRun.id,
        status: 'failed',
        error: e.message,
      }));
    }
  }

  const rollup = moduleEvidence.aggregatePages(pageResults);
  const scoreBasis = SCORE_BASIS[moduleKey];
  // No page could be read: one shared "site refused our requests" state rather
  // than a completed run with nothing in it (UX-036).
  const refused = moduleEvidence.allPagesRefused(pageResults);

  return {
    ...(refused ? { status: 'insufficient_data' } : {}),
    score: rollup.mean,
    scoreMax: 100,
    // The mean is a new number, so it says exactly what it is a mean OF and what
    // produced each input. §6.2 forbids inventing a methodology; averaging a
    // module's own per-page scores is arithmetic on its methodology, and the
    // basis has to make that legible. Unscored pages are named in it (UX-205).
    scoreBasis: rollup.mean === null ? null
      : moduleEvidence.rollupBasis(rollup, scoreBasis),
    band: moduleEvidence.rollupBand(rollup),
    // The pages' own counts summed, the numbers the page picker lists.
    counts: rollup.counts,
    findings: rollup.findings,
    payload: {
      ...(refused ? {
        reason: 'site_blocked',
        blockedStatus: refused.status,
        cardNote: moduleEvidence.siteRefusedLine(refused.status),
      } : {}),
      pagesAudited: rollup.totalPages,
      pagesScored: rollup.scoredPages,
      pagesFailed: rollup.failedPages,
      pagesCrawled: crawl.crawledCount,
      pageBudget: crawl.limit,
      pagesSkipped: crawl.skipped,
      crawlCapped: crawl.capped,
      // How the audited pages were chosen, so a partial pass is readable as one.
      pageSelection: crawl.capped
        ? (crawl.linkGraph
          ? 'shallowest pages first, then the most internally linked'
          : 'shallowest pages first (no stored link graph for this crawl)')
        : 'every crawled page',
      linkGraph: crawl.linkGraph,
      crawlRunId: crawl.crawl.id,
      crawledAt: crawl.crawl.finished_at || crawl.crawl.created_at,
      excluded: crawl.excluded,
      // The per-page list the report's page picker renders. Reports themselves
      // live in the child rows, one fetch at a time.
      pages: pageResults.map((p) => ({
        pageRunId: p.id,
        url: p.url,
        status: p.status,
        score: p.score === null || p.score === undefined ? null : Number(p.score),
        band: p.band || null,
        counts: p.counts || {},
        findings: Array.isArray(p.findings) ? p.findings.length : 0,
      })),
    },
    note: refused
      ? `${moduleEvidence.siteRefusedLine(refused.status)} Every page this audit tried answered with a `
        + 'refusal or an error page instead of its content, so nothing was scored. This is usually bot '
        + 'protection (a firewall or CDN rule); allowing the crawler through would let the audit read the site.'
      : `${rollup.totalPages} of ${crawl.crawledCount} crawled page(s) audited`
      + (crawl.skipped
        ? ` — the ${crawl.limit} ${crawl.linkGraph ? 'most internally linked' : 'shallowest'},`
          + ` leaving ${crawl.skipped} unaudited`
        : '')
      + (rollup.failedPages ? `, ${rollup.failedPages} failed` : '')
      + (rollup.mean === null
        ? '. This module reports findings rather than a score.'
        : `. The score is the mean of the ${rollup.scoredPages} page(s) that scored.`),
  };
}

// What produced each per-page score, named once so the run's basis and the
// per-page reports cannot describe it differently.
/**
 * Share of the strongest competitor's organic traffic.
 *
 * The one comparative number that means something to somebody who does not read
 * SERPs: not "how many keywords do we rank for" but "how big are we next to the
 * biggest player we chose to measure ourselves against". On the live project it
 * is 102,880 visits against Aspen Dental's 1,475,172 — a 7.
 *
 * Measured against the STRONGEST competitor rather than the average, because an
 * average is gameable by adding weak competitors, and the honest question is what
 * the ceiling looks like. Which competitors were chosen is a human decision the
 * card names, so the reader can judge the comparison.
 *
 * Capped at 100. A client ahead of every competitor it tracks scores 100, and the
 * raw ratio is kept in the payload so "ahead" and "level" stay distinguishable.
 *
 * Null — never 0 — when there is nothing to compare against: no competitors, or
 * traffic figures SEMrush did not return. A zero would read as a site with no
 * traffic at all, which is a completely different statement (§16.11).
 */
/**
 * A domain's monthly organic traffic, or null when Semrush has no figure.
 *
 * Zero counts as no figure. Semrush answers "nothing found" for a domain too
 * small for its database, and that was stored as 0 — so a rival nobody could
 * measure made Cabinet "Leading — 563 vs 0 visits", and Centered Health scored
 * 0 because its own domain read 0. `Number(null)` is 0 as well, so a stored
 * null has to be caught before it is coerced.
 */
function knownTraffic(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Which domains have no traffic figure, when that leaves nothing to compare:
 * the client itself, or every rival. Null when the comparison can be made.
 */
function competitorUnmeasured(domains) {
  const rows = (domains || []).map((d) => ({
    domain: d.domain,
    isClient: Boolean(d.isClient),
    traffic: knownTraffic(d.domainRank?.organicTraffic ?? d.organicTraffic ?? d.traffic),
  }));
  const client = rows.find((d) => d.isClient);
  const rivals = rows.filter((d) => !d.isClient);
  if (!client || !rivals.length) return null;
  if (client.traffic === null) return [client.domain];
  if (!rivals.some((d) => d.traffic !== null)) return rivals.map((d) => d.domain);
  return null;
}

function competitorTrafficScore(domains) {
  const withTraffic = (domains || [])
    .map((d) => ({
      domain: d.domain,
      isClient: Boolean(d.isClient),
      traffic: knownTraffic(d.domainRank?.organicTraffic),
    }))
    .filter((d) => d.traffic !== null);

  // No figure for the client, or for every rival: not measured, never a 0 and
  // never "Leading" (competitorUnmeasured names the domains for the card).
  const client = withTraffic.find((d) => d.isClient);
  const rivals = withTraffic.filter((d) => !d.isClient);
  if (!client || !rivals.length) return null;

  const strongest = rivals.reduce((best, d) => (d.traffic > best.traffic ? d : best), rivals[0]);

  const ratio = client.traffic / strongest.traffic;
  return {
    score: Math.min(100, Math.round(ratio * 100)),
    ratio,
    clientTraffic: client.traffic,
    clientDomain: client.domain,
    strongestDomain: strongest.domain,
    strongestTraffic: strongest.traffic,
    aheadOfAll: ratio >= 1,
  };
}

const SCORE_BASIS = {
  ai_visibility: 'the share of measured prompts in which an answer engine names the brand, over the prompts that were actually captured',
  // Same methodology, different surfaces: the models' own APIs with web search
  // on, rather than the consumer UIs driven through a browser. Worded to say so,
  // because the two numbers are not interchangeable and a reader comparing them
  // needs to know which one they are looking at.
  ai_visibility_lite: 'the share of measured prompts in which ChatGPT, Claude, Gemini or Grok names the brand when asked through their APIs with web search enabled, over the prompts that were actually captured',
  // Versioned: the dashboard compares a run with the previous one only when
  // their basis matches (overview.js moduleChanges), so a method change is
  // labelled rather than read as the site improving or slipping.
  seo_geo: 'the SEO & GEO audit v2 (rule-based bucket scores, weighted composite, capped by blocking issues; '
    + 'duplicate checks counted once, Tech Audit length limits)',
  // v5: 70 points for core access, 20 for the other checks a site can do today,
  // 10 for emerging standards. Stored older runs are re-scored on read
  // (moduleEvidence.rescoreAgentRuns).
  agent_readiness: require('../../checks/agentReadinessScore').SCORE_BASIS,
  competitor: 'this site\'s estimated monthly organic traffic as a share of the tracked '
    + 'competitor with the most, from SEMrush',
};

/**
 * AI Visibility.
 *
 * Lives in its own module because it measures somebody else's product rather
 * than the client's site. Long-running — each ChatGPT capture is 25-110s and a
 * 20-prompt run over two surfaces is well over half an hour — so it is a
 * background job, not something a request should wait on.
 */
async function runAiVisibility({
  access, run, project, domains,
}) {
  const { runAiVisibility: execute } = require('../aiVisibility/run');
  const { projectView } = require('./store');
  // aiVisibility/run.js is written against projectView (camelCase primaryDomain,
  // competitors, countryCode) — runModule only hands runners the raw crawl_projects
  // row plus domains separately, so the view has to be built here or brand.domain
  // and competitors silently resolve to nothing every single run.
  return execute({ access, project: projectView(project, domains), run });
}

/**
 * AI Visibility Lite.
 *
 * The same question asked through the models' APIs instead of their consumer
 * UIs. Minutes rather than half an hour, which is why it is the one with a card
 * on the dashboard — but still long enough to belong on the queue rather than
 * in a request (see QUEUED_MODULES in routes.js).
 *
 * Its `execute` closes its own run row, unlike the runners above, because the
 * same function also serves the module's own route where nothing else would.
 * executeOpenRun must therefore not close it a second time — see the note where
 * RUNNERS is consumed.
 */
async function runAiVisibilityLite({
  access, run, project, domains,
}) {
  const { execute } = require('../aiVisibilityLite/run');
  const { projectView } = require('./store');
  // Same trap as runAiVisibility: run.js reads camelCase primaryDomain and
  // competitors off a projectView, and runModule hands runners the raw
  // crawl_projects row, so the view is built here or brand.domain resolves to
  // nothing on every run.
  return execute({ access, project: projectView(project, domains), run });
}

const RUNNERS = {
  seo_geo: runSeoGeo,
  agent_readiness: runAgentReadiness,
  competitor: runCompetitor,
  hub_spoke: runHubSpoke,
  ai_visibility: runAiVisibility,
  ai_visibility_lite: runAiVisibilityLite,
};

/**
 * Runs a module against an ALREADY-OPEN run row and closes it.
 *
 * Split out of runModule because the queue opens the row itself: a worker's
 * claim is the compare-and-swap that sets `status = 'running'`, so an executor
 * must never open a second row — it executes into the one it is holding and
 * closes that. Both paths therefore share one place where a result is
 * normalised and one place where a failure is recorded, instead of the worker
 * growing a second, slightly different copy of it.
 *
 * @param {object} input
 * @param {object} input.access
 * @param {string} input.moduleKey
 * @param {object} input.run        the open project_module_runs row
 * @param {object} [input.target]   { origin, host } — resolved by the caller
 * @param {object} input.project    the raw crawl_projects row
 * @param {Array}  input.domains    project_domains rows
 * @param {Function} [input.isStillOurs]  a queue worker's liveness check. When
 *   it goes false a reaper decided this worker was dead and someone else owns
 *   the row, so the CLOSING WRITE is abandoned — the work itself is already
 *   stored, and writing anyway would overwrite a result that has already been
 *   reported. Returns null in that case, and never touches the row.
 */
async function executeOpenRun({
  access, moduleKey, run, target = null, project, domains = [], keywords = null,
  isStillOurs = null,
}) {
  const runner = RUNNERS[moduleKey];
  if (!runner) throw invalid(`No runner for "${moduleKey}".`, 'module_not_runnable');

  const lost = () => Boolean(isStillOurs) && !isStillOurs();

  try {
    const result = await runner({
      access,
      run,
      target: target || { origin: run.target_url || null, host: null, fromLegacyColumn: false },
      project,
      domains,
      keywords,
      isStillOurs,
    });
    if (lost()) {
      console.warn(`[moduleRunners.executeOpenRun] run ${run.id} was reclaimed; not closing it.`);
      return null;
    }
    return await moduleEvidence.completeRun({
      access,
      runId: run.id,
      status: result.status || 'completed',
      score: result.score ?? null,
      scoreMax: result.scoreMax ?? 100,
      scoreBasis: result.scoreBasis ?? null,
      band: result.band ?? null,
      findings: result.findings || [],
      counts: result.counts || null,
      payload: result.note ? { ...(result.payload || {}), note: result.note } : result.payload,
    });
  } catch (error) {
    // Same rule for the failure write: a row we no longer own is not ours to
    // mark failed, and the owner will record whatever actually happens to it.
    if (!lost()) await moduleEvidence.failRun({ access, runId: run.id, error });
    throw error;
  }
}

/**
 * Runs one module against one project and stores the result.
 *
 * The evidence row is opened before the module starts and closed whatever
 * happens, so a crash leaves a failed run rather than a card that looks like it
 * was never run.
 *
 * @param {object} input
 * @param {object} input.access     from projectAccess.requireProject
 * @param {string} input.moduleKey
 * @param {Array}  input.domains    project_domains rows for the project
 * @param {string} [input.trigger]
 * @param {boolean} [input.detached]  return the OPEN run row immediately and
 *   let the module keep working in the background — for a module whose own
 *   runner documents it can take minutes (ai_visibility: 25-110s PER capture,
 *   serially), holding the caller's request open until completion is exactly
 *   what a reverse proxy's own timeout exists to kill. Every other module
 *   finishes in seconds and is unaffected — this is opt-in per call.
 */
async function runModule({
  access, moduleKey, domains, trigger = 'manual', keywords = null, detached = false,
}) {
  if (!RUNNABLE.includes(moduleKey)) {
    throw invalid(
      `${moduleKey} cannot be run from here. Runnable modules: ${RUNNABLE.join(', ')}.`,
      'module_not_runnable',
    );
  }

  const project = access.project;

  // Keywords passed in apply to the PRIMARY page only — the per-page mapping in
  // settings.pageKeywords is where each other page's terms live, and runOnPage
  // reads it directly. Nothing is flattened into a project-wide list: that was
  // the wrong model, because the implants page and the pricing page do not share
  // a target term.
  const requestKeywords = Array.isArray(keywords) ? keywords.filter(Boolean) : null;

  // Which modules need a resolvable primary domain up front:
  //   • hub_spoke reads a stored crawl.
  //   • The three per-page modules audit the URLs the crawl found, and a project
  //     with a crawl has pages whether or not its primary domain row survived.
  // Both would fail on targetFor for no reason, so only the site-level modules
  // that actually fetch the primary domain resolve one.
  const NEEDS_TARGET = ['competitor'];
  const target = NEEDS_TARGET.includes(moduleKey)
    ? targetFor(project, domains)
    : { origin: null, host: null, fromLegacyColumn: false };

  // The page budget decides how long this run may legitimately take, and the
  // sweeper judges it against that rather than one global cutoff. Read here so
  // the run's recorded deadline reflects the limit in force when it started.
  const pageBudget = moduleEvidence.PAGE_MODULE_KEYS.includes(moduleKey)
    ? await adminLimits.limit('maxPagesPerModuleAudit', {
      workspaceId: project.workspace_id,
    }).catch(() => null)
    : null;

  const run = await moduleEvidence.startRun({
    access,
    moduleKey,
    targetUrl: target.origin,
    trigger,
    pageBudget,
  });

  const finish = () => executeOpenRun({
    access, moduleKey, run, target, project, domains, keywords: requestKeywords,
  });

  if (detached) {
    finish().catch((e) => console.error(`[moduleRunners.runModule] ${moduleKey} failed to close cleanly:`, e.message));
    return run; // still 'running' — the caller polls moduleEvidence/the overview for completion
  }

  return finish();
}

/**
 * Audit pages as a crawl discovers them, rather than after it finishes.
 *
 * Lives here so the per-page audit functions stay private to this module and
 * streamingAudit is handed them rather than reaching in for them.
 */
async function runFollowingCrawl({ access, project, crawlRunId, moduleKeys, keywords, trigger }) {
  const streamingAudit = require('./streamingAudit');
  return streamingAudit.followCrawl({
    access,
    project,
    crawlRunId,
    moduleKeys: (moduleKeys || Object.keys(PAGE_AUDITS)).filter((k) => PAGE_AUDITS[k]),
    audits: PAGE_AUDITS,
    keywords,
    trigger,
  });
}

module.exports = {
  knownTraffic,
  competitorUnmeasured,
  RUNNABLE,
  METERED,
  competitorTrafficScore,
  PAGE_AUDITS,
  SCORE_BASIS,
  runFollowingCrawl,
  DEFAULT_AUDIT_MODULES,
  estimateCost,
  RUNNERS,
  targetFor,
  runModule,
  executeOpenRun,
  autoDiscoverCompetitors,
  hubSpokeTooFewResult,
  hubSpokeFacts,
  hubSpokeFindings,
  auditPageSeoGeo,
};
