// ── One page-attributed index of everything the modules found ────────────────
//
// Six modules each store findings in their own shape, with their own idea of
// what a finding is attached to. The dashboard reads a count and a title from
// each and shows six independent cards. Everything needed to do better is
// already stored — this module reads it and puts it in one shape.
//
// Why attribution is the whole point: "28 pages have titles over 60 characters"
// is a statistic. "These 28 pages, and here is what each title should be" is
// work somebody can do. The crawl already records the second one and drops it at
// the dashboard boundary — crawl_run_findings.detail keeps only a title — while
// the per-instance list survives in crawl_run_finding_instances (migration
// 0023; previously crawl_runs.summary.findings). So nothing has to be
// re-crawled to recover it (PRD §32).
//
// Three attribution levels, never conflated:
//
//   per-instance  the source names a URL for every occurrence  (crawl)
//   per-page      one stored report per audited page           (the three page audits)
//   aggregate     a count with no page list                    (legacy runs)
//
// An aggregate-only item keeps `pageCount: null` rather than borrowing its
// instance count, because "we found 39 of these" and "we know which 39 pages"
// are different claims and only the second can be worked from.

const overview = require('../overview');
const moduleEvidence = require('../moduleEvidence');
const db = require('../../../services/db');
const { currentSeverity } = require('../../crawlScope/currentSeverity');
const { tierOf } = require('../../../checks/agentReadinessScore');

const MODULE_LABEL = new Map(overview.MODULES.map((m) => [m.key, m.label]));

// Modules whose evidence is derived from a crawl. A run older than the latest
// crawl describes a site inventory that has since been replaced, which is worth
// saying out loud rather than presenting as current.
const CRAWL_DEPENDENT = ['seo_geo', 'agent_readiness', 'hub_spoke'];

// How much of the crawled inventory a defect has to cover before it is a
// template problem rather than a page problem. Not a score — a classification,
// and every item carries the counts it was classified from so a reader can
// disagree with the threshold.
const TEMPLATE_SHARE = 0.6;
const SECTION_MIN_PAGES = 3;

function notConfigured() {
  return Object.assign(
    new Error('The finding index needs the database configured.'),
    { status: 503, code: 'not_configured' },
  );
}

/**
 * The stable identity of a rule, across pages and across runs.
 *
 * On-Page's site-level runner appended the audited URL to each ruleId
 * (`onpage-2:https://example.com`), so the same check on two pages produced two
 * rule ids and nothing aggregated. Per-page runs no longer do that, but stored
 * runs from before the change still exist, and a trend that silently breaks at a
 * refactor is worse than one that never existed.
 */
function normalizeRuleId(ruleId) {
  const id = String(ruleId || '').trim();
  const at = id.indexOf(':http');
  return at > 0 ? id.slice(0, at) : id;
}

/** A URL list stored as prose, or nothing. Never a partial guess. */
function urlsFromDetail(detail) {
  const text = String(detail || '');
  if (!/https?:\/\//.test(text)) return [];
  return text
    .split(/[,\s]+/)
    .map((part) => part.trim().replace(/[.,;]+$/, ''))
    .filter((part) => /^https?:\/\//.test(part));
}

/** How widely a defect is spread, given how much of the site was crawled. */
function scopeFor(pageCount, crawledCount) {
  if (pageCount === null || !Number.isFinite(Number(pageCount))) return null;
  if (crawledCount === null || !Number.isFinite(Number(crawledCount)) || Number(crawledCount) <= 0) return null;
  const pages = Number(pageCount);
  if (pages >= SECTION_MIN_PAGES && pages / Number(crawledCount) >= TEMPLATE_SHARE) return 'template';
  if (pages >= SECTION_MIN_PAGES) return 'section';
  return 'page';
}

function item(fields) {
  const pages = [...new Set((fields.pages || []).filter(Boolean))];
  const attributed = fields.attribution !== 'aggregate';
  // A crawl rule carries its true page count from SQL (overview
  // findingRuleTotalsForRun) beside a sample of its URLs, so the count is not
  // always the length of the list.
  const pageCount = !attributed ? null
    : Number.isFinite(fields.pageCount) ? Math.max(fields.pageCount, pages.length) : pages.length;
  return {
    // Whether this finding lowers a score (true), is listed without costing
    // anything (false), or that is unknown (null). The verdict calls only
    // costing errors "critical"; see overview.costingRulePages.
    costsPoints: typeof fields.costsPoints === 'boolean' ? fields.costsPoints : null,
    // For a crawl rule: the scored pages it costs points on (not every URL it
    // was found on — those include error pages and pages that refused us).
    costingPages: Array.isArray(fields.costingPages) ? fields.costingPages : null,
    key: `${fields.moduleKey}:${fields.ruleId}`,
    moduleKey: fields.moduleKey,
    moduleLabel: MODULE_LABEL.get(fields.moduleKey) || fields.moduleKey,
    ruleId: fields.ruleId,
    title: fields.title || fields.ruleId,
    severity: fields.severity || null,
    // The source module's own priority, where it has one. Nothing here derives a
    // priority from severity: an error on one page can matter less than a notice
    // on six hundred, and mapping one to the other would dress a guess as a
    // decision.
    priority: fields.priority || null,
    priorityBasis: fields.priority ? (fields.priorityBasis || null) : null,
    category: fields.category || null,
    pages: attributed ? pages : [],
    // Null, not the instance count: an unattributed finding does not know which
    // pages it is on, and pretending otherwise is what makes a backlog untrustable.
    // For a crawl rule: SCORED pages only. URLs that refused us, error pages and
    // redirects are not pages anyone can fix the finding on (OV-4).
    pageCount,
    // Where a crawl rule sits: 'scored' (on pages the score is the average of),
    // 'site' (site-wide, charged once) or 'unscored' (only on URLs we could not
    // score: error pages, redirects, files, refusals). Null for other modules.
    reach: fields.reach || null,
    // Every URL the rule was found on, scored or not (crawl rules only).
    urlCount: Number.isFinite(fields.urlCount) ? fields.urlCount : null,
    // A sample of the URLs we could not score, so an off-page item can be opened.
    unscoredUrls: Array.isArray(fields.unscoredUrls) ? fields.unscoredUrls : null,
    // Our own limit, not the client's defect: the crawler blocked or
    // rate-limited, URLs that only refused us, a crawl budget reached. Never a
    // fix and never critical (backlog lists them apart).
    ourLimit: Boolean(fields.ourLimit),
    // Occurrences, not pages. A page can skip a heading level three times; the
    // crawl records three instances and one page. These are different numbers and
    // neither substitutes for the other.
    instanceCount: Number.isFinite(Number(fields.instanceCount)) ? Number(fields.instanceCount) : null,
    attribution: fields.attribution,
    // True only where the source could not name every page it counted — which is
    // a property of how that module stored its evidence, not something inferable
    // from the numbers. Hub and Spoke reports 39 unclustered pages and lists 15 of
    // them in a capped prose string: 15 understates the problem, 39 overstates
    // what we can act on, so both travel and the UI says "15 of 39 named".
    // An adapter that walked every instance and took its URL sets this false —
    // there, instances exceeding pages is normal and means nothing is missing.
    pagesPartial: attributed && Boolean(fields.pagesPartial || pageCount > pages.length),
    // Off-page and site-wide items have no page spread to classify.
    scope: !attributed ? null
      : fields.scope !== undefined ? fields.scope : scopeFor(pageCount, fields.crawledCount),
    detectedValue: fields.detectedValue || null,
    recommendedValue: fields.recommendedValue || null,
    recommendation: fields.recommendation || null,
    detail: fields.detail || null,
    description: fields.description || null,
    sourceRunId: fields.sourceRunId || null,
    // WHICH table sourceRunId is a key into. recommendations.source_run_id has a
    // foreign key to project_module_runs, and the crawl's runs live in crawl_runs
    // — passing one where the other is expected violates the constraint and the
    // promote endpoint 500s. Every crawl-sourced item is affected, which is most
    // of a typical backlog, so the distinction is carried explicitly rather than
    // re-derived from the module key at each call site.
    sourceRunKind: fields.sourceRunKind || 'module',
    sourceRunAt: fields.sourceRunAt || null,
  };
}

// ── technical: the crawl's own per-instance findings ────────────────────────
//
// crawl_run_finding_instances (migration 0023) holds one row per occurrence,
// each naming a url, and each carrying the rule catalog's priority plus the
// value it measured and the value it wanted. All of it is already there;
// none of it reaches the card. (Findings used to live embedded in
// crawl_runs.summary.findings; overview.findingInstancesForRun falls back
// there itself for any run finalized before the migration shipped, so this
// adapter doesn't need to know which era a given run is from.)

// `meta`, when given, is told whether the costing figures are still being
// worked out (`costingPending`): read under the dashboard's own wait
// (overview.costingRules), so a crawl too large to add up in time leaves every
// crawl item's costsPoints unknown instead of holding /insights and
// /executive-summary for a minute while the browser gives up at thirty seconds.
// Severities that cost Site Health points (overview HEALTH_WEIGHTS: error 40,
// warning 10, notice 0). A notice is listed and costs nothing, so it is never
// "costs points", whatever the costing rows hold (OV-2).
const COSTING_SEVERITIES = new Set(['error', 'warning']);

// Our own limits, never the client's defect (OV-4, TA-4, XM-8): the crawler
// blocked or rate-limited, and a crawl budget reached first. Refused URLs are
// told apart by their counts below (every URL of the rule refused us).
const OUR_LIMIT_RULES = new Set(['crawl-blocked']);
const BUDGET_TEXT = /fitted within the crawl budget|reached its page budget|past the (crawl'?s )?page budget/i;

/** Per-rule totals from a run's instance list: the pre-0023 (and fallback) path. */
function totalsFromInstances(instances, costing) {
  const byRule = new Map();
  for (const inst of instances || []) {
    const ruleId = normalizeRuleId(inst.ruleId);
    if (!ruleId) continue;
    if (!byRule.has(ruleId)) byRule.set(ruleId, { ...inst, ruleId, instances: 0, urlSet: new Set(), refusedSet: new Set() });
    const bucket = byRule.get(ruleId);
    bucket.instances += 1;
    if (inst.url) bucket.urlSet.add(inst.url);
    if (inst.url && inst.crawlRefused === true) bucket.refusedSet.add(inst.url);
  }
  return [...byRule.values()].map(({ urlSet, refusedSet, ...row }) => {
    const cost = costing?.get(row.ruleId);
    const listed = cost?.urlsListed ? [...cost.pages] : null;
    return {
      ...row,
      urls: urlSet.size,
      refusedUrls: refusedSet.size,
      // Unknown without the costing rows (null), never guessed from every URL. A
      // crawl stored before 0023 has none at all (its findings live in the
      // summary), so it is unknown too rather than "on no scored page".
      scoredPages: costing && costing.size ? (cost && !cost.siteLevel ? cost.pageCount : 0) : null,
      siteScoped: cost?.siteLevel === 'site',
      scoredSample: listed || [],
      otherSample: [...urlSet],
    };
  });
}

// `meta`, when given, is told whether the costing figures are still being
// worked out (`costingPending`): read under the dashboard's own wait
// (overview.costingRules), so a crawl too large to add up in time leaves every
// crawl item's costsPoints unknown instead of holding /insights and
// /executive-summary for a minute while the browser gives up at thirty seconds.
// It is also given `impact`: how much Tech health page-level errors cost, for
// the verdict's "errors cost N points" (executive.js).
async function crawlAdapter(crawl, crawledCount, meta = null) {
  if (!crawl) return [];

  const [ruleTotals, costingAnswer, health] = await Promise.all([
    // Every rule with its true counts, totalled in SQL (OV-3): the instance
    // list stopped at 50,000 and whole rules fell off a large crawl. A failure
    // here falls back to that list rather than taking the fix list down.
    overview.findingRuleTotalsForRun(crawl.id).catch((error) => {
      console.error('[insights.findingIndex.ruleTotals]', error.message);
      return null;
    }),
    // The URL lists ride along only here: the fix list counts pages losing
    // visibility from them, and nothing else on the Overview reads them.
    overview.costingRules(crawl.id, { urls: true }),
    overview.crawlHealthWithin(crawl.id),
  ]);
  const costing = costingAnswer?.byRule || null;
  if (meta) {
    meta.costingPending = Boolean(costingAnswer?.pending);
    // Costing known, but the URL lists behind "pages losing visibility" are
    // not ready yet: the backlog leaves that count unknown rather than guess.
    meta.costingPagesPending = Boolean(costingAnswer?.urlsPending);
  }

  const rows = ruleTotals && ruleTotals.length
    ? ruleTotals
    : totalsFromInstances(await overview.findingInstancesForRun(crawl.id), costing);

  if (meta) {
    const scoredPages = Number(health?.htmlPages) || 0;
    const loss = health && !health.unavailable ? health.loss : null;
    meta.impact = {
      runId: crawl.id,
      crawledAt: crawl.finished_at || crawl.created_at || null,
      scoredPages: health && !health.unavailable ? scoredPages : null,
      // Points of Site Health lost to page-level errors: the score's own error
      // share (error_loss summed over pages ÷ scored pages), not a count of rules.
      errorPoints: loss && scoredPages ? (Number(loss.error_loss) || 0) / scoredPages : null,
      errorPages: loss ? Number(loss.error_pages) || 0 : null,
      // The crawler was blocked or rate-limited (a finding the client did not hide).
      crawlBlocked: rows.some((r) => OUR_LIMIT_RULES.has(normalizeRuleId(r.ruleId))),
    };
  }

  return rows.map((row) => {
    const ruleId = normalizeRuleId(row.ruleId);
    if (!ruleId) return null;
    // Today's catalog grade, like the score (currentSeverity.js), not the one
    // stored when the crawl was analysed (OV-2).
    const severity = currentSeverity(ruleId, row.severity);
    const cost = costing?.get(ruleId) || null;
    const scoredPages = Number.isFinite(row.scoredPages) ? row.scoredPages : null;
    const reach = scoredPages === null ? null
      : scoredPages > 0 ? 'scored'
        : (row.siteScoped || cost?.siteLevel === 'site') ? 'site' : 'unscored';
    const text = `${row.title || ''} ${typeof row.detail === 'string' ? row.detail : ''} ${row.description || ''}`;
    const ourLimit = OUR_LIMIT_RULES.has(ruleId)
      || BUDGET_TEXT.test(text)
      // Every URL it names refused our crawler: nothing was learned about them.
      || (reach !== 'scored' && row.refusedUrls > 0 && row.refusedUrls >= row.urls);
    const listed = cost?.urlsListed && cost.pages?.size ? [...cost.pages] : null;
    return item({
      moduleKey: 'technical',
      ruleId,
      // Costs points only when today's grade weighs anything AND the score's
      // own rows count it (on a scored page, or charged once for the site).
      costsPoints: !COSTING_SEVERITIES.has(severity) ? false
        : costing ? costing.has(ruleId) : undefined,
      // Listed only for the rules the backlog can count as errors
      // (overview.costingRules, `urlsListed`): pagesWithCostingErrors is the one
      // reader. Null otherwise, exactly as for a rule that costs nothing.
      costingPages: listed,
      title: row.title,
      severity,
      priority: row.priority,
      priorityBasis: 'the crawler rule catalog',
      category: row.category,
      // Scored pages only: the costing list where there is one, else a sample.
      // Unknown reach (no costing rows to tell scored pages apart): every URL,
      // as before.
      pages: reach === 'scored' ? (listed || row.scoredSample || [])
        : reach === null ? (row.otherSample || []) : [],
      pageCount: reach === null ? (Number.isFinite(row.urls) ? row.urls : undefined) : (scoredPages || 0),
      reach,
      urlCount: row.urls,
      unscoredUrls: reach === 'scored' ? null : (row.otherSample || []).slice(0, 50),
      ourLimit,
      scope: reach === 'site' || reach === 'unscored' ? null : undefined,
      instanceCount: row.instances,
      attribution: 'per-instance',
      crawledCount,
      detectedValue: row.detectedValue,
      recommendedValue: row.recommendedValue,
      recommendation: row.recommendation,
      detail: row.detail,
      description: row.description,
      sourceRunId: crawl.id,
      sourceRunKind: 'crawl',
      sourceRunAt: crawl.finished_at || null,
    });
  }).filter(Boolean);
}

// ── the three per-page audits ───────────────────────────────────────────────
//
// Complete attribution comes from the child rows, not from the run's rolled-up
// findings: the rollup caps its example list at 25 URLs, which is right for a
// card and wrong for a work queue.

// An Agent Readiness check stores every failure as `error`. Graded by what the
// check is worth instead (checks/agentReadinessScore.js tiers, AR-5): core
// access (AI bot rules, robots.txt, sitemap — 70 of the 100 points) is an
// error, the other checks any site can do today a warning, emerging standards
// a notice. Anything stored below error keeps its own grade.
const AGENT_TIER_SEVERITY = { core: 'error', now: 'warning', future: 'notice' };
function agentSeverity(ruleId, stored) {
  if (String(stored || '').toLowerCase() !== 'error') return stored || null;
  const id = String(ruleId || '').replace(/^agent-/, '');
  return AGENT_TIER_SEVERITY[tierOf(id)] || 'warning';
}

// The SEO & GEO checks whose failure caps a page's score (seoGeoChecks
// BLOCKER_GROUPS: noindex, no title, no H1, thin content…), as stored rule ids.
let blockerRuleIds = null;
function seoGeoBlockerRules() {
  if (!blockerRuleIds) {
    const { BLOCKER_GROUPS } = require('../../../checks/seoGeoChecks');
    blockerRuleIds = new Set(BLOCKER_GROUPS.flatMap((g) => g.ids.map((id) => `seogeo-${id}`)));
  }
  return blockerRuleIds;
}

const REFUSED_PAGE = /The site refused our requests(?: \(HTTP (\d{3})\))?/;

// `meta`, when given, is told how many pages were audited and scored, how many
// carry a blocking cap (SEO & GEO), and how many the site refused — what the
// verdict sizes "action needed" and "blocked" from (executive.js).
async function perPageAdapter(moduleKey, run, crawledCount, meta = null) {
  // With their findings: without them every SEO & GEO and Agent Readiness
  // item was silently missing from the fix list (OV-1).
  const pageRuns = await moduleEvidence.pageRunsForRun(run.id, { withFindings: true });

  if (meta && pageRuns.length) {
    const blockers = moduleKey === 'seo_geo' ? seoGeoBlockerRules() : null;
    let audited = 0;
    let capped = 0;
    let refused = 0;
    let refusedStatus = null;
    for (const page of pageRuns) {
      const refusal = REFUSED_PAGE.exec(String(page.error || ''));
      if (refusal) {
        refused += 1;
        if (!refusedStatus && refusal[1]) refusedStatus = Number(refusal[1]);
        continue;
      }
      if (page.status === 'failed' || !Number.isFinite(Number(page.score)) || page.score === null) continue;
      audited += 1;
      if (blockers && (Array.isArray(page.findings) ? page.findings : [])
        .some((f) => blockers.has(normalizeRuleId(f.ruleId)) && String(f.severity).toLowerCase() === 'error')) capped += 1;
    }
    Object.assign(meta, {
      auditedPages: audited,
      cappedPages: blockers ? capped : null,
      refusedPages: refused,
      refusedStatus,
    });
  }

  if (!pageRuns.length) {
    // A run stored before per-page reports existed. Its findings are real; their
    // page attribution is whatever the run itself recorded, and often nothing.
    return (Array.isArray(run.findings) ? run.findings : []).map((f) => {
      const pages = Array.isArray(f.pages) && f.pages.length
        ? f.pages
        : (run.target_url ? [run.target_url] : []);
      return item({
        moduleKey,
        ruleId: normalizeRuleId(f.ruleId),
        title: f.title,
        severity: f.severity,
        category: f.category,
        pages,
        instanceCount: Number(f.count) || 1,
        attribution: pages.length ? 'per-instance' : 'aggregate',
        crawledCount,
        recommendation: f.recommendation,
        detail: f.detail,
        sourceRunId: run.id,
        sourceRunAt: run.finished_at || run.created_at,
      });
    });
  }

  const byRule = new Map();
  for (const page of pageRuns) {
    if (page.status === 'failed') continue;  // audited nothing, so found nothing
    for (const f of (Array.isArray(page.findings) ? page.findings : [])) {
      const ruleId = normalizeRuleId(f.ruleId);
      if (!ruleId) continue;
      if (!byRule.has(ruleId)) byRule.set(ruleId, { first: f, urls: new Set(), instances: 0 });
      const bucket = byRule.get(ruleId);
      bucket.instances += Number(f.count) || 1;
      if (page.url) bucket.urls.add(page.url);
    }
  }

  return [...byRule.entries()].map(([ruleId, bucket]) => item({
    moduleKey,
    ruleId,
    // An informational Agent Readiness check (Web Bot Auth weighs 0) costs nothing.
    costsPoints: moduleKey === 'agent_readiness' && ruleId === 'agent-webbotauth' ? false : undefined,
    title: bucket.first.title,
    severity: moduleKey === 'agent_readiness'
      ? agentSeverity(ruleId, bucket.first.severity)
      : bucket.first.severity,
    category: bucket.first.category,
    pages: [...bucket.urls],
    instanceCount: bucket.instances,
    attribution: 'per-page',
    crawledCount,
    recommendation: bucket.first.recommendation,
    detail: bucket.first.detail,
    sourceRunId: run.id,
    sourceRunAt: run.finished_at || run.created_at,
  }));
}

// ── hub_spoke: some findings name pages, some name clusters ─────────────────

function hubSpokeAdapter(run, crawledCount) {
  return (Array.isArray(run.findings) ? run.findings : []).map((f) => {
    const pages = urlsFromDetail(f.detail);
    return item({
      moduleKey: 'hub_spoke',
      ruleId: normalizeRuleId(f.ruleId),
      title: f.title,
      severity: f.severity,
      category: f.category,
      pages,
      instanceCount: Number(f.count) || 1,
      // A finding whose detail lists cluster names rather than URLs is real and
      // unattributed. Both cases exist in this module and must not be merged.
      attribution: pages.length ? 'per-instance' : 'aggregate',
      // The URL list lives in a prose string that gets capped when stored, so
      // fewer named pages than counted means the rest are unrecoverable here —
      // not that they do not exist.
      pagesPartial: pages.length > 0 && (Number(f.count) || 0) > pages.length,
      crawledCount,
      recommendation: f.recommendation,
      detail: f.detail,
      sourceRunId: run.id,
      sourceRunAt: run.finished_at || run.created_at,
    });
  });
}

// ── competitor: keywords, not pages ─────────────────────────────────────────
//
// This module measures standing on search terms. Its findings do not belong in a
// page backlog and are never given synthetic page attribution — they go in their
// own bucket, where a correlation rule can later match them to the page that
// ranks for them.

const KEYWORD_PATTERNS = {
  // "dental crown (vol 301000, www.aspendental.com at #3)"
  'competitor-missing-keywords': /^(.+?)\s+\(vol\s+([\d,]+),\s*(.+?)\s+at\s+#(\d+)\)$/,
  // "dental implants (#14 vs www.aspendental.com #7)"
  'competitor-striking-distance': /^(.+?)\s+\(#(\d+)\s+vs\s+(.+?)\s+#(\d+)\)$/,
};

/**
 * The keywords, and how many of them survived storage.
 *
 * The module reports a count and lists the terms in a detail string that gets
 * capped, so parsing recovers a prefix of them — 17 of 29 on the live project.
 * Returning only the 17 would quietly shrink a keyword gap; returning 29 would
 * claim terms we cannot name. Both numbers are reported.
 */
function competitorKeywords(run) {
  const out = [];
  const recovery = {};

  for (const f of (Array.isArray(run.findings) ? run.findings : [])) {
    const ruleId = normalizeRuleId(f.ruleId);
    const pattern = KEYWORD_PATTERNS[ruleId];
    if (!pattern) continue;

    const before = out.length;
    for (const part of String(f.detail || '').split(';')) {
      const match = pattern.exec(part.trim());
      if (!match) continue;
      if (ruleId === 'competitor-missing-keywords') {
        out.push({
          kind: 'missing',
          keyword: match[1].trim(),
          volume: Number(match[2].replace(/,/g, '')) || null,
          competitor: match[3].trim(),
          competitorPosition: Number(match[4]) || null,
          ourPosition: null,
          sourceRunId: run.id,
        });
      } else {
        out.push({
          kind: 'striking_distance',
          keyword: match[1].trim(),
          volume: null,
          ourPosition: Number(match[2]) || null,
          competitor: match[3].trim(),
          competitorPosition: Number(match[4]) || null,
          sourceRunId: run.id,
        });
      }
    }

    recovery[ruleId] = {
      title: f.title,
      reported: Number(f.count) || 0,
      named: out.length - before,
    };
  }

  return { keywords: out, recovery };
}

/**
 * The full stored payload of one module's latest terminal run.
 *
 * Separate from the dashboard's read on purpose. `latestByModule` projects two
 * scalar fields out of the payload so that drawing six cards does not transfer
 * megabytes; anything needing the whole object asks for it explicitly, for the
 * one module that needs it.
 */
async function fullPayload(projectId, moduleKey) {
  try {
    const row = await db.maybeOne(
      `select payload from project_module_runs
        where project_id = $1 and module_key = $2
          and status in ('completed', 'insufficient_data')
        order by created_at desc
        limit 1`,
      [projectId, moduleKey]
    );
    return row?.payload || null;
  } catch (error) {
    throw new Error(`[findingIndex.fullPayload:${moduleKey}] ${error.message}`);
  }
}

// ── coverage: what was measured, and what was not ──────────────────────────

function coverageEntry(moduleKey, state, extra = {}) {
  return {
    moduleKey,
    moduleLabel: MODULE_LABEL.get(moduleKey) || moduleKey,
    state,
    reason: extra.reason || null,
    runId: extra.runId || null,
    runAt: extra.runAt || null,
    attribution: extra.attribution || null,
    stale: Boolean(extra.stale),
    itemCount: Number.isFinite(extra.itemCount) ? extra.itemCount : null,
  };
}

/**
 * @param {object} input
 * @param {object} input.access  from projectAccess.requireProject
 * @returns {Promise<object>} { items, keywords, coverage, crawl, structure, generatedAt }
 */
async function buildFindingIndex({ access }) {
  if (!db.isDatabaseConfigured()) throw notConfigured();

  const projectId = access.project.id;

  const [crawlRuns, evidenceByModule] = await Promise.all([
    overview.recentCrawlRuns(projectId),
    moduleEvidence.latestByModule(projectId),
  ]);

  const crawl = crawlRuns.find((r) => ['completed', 'stopped'].includes(r.status)) || null;
  const crawledAt = crawl ? (crawl.finished_at || crawl.created_at) : null;

  // The denominator for "how much of the site does this affect". Read from the
  // same helper the dashboard uses, so a share here and a page count there agree.
  const internalPages = crawl ? await overview.internalPageCount(crawl.id) : null;
  const crawledCount = internalPages === null || internalPages === undefined
    ? null
    : Number(internalPages);

  const items = [];
  const coverage = [];
  let keywords = [];
  let keywordRecovery = null;
  let structure = null;

  // The crawl's findings and the five modules' are read AT ONCE.
  //
  // This was a `for` loop that awaited each module in turn, so a project with
  // evidence from all six paid for six round trips end to end — and each
  // per-page module's read is itself a query against a hosted database, which is
  // ~240ms of latency before it returns anything. Nothing in here depends on
  // anything else in here: every branch reads one module's own stored run.
  //
  // The results are merged BELOW in MODULES order, not in completion order, so
  // `items` and `coverage` come out in exactly the sequence the serial version
  // produced. The backlog ranks by its own score, but coverage is read top to
  // bottom by a person, and a list that reordered itself per request would be
  // a different answer to the same question every time.
  const crawlMeta = { costingPending: false, costingPagesPending: false };
  const crawlWork = !crawl
    ? Promise.resolve(null)
    : crawlAdapter(crawl, crawledCount, crawlMeta).then((crawlItems) => ({ crawlItems }));

  const moduleWork = overview.MODULES
    .filter((module) => module.key !== 'technical')
    .map(async (module) => {

      const run = evidenceByModule.get(module.key)?.terminal || null;

      if (!run) {
        return {
          coverage: coverageEntry(module.key, 'never_run', {
            reason: `${module.label} has not been run against this project.`,
          }),
        };
      }

      const runAt = run.finished_at || run.created_at;

      if (run.status === 'failed') {
        return {
          coverage: coverageEntry(module.key, 'failed', {
            reason: run.error || 'The run failed without recording a reason.',
            runId: run.id,
            runAt,
          }),
        };
      }

      if (run.status === 'insufficient_data') {
        return {
          coverage: coverageEntry(module.key, 'insufficient_data', {
            reason: run.payload?.note || run.note
              || 'The module ran and found nothing it could measure.',
            runId: run.id,
            runAt,
          }),
        };
      }

      // A crawl-dependent module whose run predates the latest crawl describes an
      // inventory that has since been replaced.
      const stale = Boolean(
        CRAWL_DEPENDENT.includes(module.key)
        && crawledAt && runAt && String(runAt) < String(crawledAt),
      );

      let produced = [];
      let moduleStructure = null;
      let moduleKeywords = null;
      let moduleKeywordRecovery = null;
      let moduleImpact = null;
      if (moduleEvidence.PAGE_MODULE_KEYS.includes(module.key)) {
        moduleImpact = { runId: run.id, runAt };
        // A failed page check lowers that page's own score.
        produced = (await perPageAdapter(module.key, run, crawledCount, moduleImpact))
          .map((it) => (it.costsPoints === null ? { ...it, costsPoints: true } : it));
      } else if (module.key === 'hub_spoke') {
        // Page flags (orphan, thin, buried) are listed; cluster health does not read them.
        produced = hubSpokeAdapter(run, crawledCount)
          .map((it) => (it.costsPoints === null ? { ...it, costsPoints: false } : it));
        // latestByModule deliberately projects only `payload->>note` and
        // `payload->>reportRef` — the dashboard must not pull five 400KB payloads to
        // draw six cards. The structural facts the correlation rules need (clusters,
        // orphan counts, limitations) live in the full payload, so it is fetched
        // once, here, for the one module that has them.
        moduleStructure = await fullPayload(projectId, module.key);
        // Topics archived for this client leave the structure too, as they
        // left the run's findings above (archivedClusters.js).
        if (run.archivedClusterCount) {
          const archived = require('../archivedClusters');
          moduleStructure = archived.applyToPayload(moduleStructure, await archived.archivedSummary(projectId));
        }
      } else if (module.key === 'competitor') {
        const parsed = competitorKeywords(run);
        moduleKeywords = parsed.keywords;
        moduleKeywordRecovery = parsed.recovery;
      }

      return {
        produced,
        impact: moduleImpact ? [module.key, moduleImpact] : null,
        structure: moduleStructure,
        keywords: moduleKeywords,
        keywordRecovery: moduleKeywordRecovery,
        coverage: coverageEntry(module.key, 'measured', {
          runId: run.id,
          runAt,
          stale,
          reason: stale
            ? 'This ran before the latest crawl, so it describes an earlier inventory of the site.'
            : null,
          attribution: produced.length
            ? [...new Set(produced.map((p) => p.attribution))].join(' + ')
            : (module.key === 'competitor' ? 'keyword-level' : null),
          itemCount: module.key === 'competitor'
            ? (moduleKeywords ? moduleKeywords.length : 0)
            : produced.length,
        }),
      };
    });

  const [crawlResult, moduleResults] = await Promise.all([
    crawlWork,
    Promise.all(moduleWork),
  ]);

  // Merged in MODULES order — the crawl first, exactly where the serial version
  // put it.
  if (!crawl) {
    coverage.push(coverageEntry('technical', 'never_run', {
      reason: 'No completed crawl for this project yet. Every page-level audit depends on it.',
    }));
  } else {
    items.push(...crawlResult.crawlItems);
    coverage.push(coverageEntry('technical', 'measured', {
      runId: crawl.id,
      runAt: crawledAt,
      attribution: 'per-instance',
      itemCount: crawlResult.crawlItems.length,
    }));
  }

  // How much the findings cost, per quality module: what the verdict sizes
  // "Action needed" and "blocked" from (executive.js), not a count of rules.
  const impact = {};
  if (crawl && crawlMeta.impact) impact.technical = crawlMeta.impact;

  for (const result of moduleResults) {
    if (result.produced) items.push(...result.produced);
    if (result.impact) impact[result.impact[0]] = result.impact[1];
    if (result.structure) structure = result.structure;
    if (result.keywords) {
      keywords = result.keywords;
      keywordRecovery = result.keywordRecovery;
    }
    coverage.push(result.coverage);
  }

  return {
    items,
    keywords,
    // How many of the reported keywords could actually be named, per rule.
    keywordRecovery,
    coverage,
    crawl: crawl ? {
      runId: crawl.id,
      crawledAt,
      internalPages: crawledCount,
      urlCap: Number(crawl.options?.maxUrls) || null,
      capped: Boolean(
        crawledCount && crawl.options?.maxUrls
        && crawledCount >= Number(crawl.options.maxUrls),
      ),
      // Which of the crawl's findings cost points is still being worked out
      // (a crawl too large to add up within the dashboard's wait): its items'
      // costsPoints are unknown, and the summary says so (UX-054).
      healthPending: Boolean(crawlMeta.costingPending),
      // Costing is known but its URL lists are not ready yet (overview.costingRules
      // `urlsPending`): only the count of pages losing visibility waits on them.
      costingPagesPending: Boolean(crawlMeta.costingPagesPending),
    } : null,
    impact,
    structure,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  buildFindingIndex,
  normalizeRuleId,
  urlsFromDetail,
  scopeFor,
  competitorKeywords,
  hubSpokeAdapter,
  perPageAdapter,
  crawlAdapter,
  totalsFromInstances,
  agentSeverity,
  coverageEntry,
  CRAWL_DEPENDENT,
  TEMPLATE_SHARE,
  SECTION_MIN_PAGES,
};
