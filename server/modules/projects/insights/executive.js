// ── The answer for whoever signs off on the work ──────────────────────────────
//
// The dashboard above this layer is built for an operator: composite score, six
// module cards, pages crawled, coverage. That is the right screen for the person
// doing the audit and the wrong one for the person paying for it. A CMO, a
// founder or a VP of marketing opens it and reads four figures, two of which are
// about the TOOL — how many pages it fetched, how many of its six modules have
// run — and none of which answer what they came for:
//
//   1. Is the site in trouble, or not?
//   2. Which way is it moving?
//   3. What is the one thing worth doing, and how much does it cover?
//   4. Can I trust this, and what is it NOT telling me?
//
// This composes those four answers out of evidence that is already stored. It is
// a pure function of the overview and the backlog — no reads, no model calls, no
// new measurement — so it is cheap enough to serve on the dashboard's path and
// testable without a database.
//
// ── What it is not allowed to do ─────────────────────────────────────────────
//
// §6.2 forbids minting a methodology that did not come from a measurement, and
// an executive summary is exactly where that rule gets broken: a "revenue at
// risk" figure, a "$ per month lost", a five-point urgency index. Every one of
// those needs traffic and conversion data this product does not have — the
// backlog says so itself (`ranking.trafficWeighted` is false without a Search
// Console connection), and a fabricated number in front of the person who
// approves budget is the most expensive lie the product could tell.
//
// So reach is stated in PAGES, which is what was actually counted, and the
// summary says out loud that pages are not traffic. Every sentence below is a
// restatement of a stored figure, and `basis` on each block names where it came
// from so a reader who wants to check can.
//
// §16.11 applies throughout: nothing unmeasured is reported as zero, absent, or
// fine. "No errors found" and "nothing has looked for errors" are different
// sentences and this file never confuses them.

const NOT_MEASURED = 'not_measured';

// The bands the dashboard already colours by (ProfileStats, AuditRadar,
// OverviewPanel all use 80/60). Reused rather than re-chosen so a summary that
// says "healthy" cannot sit above a score the rings are drawing in amber.
const HEALTHY_AT = 80;
const WATCH_AT = 60;

/** Pages counted once, however many findings they carry. */
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * Evidence older than this is described as dated rather than current. Four weeks
 * is the retainer cycle the reporting is built around (insights/changes.js: "the
 * question a retainer client asks every month"), so a reading from before the
 * last one is a reading from a previous engagement period.
 */
const STALE_AFTER_MS = 28 * 24 * 60 * 60 * 1000;

function msSince(iso) {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  return Number.isFinite(at) ? Date.now() - at : null;
}

/**
 * The most recent moment any module produced evidence.
 *
 * `updatedAt` on a card is when that module last ran. The freshest of them is
 * how current the picture is — not the oldest, which would describe the audit as
 * stale because one module has not been re-run.
 */
// The modules that report a percentage (traffic share, share of AI answers)
// rather than a 0-100 score. They are context, not a grade, so they never count
// as the "weakest area".
const PERCENT_KEYS = new Set(['competitor', 'ai_visibility_lite', 'ai_visibility']);

/** The dashboard's own cards: a module hidden from the grid is not part of the audit. */
const onDashboard = (modules) => modules.filter((m) => m.card !== false);

// The site-quality modules the verdict is about (overview QUALITY_MODULES),
// equally weighted. Competitor Research and AI Visibility are context.
const QUALITY_KEYS = ['technical', 'seo_geo', 'agent_readiness', 'hub_spoke'];

// Plan section 2: "Action needed" only when errors cost a meaningful amount.
const ACTION_TECH_POINTS = 5;      // points of Tech health lost to page-level errors
const ACTION_CAP_SHARE = 0.3;      // share of audited SEO & GEO pages under a blocking cap
const ACTION_MODULE_FLOOR = 40;    // any quality module below this
// Older than this, every score describes a previous engagement: not enough
// evidence to say anything about the site today.
const EVIDENCE_EXPIRES_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Whether a card's score counts: not read from the site's refusal (`blocked`)
 * and not a card whose analysis is gone ("Re-run needed", OV-12).
 */
const countsAsScore = (m, excluded) => m.scored && Number.isFinite(m.score)
  && m.blocked !== true && !m.needsRerun && !(excluded && excluded.has(m.key));

/**
 * Every module that scored out of 100, weakest first — the reader's "where are
 * we weakest" in the module's own numbers, nothing recomputed. `excluded` are
 * module keys whose score describes a refusal, not the site (siteBlocked).
 */
function buildAreas(modules, excluded = null) {
  return onDashboard(modules)
    .filter((m) => !PERCENT_KEYS.has(m.key) && !m.metric && countsAsScore(m, excluded))
    .map((m) => {
      const score = Math.round(m.score);
      return {
        key: m.key,
        label: m.label,
        score,
        band: score >= HEALTHY_AT ? 'good' : score >= WATCH_AT ? 'fair' : 'poor',
        updatedAt: m.updatedAt || null,
      };
    })
    .sort((a, b) => a.score - b.score);
}

/** The percentage modules, as the cards print them: "5.4% of vanta.com's traffic". */
// A figure the Overview withheld (the competitor card while its rival list
// differs from the Competitor Analysis page's, UX-221) is listed as "—
// competitor lists differ" rather than as a % the page contradicts.
function buildMarket(modules) {
  return onDashboard(modules)
    .filter((m) => m.metric && (Number.isFinite(m.metric.value) || m.metric.withheld === true))
    .map((m) => ({ key: m.key, label: m.label, display: m.metric.display, unit: m.metric.unit }));
}

// The same "Reload in N minutes" the pending Tech Audit card shows, derived
// from how the server retries (overview.HEALTH_PENDING_RELOAD). Read lazily so
// this module stays free of database reads at load.
const pendingReload = () => require('../overview').HEALTH_PENDING_RELOAD;

/** " Agent Readiness is the weakest area, at 22/100." — or nothing. */
// Agent Readiness is a quality module at equal weight in the average, so it can
// be the weakest area like any other (OV-11): Centered Health read "Worth
// attention" with no module named when it was Agent Readiness alone at 44.
const weakestArea = (areas) => areas[0] || null;

function weakestClause(areas) {
  const weakest = weakestArea(areas);
  if (!weakest || weakest.score >= WATCH_AT) return '';
  return ` ${weakest.label} is the weakest area, at ${weakest.score}/100.`;
}

// The one sentence every card uses for a site that refused our requests
// (moduleEvidence.siteRefusedLine): "The site refused our requests (HTTP 429)".
const REFUSED_LINE = /The site refused our requests(?: \(HTTP (\d{3})\))?/;

/**
 * Whether the site blocked our checks (UX-036, OV-8): `{ status, modules, keys }`
 * — the HTTP code when one was recorded, and the modules (labels and keys)
 * that could not read the site — or null when nothing was refused.
 *
 * Decided from data first: a card marked `blocked`, a page audit whose every
 * page the site refused (findingIndex `impact`), a crawl that found its
 * crawler blocked and scored nothing. The cards' refusal sentence is only the
 * fallback, for runs stored before those facts were recorded.
 */
function siteBlocked(modules, impact = null) {
  const hits = [];
  const keys = [];
  let status = null;
  for (const m of onDashboard(modules || [])) {
    if (m.status === 'not_run' || m.status === 'running') continue;
    const facts = impact?.[m.key] || null;
    let refused = m.blocked === true;
    let code = Number(m.blockedStatus || m.refusedStatus) || null;
    if (!refused && facts && facts.refusedPages > 0 && !facts.auditedPages) {
      refused = true;
      code = code || Number(facts.refusedStatus) || null;
    }
    if (!refused && m.key === 'technical' && facts?.crawlBlocked && !m.scored) refused = true;
    if (!refused) {
      const text = [m.headline, m.detail, m.error, m.note].filter((v) => typeof v === 'string').join(' \n ');
      const match = REFUSED_LINE.exec(text);
      if (match) {
        refused = true;
        code = code || (match[1] ? Number(match[1]) : null);
      }
    }
    if (!refused) continue;
    hits.push(m.label || m.key);
    keys.push(m.key);
    if (!status && code) status = code;
  }
  return hits.length ? { status, modules: hits, keys } : null;
}

/** Whole days since `iso`, or null. */
function daysSince(iso) {
  const ms = msSince(iso);
  return ms === null ? null : Math.floor(ms / (24 * 60 * 60 * 1000));
}

/** "9 Oct" */
function shortDay(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}`;
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : null);

function lastEvidenceAt(modules) {
  const times = modules
    .map((m) => m.updatedAt && new Date(m.updatedAt).getTime())
    .filter((t) => Number.isFinite(t));
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

// ── 1. The verdict ───────────────────────────────────────────────────────────
//
// Derived in the order a reader needs it settled (scoring plan, section 2):
//
//   1. Blocked              the site refused us, so nothing below describes it.
//   2. Not enough evidence  fewer than two quality modules scored, or every
//                           score is older than 60 days.
//   3. Action needed        only when errors cost a meaningful amount: at least
//                           5 points of Tech health from page-level errors, a
//                           blocking cap on 30% or more of the SEO & GEO pages
//                           audited, or a quality module under 40.
//   4. Otherwise the band of the average of the current quality scores: 80 and
//      above "In good shape", 60–79 "Worth attention", under 60 "Below where it
//      should be".
//
// The sentence states the size ("errors cost 12 points across 6% of audited
// pages") and names the module that set the band. A single costing error used
// to make a site "Action needed" whatever it weighed: 17 of 21 projects read
// it, Tech 94 and Tech 26 alike, and none read "In good shape" (OV-5).
//
// `areas` are the quality scores that count (buildAreas, blocked modules out);
// `totals.impact` the sizes findingIndex measured. `techInFlight` is set while
// a re-crawl runs: the fix list and the error sizes are from the crawl before.
function buildVerdict({ composite, totals, everRun, areas = [], blocked = null, techInFlight = false }) {
  const impact = totals?.impact || {};
  const quality = areas.filter((a) => QUALITY_KEYS.includes(a.key));
  const measured = quality.length;

  // The site refused our requests (UX-036): when that takes out the crawl, or
  // leaves fewer than two quality modules, every figure below describes an
  // error page, not the site, so the one thing worth saying is how to unblock.
  const wholeSite = blocked && (!Array.isArray(blocked.keys)
    || blocked.keys.includes('technical') || measured < 2);
  if (wholeSite) {
    return {
      state: 'blocked',
      headline: 'Our checks were blocked',
      sentence: `Our checks were blocked by the site${blocked.status ? ` (HTTP ${blocked.status})` : ''}. `
        + 'Allow our crawler, then re-run.'
        + (blocked.modules?.length
          ? ` ${blocked.modules.join(', ')} could not read the site, so ${blocked.modules.length === 1 ? 'its results describe' : 'their results describe'} the refusal, not the site.`
          : ''),
      basis: 'The site crawl or a page audit recorded that the site refused our requests.',
    };
  }

  if (!everRun) {
    return {
      state: NOT_MEASURED,
      headline: 'Not audited yet',
      sentence: 'No module has produced evidence for this site, so there is nothing to report. '
        + 'Run the audit and this fills in.',
      basis: 'No stored module run for this project.',
    };
  }

  // Said with every verdict below, in the sentence itself.
  const ages = quality.map((a) => daysSince(a.updatedAt)).filter((d) => d !== null);
  const oldest = ages.length ? Math.max(...ages) : null;
  const qualifiers = [];
  if (blocked?.modules?.length) {
    qualifiers.push(`${blocked.modules.join(', ')} could not read the site`
      + `${blocked.status ? ` (HTTP ${blocked.status})` : ''}, so ${blocked.modules.length === 1 ? 'it is' : 'they are'} left out.`);
  }
  if (techInFlight) {
    const day = shortDay(totals?.crawledAt);
    qualifiers.push(`Tech Audit is re-crawling, so this uses the crawl${day ? ` of ${day}` : ' before it'}.`);
  }
  if (measured < QUALITY_KEYS.length) qualifiers.push(`${measured} of ${QUALITY_KEYS.length} areas measured.`);
  if (oldest !== null && oldest * 24 * 60 * 60 * 1000 > STALE_AFTER_MS) {
    const newest = Math.min(...ages);
    qualifiers.push(newest === oldest
      ? `Scores are ${oldest} days old.`
      : `Scores are ${newest}–${oldest} days old.`);
  }
  const tail = qualifiers.length ? ` ${qualifiers.join(' ')}` : '';
  const facts = { areasMeasured: measured, areasTotal: QUALITY_KEYS.length, oldestScoreDays: oldest };

  if (measured < 2 || (ages.length === measured && ages.every((d) => d * 24 * 60 * 60 * 1000 > EVIDENCE_EXPIRES_MS))) {
    const expired = measured >= 2;
    return {
      state: 'not_enough_evidence',
      headline: 'Not enough evidence yet',
      sentence: expired
        ? `Every score is over 60 days old, so none of them says how the site stands today. Re-run the audit.${tail}`
        : `${measured === 1 ? 'Only one area has' : 'No area has'} a score, which is too little to judge the site on. `
          + `Run the other audits and this fills in.${tail}`,
      basis: 'A verdict needs at least two current quality scores (Tech Audit, SEO & GEO, Agent Readiness, Hub & Spoke).',
      ...facts,
    };
  }

  const errors = Number.isFinite(totals?.criticalCosting) ? totals.criticalCosting : (totals?.bySeverity?.error || 0);
  const warnings = totals?.bySeverity?.warning || 0;
  const listedOnly = (totals?.errorsNotCosting || 0);
  const listedNote = listedOnly
    ? ` ${plural(listedOnly, 'other error-level finding is', 'other error-level findings are')} listed but `
      + `${listedOnly === 1 ? 'does' : 'do'} not affect any score.`
    : '';

  // Which of the crawl's errors lower the score was not worked out within the
  // dashboard's wait (a very large crawl, UX-054). Sizing them as nothing
  // would understate it: say that.
  const tech = impact.technical || null;
  const techCounts = quality.some((a) => a.key === 'technical') || techInFlight;
  if (errors && totals?.costingPending && techCounts && !Number.isFinite(tech?.errorPoints)) {
    return {
      state: 'pending',
      headline: 'Still being worked out',
      sentence: 'This crawl is large, so which of its error-level findings lower the site’s scores is '
        + `still being worked out. ${pendingReload()}`
        + weakestClause(quality) + tail,
      basis: 'The site crawl’s health figures were not ready within the dashboard’s wait.',
      ...facts,
    };
  }

  // What makes it "Action needed", each with its size.
  const reasons = [];
  const setBy = [];
  if (techCounts && Number.isFinite(tech?.errorPoints) && tech.errorPoints >= ACTION_TECH_POINTS) {
    const share = pct(tech.errorPages, tech.scoredPages);
    reasons.push(`Errors cost ${Math.round(tech.errorPoints)} points of Tech Audit health`
      + (share !== null ? ` across ${share < 1 && tech.errorPages ? 'under 1' : share}% of audited pages `
        + `(${plural(tech.errorPages || 0, 'page', 'pages')} of ${(tech.scoredPages || 0).toLocaleString('en-US')})` : ''));
    setBy.push('technical');
  }
  const seo = impact.seo_geo || null;
  if (quality.some((a) => a.key === 'seo_geo') && seo?.auditedPages > 0 && Number.isFinite(seo.cappedPages)
    && seo.cappedPages / seo.auditedPages >= ACTION_CAP_SHARE) {
    reasons.push(`a blocking problem (noindex, no title or H1, thin content…) caps ${pct(seo.cappedPages, seo.auditedPages)}% `
      + `of the SEO & GEO pages audited (${seo.cappedPages} of ${seo.auditedPages})`);
    setBy.push('seo_geo');
  }
  for (const a of quality.filter((x) => x.score < ACTION_MODULE_FLOOR)) {
    reasons.push(`${a.label} scores ${a.score}/100`);
    if (!setBy.includes(a.key)) setBy.push(a.key);
  }

  if (reasons.length) {
    const pages = Number.isFinite(totals?.pagesWithCostingErrors) ? totals.pagesWithCostingErrors : null;
    const first = reasons[0].charAt(0).toUpperCase() + reasons[0].slice(1);
    const list = reasons.length === 1 ? first
      : `${[first, ...reasons.slice(1, -1)].join('; ')} and ${reasons[reasons.length - 1]}`;
    return {
      state: 'action_needed',
      headline: 'Action needed',
      // The same counts as the issue box (buildIssues): costing errors on
      // scored pages.
      sentence: `${list}.`
        + (errors
          ? ` ${plural(errors, 'critical issue is', 'critical issues are')} listed`
            + (pages ? ` across ${plural(pages, 'audited page', 'audited pages')}` : '')
            + '.'
          : '')
        + listedNote
        + tail,
      setBy,
      basis: `Action needed when page-level errors cost at least ${ACTION_TECH_POINTS} points of Tech Audit health, `
        + `a blocking problem caps ${Math.round(ACTION_CAP_SHARE * 100)}% or more of the SEO & GEO pages audited, `
        + `or a quality module scores under ${ACTION_MODULE_FLOOR}. Pages that refused the crawler, `
        + 'site-wide charges and our own limits are not counted.',
      ...facts,
    };
  }

  // The band of the average of the quality scores that count (the server's
  // composite when no areas were passed, for a caller from before).
  const mean = measured
    ? Math.round(quality.reduce((s, a) => s + a.score, 0) / measured)
    : (Number.isFinite(composite) ? composite : null);
  const weakest = weakestArea(quality);
  const named = weakest ? ` ${weakest.label} sets the band, at ${weakest.score}/100.` : '';
  const smallErrors = errors && Number.isFinite(tech?.errorPoints)
    ? ` Errors cost ${tech.errorPoints < 1 ? 'under 1 point' : plural(Math.round(tech.errorPoints), 'point', 'points')} of Tech Audit health.`
    : '';

  if (mean >= HEALTHY_AT) {
    return {
      state: 'healthy',
      headline: 'In good shape',
      sentence: `The quality scores average ${mean}/100, and nothing found costs enough to hold the site back.`
        + smallErrors
        + listedNote
        + (warnings
          ? ` ${plural(warnings, 'improvement is', 'improvements are')} worth making when there is capacity.`
          : '')
        + tail,
      setBy: weakest ? [weakest.key] : [],
      basis: 'Average of the current quality scores 80 or above, with no error costing a meaningful amount.',
      average: mean,
      ...facts,
    };
  }

  if (mean < WATCH_AT) {
    return {
      state: 'needs_attention',
      band: 'poor',
      headline: 'Below where it should be',
      // The overall figure is the site-quality modules only (overview
      // buildComposite), so "below par" is about the site itself.
      sentence: `Nothing is broken outright, but the quality scores average ${mean}/100, `
        + 'so pages with cleaner foundations can out-rank it on equal content.'
        + named
        + smallErrors
        + listedNote
        + tail,
      setBy: weakest ? [weakest.key] : [],
      basis: 'Average of the current quality scores below 60, with no error costing a meaningful amount.',
      average: mean,
      ...facts,
    };
  }

  return {
    state: 'needs_attention',
    band: 'fair',
    headline: 'Worth attention',
    sentence: `The quality scores average ${mean}/100: nothing costs enough to need action now, `
      + `but ${plural(warnings || totals?.actions || 0, 'issue is', 'issues are')} holding the site back.`
      + named
      + smallErrors
      + listedNote
      + tail,
    setBy: weakest ? [weakest.key] : [],
    basis: 'Average of the current quality scores between 60 and 80, with no error costing a meaningful amount.',
    average: mean,
    ...facts,
  };
}

// ── 2. Leverage ──────────────────────────────────────────────────────────────
//
// The single most decision-changing fact this product holds, and until now it
// was one clause of a footnote under a stat: most of the work is not per-page
// work. A template-wide finding is one change that fixes every page carrying it,
// which turns "47 things to fix" — which sounds like a quarter of engineering
// time — into "nine changes cover most of it".
//
// Stated as a share as well as a count, because the share is the argument.
function buildLeverage(totals) {
  const actions = totals?.actions || 0;
  const templateWide = totals?.templateWide || 0;
  const pagesAffected = totals?.pagesAffected || 0;
  const crawledPages = totals?.crawledPages || null;

  if (!actions) {
    return {
      actions: 0,
      templateWide: 0,
      templateShare: null,
      pagesAffected: 0,
      crawledPages,
      sentence: null,
      basis: 'Nothing actionable is stored for this project.',
    };
  }

  const share = Math.round((templateWide / actions) * 100);
  // Findings can name pages an older inventory had and the latest crawl does
  // not (pagesAffectedNote). A share over 100% is that mismatch, not a reach.
  const siteShare = crawledPages && pagesAffected <= crawledPages
    ? Math.round((pagesAffected / crawledPages) * 100) : null;

  const parts = [];
  if (templateWide) {
    parts.push(
      `${plural(templateWide, 'fix', 'fixes')} of the ${actions} `
      + `${templateWide === 1 ? 'is' : 'are'} a single template change — ${share}% of the work, `
      + 'done once and applied everywhere',
    );
  }
  if (pagesAffected) {
    parts.push(
      siteShare === null
        ? `${plural(pagesAffected, 'page needs', 'pages need')} some change`
        : `${plural(pagesAffected, 'page', 'pages')} are affected, ${siteShare}% of what was crawled`,
    );
  }

  return {
    actions,
    templateWide,
    templateShare: share,
    pagesAffected,
    crawledPages,
    siteShare,
    sentence: parts.length ? `${parts.join('. ')}.` : null,
    // Named because the ranking says it about itself, and because "affects the
    // most pages" and "costs the most traffic" are different claims.
    basis: 'Counted from stored findings. Reach is pages, not traffic — pages are what was '
      + 'measured, and this project has no Search Console connection to weight them by.',
  };
}

// ── 3. What to do ────────────────────────────────────────────────────────────
//
// Three items, never more. The ranked backlog is already correct — it is a
// lexicographic sort over measured facts, and this does not re-rank it — but a
// list of 47 is a work queue, and a work queue is not a decision. Three is what
// somebody can hold in their head while deciding whether to fund it.
//
// Each item keeps its `key`, so the row is one click from POST
// /insights/promote, which turns it into a recommendation draft. That path has
// existed and had nothing pointing at it.
const TOP_N = 3;

function buildPriorities(actions = [], areas = []) {
  const picked = actions.slice(0, TOP_N).map((item) => ({ ...item, kind: 'finding' }));

  // A whole module scoring below par is a bigger fact than the third-ranked
  // finding of another one: Agent Readiness at 22/100 outranks one broken image.
  // It takes the last place when its module has no item in the list already.
  // The backlog's own order is otherwise kept.
  const weakest = weakestArea(areas);
  if (weakest && weakest.score < WATCH_AT && !picked.some((p) => p.moduleKey === weakest.key)) {
    const area = {
      kind: 'area',
      key: `area:${weakest.key}`,
      title: `Raise ${weakest.label} from ${weakest.score}/100`,
      moduleKey: weakest.key,
      moduleLabel: weakest.label,
      severity: weakest.score < 40 ? 'error' : 'warning',
      effortHint: `The weakest area · ${weakest.score}/100`,
      basisLine: `${weakest.label}'s own stored score, the lowest of the modules that scored.`,
      scope: null,
      pageCount: null,
    };
    if (picked.length >= TOP_N) picked[TOP_N - 1] = area;
    else picked.push(area);
    // Most serious first, the backlog's order kept within a severity.
    const rank = { error: 0, warning: 1, notice: 2, info: 3 };
    picked.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
  }

  return picked.map((item, index) => ({
    rank: index + 1,
    kind: item.kind,
    key: item.key,
    title: item.title,
    moduleKey: item.moduleKey,
    moduleLabel: item.moduleLabel,
    severity: item.severity || null,
    // The two facts that decide whether it is worth doing, already computed by
    // the backlog and already worded: how much it covers, and what it costs.
    reach: item.effortHint || null,
    // The full audit trail for the rank, so a reader who disagrees can see what
    // it was built from rather than being asked to trust an ordering.
    basis: item.basisLine || null,
    scope: item.scope || null,
    pageCount: item.pageCount,
  }));
}

// ── The issue mix ────────────────────────────────────────────────────────────
//
// The counts the verdict is built from, as figures rather than a sentence, so
// the summary can show how much is critical at a glance. The same counts as the
// sentence (OV-6): "critical" is an error that costs points on a scored page,
// and its pages are scored pages. The box used to count every error item (a
// free Hub & Spoke orphan flag included) and every URL any of them named,
// pages that refused the crawler too: thoughtworks read 7,850 beside 9.
//
// critical + important + minor + listedNoImpact = every listed action.
function buildIssues(totals) {
  const by = totals?.bySeverity || {};
  // A backlog from before these counts existed: severity counts, as before.
  if (!Number.isFinite(totals?.criticalCosting) || !Number.isFinite(totals?.importantCosting)) {
    return {
      critical: by.error || 0,
      important: by.warning || 0,
      minor: (by.notice || 0) + (by.info || 0),
      listedNoImpact: 0,
      siteWide: 0,
      pagesWithCritical: totals?.pagesWithErrors || 0,
      scoredPages: null,
      crawledPages: totals?.crawledPages || null,
      templateWide: totals?.templateWide || 0,
    };
  }
  const critical = totals.criticalCosting;
  const important = totals.importantCosting;
  const listedNoImpact = totals.listedNoImpact || 0;
  return {
    // Errors that cost points on a scored page.
    critical,
    // Warnings that cost points on a scored page.
    important,
    // Everything else that costs points: notices from the page audits, and
    // problems charged once for the site, on no scored page (`siteWide`).
    minor: Math.max(0, (totals.actions || 0) - critical - important - listedNoImpact),
    // Listed, no score impact.
    listedNoImpact,
    siteWide: totals.siteWide || 0,
    // Scored pages with a critical issue; null while still being worked out.
    pagesWithCritical: Number.isFinite(totals.pagesWithCostingErrors) ? totals.pagesWithCostingErrors : null,
    // The pages the Tech score is the average of: what pagesWithCritical is out of.
    scoredPages: Number.isFinite(totals.impact?.technical?.scoredPages) ? totals.impact.technical.scoredPages : null,
    crawledPages: totals.crawledPages || null,
    templateWide: totals.templateWide || 0,
  };
}

// ── 4. Confidence ────────────────────────────────────────────────────────────
//
// §30: a capability gap is surfaced, never quietly absent. This is where the two
// stats that used to take headline space — Pages crawled and Coverage — belong:
// they are not what the site is doing, they are how much of it was looked at,
// which is a caveat on every other number here.
//
// A summary that does not say what it missed is how a dashboard tells somebody
// their site is clean when nobody checked.
function buildConfidence({ modules: all, totals, lastAt, blocked = null, techInFlight = false }) {
  // A module hidden from the dashboard (the scraped AI Visibility) is not part of
  // this audit, so "6 of 7, X has not run" would report a gap nobody can see.
  const modules = onDashboard(all);
  const neverRun = modules.filter((m) => m.status === 'not_run');
  const failed = modules.filter((m) => m.status === 'failed');
  // AI Visibility measured against the project's PREVIOUS site (its profile is
  // out of date): it ran, but nothing it holds describes this one, so it does
  // not count as covered (UX-108).
  const offProfile = modules.filter((m) => m.status !== 'not_run' && m.profileStale);
  // Refused by the site, or an analysis no longer stored ("Re-run needed"):
  // ran, and describes nothing about the site (OV-8, OV-12). 8x8 read "Based on
  // 6 of 6 audits across 1 crawled page" with two scores read off HTTP 429s.
  const blockedKeys = new Set(blocked?.keys || []);
  const refused = modules.filter((m) => blockedKeys.has(m.key));
  const rerun = modules.filter((m) => m.needsRerun && !blockedKeys.has(m.key));
  const notCovered = new Set([...neverRun, ...failed, ...offProfile, ...refused, ...rerun].map((m) => m.key));
  const covered = modules.filter((m) => !notCovered.has(m.key)).length;
  const crawledPages = totals?.crawledPages || null;
  // Judged per scored module, not on the newest evidence: one fresh run (even a
  // failed one) hid that everything else was old — SoundHound's scores were all
  // from 30 September and read as current.
  const staleModules = modules.filter((m) => m.scored
    && Number.isFinite(new Date(m.updatedAt).getTime())
    && msSince(m.updatedAt) > STALE_AFTER_MS);
  const stale = staleModules.length > 0;
  const day = (iso) => {
    const d = new Date(iso);
    return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}`;
  };

  const caveats = [];
  if (neverRun.length) {
    caveats.push(
      `${neverRun.map((m) => m.label).join(', ')} ${neverRun.length === 1 ? 'has' : 'have'} not run, `
      + 'so nothing here covers what they measure.',
    );
  }
  if (failed.length) {
    caveats.push(`${failed.map((m) => m.label).join(', ')} failed on the last attempt.`);
  }
  if (refused.length) {
    caveats.push(
      `${refused.map((m) => m.label).join(', ')} could not read the site`
      + `${blocked?.status ? ` (HTTP ${blocked.status})` : ''}, so ${refused.length === 1 ? 'its score is' : 'their scores are'} `
      + 'left out of the verdict and the priorities.',
    );
  }
  if (rerun.length) {
    const quality = modules.filter((m) => QUALITY_KEYS.includes(m.key));
    const scoredQuality = quality.filter((m) => countsAsScore(m, blockedKeys)).length;
    caveats.push(
      `${rerun.map((m) => m.label).join(', ')} ${rerun.length === 1 ? 'needs' : 'need'} a re-run (the last analysis is no `
      + `longer stored), so the overall view covers ${scoredQuality} of ${quality.length || QUALITY_KEYS.length} areas.`,
    );
  }
  if (techInFlight) {
    const day = totals?.crawledAt ? shortDay(totals.crawledAt) : null;
    caveats.push(
      `Tech Audit is re-crawling; the verdict and the priorities use the crawl${day ? ` of ${day}` : ' before it'} `
      + 'until it finishes.',
    );
  }
  if (totals?.notFixes) {
    caveats.push(
      `${plural(totals.notFixes, 'finding is', 'findings are')} our own limit — the crawler blocked or rate-limited, `
      + 'URLs that only refused us, or the crawl budget — so listed apart, not as fixes.',
    );
  }
  if (totals?.siteWide) {
    caveats.push(
      `${plural(totals.siteWide, 'issue is', 'issues are')} site-wide or only on URLs we could not score; `
      + 'each is charged once in Tech Audit and none counts as critical.',
    );
  }
  for (const m of offProfile) {
    caveats.push(
      `${m.label}'s profile is out of date${m.profileStale?.builtFor ? ` (built for ${m.profileStale.builtFor})` : ''}, `
      + 'so its results are left out until it is rebuilt.',
    );
  }
  if (stale) {
    caveats.push(
      `${staleModules.map((m) => `${m.label} (${day(m.updatedAt)})`).join(', ')} `
      + `${staleModules.length === 1 ? 'is' : 'are'} over a month old, so ${staleModules.length === 1 ? 'that score describes' : 'those scores describe'} `
      + 'the site as it was then.',
    );
  }
  if (totals?.unattributed) {
    caveats.push(
      `${plural(totals.unattributed, 'finding records', 'findings record')} a count but not which pages `
      + 'they are on, so they are not included in the page figures above.',
    );
  }
  if (totals?.excludedPages) {
    caveats.push(totals.exclusionNote);
  }
  if (totals?.pagesAffectedNote) {
    caveats.push(totals.pagesAffectedNote);
  }
  if (!crawledPages) {
    caveats.push('No completed crawl is stored, so the page counts above come from module evidence alone.');
  }

  // Three levels, decided by how much of the audit actually ran — not by how
  // good the news is. A confident-sounding summary over two of six modules is
  // the failure this block exists to prevent.
  const ran = modules.length ? covered / modules.length : 0;
  const level = !covered ? 'none'
    : (ran >= 0.8 && !stale && !failed.length) ? 'high'
      : ran >= 0.5 ? 'partial' : 'low';

  return {
    level,
    modulesCovered: covered,
    modulesTotal: modules.length,
    notRun: neverRun.map((m) => ({ key: m.key, label: m.label })),
    failed: failed.map((m) => ({ key: m.key, label: m.label })),
    blocked: refused.map((m) => ({ key: m.key, label: m.label })),
    needsRerun: rerun.map((m) => ({ key: m.key, label: m.label })),
    crawledPages,
    lastEvidenceAt: lastAt,
    stale,
    sentence: covered
      ? `Based on ${covered} of ${modules.length} audits`
        + (crawledPages ? ` across ${plural(crawledPages, 'crawled page', 'crawled pages')}` : '')
        + '.'
      : 'Nothing has been measured for this site yet.',
    caveats: caveats.filter(Boolean),
  };
}

// ── The trend, over a comparison that was already built ──────────────────────
//
// insights/changes.js answers "what changed since last time" — carefully, with
// the trap that makes it worth keeping: a fix is only ever claimed for a page
// audited in BOTH runs, because a page that dropped out of the audit set has not
// been fixed, it has not been looked at. That module is complete, tested, and
// rendered by nothing.
//
// This reduces it to the one line an executive reads. It is kept apart from
// buildExecutiveSummary because buildChanges is the expensive layer — it walks
// every module's last two runs and was measured at 2.4s of a 3.7s response,
// which is why it was taken off the dashboard's path in the first place. The
// summary renders without it and it fills in when it lands.
// The score movement comes from the cards' own change chips when changes.js
// supplies them (`cardChanges`, Tech Audit included): the same like-for-like
// rules the cards apply, so the line can no longer say "Improving" beside a
// Hub & Spoke chip of ▼28 or count a "Not comparable" method change as a fall
// (OV-7). Fixes and new findings are counted for the site-quality modules
// only — a Competitor keyword or an AI Visibility answer is not a site issue —
// and not for a module whose chip says its two runs are not comparable.
const CONTEXT_KEYS = new Set(['competitor', 'ai_visibility_lite', 'ai_visibility']);

function summariseTrend(changes) {
  const chips = Array.isArray(changes?.cardChanges) ? changes.cardChanges : null;
  const notComparable = new Set((chips || []).filter((c) => !c.direction).map((c) => c.moduleKey));
  const compared = (changes?.modules || []).filter((m) => m.state === 'compared'
    && !CONTEXT_KEYS.has(m.moduleKey) && !notComparable.has(m.moduleKey));
  const chipMoves = (chips || []).filter((c) => ['up', 'down', 'same'].includes(c.direction));

  if (!compared.length && !chipMoves.length) {
    const firstRun = (changes?.modules || []).some((m) => m.state === 'first_run');
    return {
      state: firstRun ? 'first_run' : 'not_comparable',
      sentence: firstRun
        ? 'This is the first stored audit, so there is nothing to compare it against yet. '
          + 'The next one will show what moved.'
        : 'No two runs cover enough of the same pages to say what changed.',
      basis: 'insights/changes.js — a fix is only claimed for a page audited in both runs.',
    };
  }

  const fixed = compared.reduce((sum, m) => sum + (m.fixed?.length || 0), 0);
  const appeared = compared.reduce((sum, m) => sum + (m.appeared?.length || 0), 0);
  const notRechecked = compared.reduce((sum, m) => sum + (m.notRechecked?.length || 0), 0);

  // Score movement across the modules that scored in both runs. Reported as a
  // count of directions, not as an average of deltas: the six scores are on six
  // different scales (the dashboard's own caption says so), so a mean of their
  // movements would be a number about nothing.
  const moves = chips
    ? chipMoves.map((c) => ({ delta: c.direction === 'up' ? Math.max(1, c.delta || 1) : c.direction === 'down' ? Math.min(-1, c.delta || -1) : 0 }))
    : compared.map((m) => m.score).filter((s) => s && s.delta !== null);
  const up = moves.filter((s) => s.delta > 0);
  const down = moves.filter((s) => s.delta < 0);

  const direction = (() => {
    // With the cards' chips, their direction leads: the line must not
    // contradict the arrows beside it. Findings break a tie.
    if (chips) {
      if (down.length > up.length) return 'worse';
      if (up.length > down.length) return 'better';
      if (up.length && down.length) return 'flat';
    }
    if (appeared > fixed) return 'worse';
    if (fixed > appeared) return 'better';
    if (down.length > up.length) return 'worse';
    if (up.length > down.length) return 'better';
    return 'flat';
  })();

  const parts = [];
  if (fixed || appeared) {
    parts.push(
      `${plural(fixed, 'issue', 'issues')} resolved and ${plural(appeared, 'new one', 'new ones')} `
      + 'appeared since the previous audit',
    );
  }
  if (up.length || down.length) {
    parts.push(
      `${up.length} module score${up.length === 1 ? '' : 's'} up, `
      + `${down.length} down`,
    );
  }
  if (!parts.length) parts.push('Nothing measurable moved since the previous audit');

  return {
    state: 'compared',
    direction,
    fixed,
    appeared,
    scoresUp: up.length,
    scoresDown: down.length,
    modulesCompared: chips ? chipMoves.length : compared.length,
    sentence: `${parts.join('; ')}.`,
    // The caveat travels with the number, as it does in changes.js itself.
    caveat: notRechecked
      ? `${plural(notRechecked, 'page', 'pages')} audited last time were not audited this time, `
        + 'so nothing is claimed about them either way.'
      : null,
    basis: chips
      ? 'Score movement as each card shows it (like for like; a method or page-set change is not compared). '
        + 'Fixes counted page by page over the pages audited in both runs, site-quality modules only.'
      : 'Compared page by page over the pages audited in both runs.',
  };
}

/**
 * Compose the executive answer.
 *
 * Pure: everything it needs has already been read for the dashboard, so calling
 * it costs nothing beyond the composition and it can be tested without a
 * database. The trend is NOT included — see summariseTrend above.
 *
 * @param {object}  input
 * @param {object}  input.overview  buildOverview's result (modules + composite)
 * @param {object}  input.backlog   buildBacklog's result (actions + totals)
 * @returns {object}
 */
function buildExecutiveSummary({ overview, backlog }) {
  const modules = Array.isArray(overview?.modules) ? overview.modules : [];
  const totals = backlog?.totals || null;
  const actions = Array.isArray(backlog?.actions) ? backlog.actions : [];
  const composite = Number.isFinite(overview?.composite?.value) ? overview.composite.value : null;
  const scoredModules = overview?.composite?.scoredModules || 0;

  // "Has anything ever produced evidence", which is not "did anything score".
  // Hub and Spoke reports findings and has no rubric, so a project audited only
  // by it has evidence and no score — and calling that "not audited yet" would
  // be wrong in the direction that loses trust fastest.
  const everRun = modules.some((m) => m.status !== 'not_run' && m.status !== 'needs_setup');
  const lastAt = lastEvidenceAt(modules);
  // Refused modules leave the average, "Needs work" and the priorities (OV-8).
  const blocked = siteBlocked(modules, totals?.impact || null);
  const blockedKeys = new Set(blocked?.keys || []);
  const areas = buildAreas(modules, blockedKeys);
  // A re-crawl in flight: the Tech card has no score, and the fix list and the
  // error sizes come from the crawl before it (OV-9).
  const techInFlight = modules.some((m) => m.key === 'technical' && m.status === 'running')
    && Boolean(totals?.crawledAt);
  const fixable = actions.filter((a) => !blockedKeys.has(a.moduleKey));

  return {
    verdict: buildVerdict({ composite, totals, everRun, areas, blocked, techInFlight }),
    issues: buildIssues(totals),
    areas,
    market: buildMarket(modules),
    standing: {
      // Echoed, never recomputed. §6.2: the composite is the server's own mean of
      // the modules that scored, and a second arithmetic here would eventually
      // publish two different overall numbers for one project.
      score: composite,
      scoredModules,
      totalModules: overview?.composite?.totalModules ?? modules.length,
      status: overview?.composite?.status || 'insufficient_data',
      band: composite === null ? null
        : composite >= HEALTHY_AT ? 'good'
          : composite >= WATCH_AT ? 'fair' : 'poor',
      basis: composite === null
        ? 'No module has produced a score for this project yet.'
        : `Mean of the ${scoredModules} module${scoredModules === 1 ? '' : 's'} that scored. `
          + 'Each is on its own scale, so this is a summary, not a measurement of its own.',
    },
    leverage: buildLeverage(totals),
    priorities: buildPriorities(fixable, areas),
    confidence: buildConfidence({ modules, totals, lastAt, blocked, techInFlight }),
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  buildExecutiveSummary,
  summariseTrend,
  buildVerdict,
  buildLeverage,
  buildPriorities,
  buildConfidence,
  buildAreas,
  buildIssues,
  lastEvidenceAt,
  siteBlocked,
  HEALTHY_AT,
  WATCH_AT,
  STALE_AFTER_MS,
  TOP_N,
  QUALITY_KEYS,
  ACTION_TECH_POINTS,
  ACTION_CAP_SHARE,
  ACTION_MODULE_FLOOR,
};
