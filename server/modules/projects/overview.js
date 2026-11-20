// ── Project overview (backs the home dashboard, PRD §20.1) ──────────────────
// One read that answers: what does this project's audit profile look like right
// now, what has been running, and what needs attention?
//
// The rule this file is built around, and the reason it looks conservative:
// a module with no stored evidence for this project reports `not_run` — never a
// number. The PRD is explicit that missing data must not be coerced into a
// value (§16.11), that a new scoring methodology is out of scope (§6.2), and
// that a capability gap must be surfaced as structured state rather than
// silently substituted with something weaker (§30, closing paragraph). A
// dashboard that invents a 78 for a module that has never run is the exact
// failure those rules exist to prevent.
//
// What IS real today: the crawl (CrawlScope) writes durable, project-scoped
// evidence — runs, per-URL results and per-rule findings. That module reports
// live counts. The other five report `not_run` with the phase that connects
// them, which is honest and actionable rather than decorative.

const db = require('../../services/db');
const { SEVERITY_TABLE_JSON, currentSeverity } = require('../crawlScope/currentSeverity');
const moduleEvidence = require('./moduleEvidence');
const store = require('./store');
const hiddenChecks = require('./hiddenChecks');
// Cloudflare email-protection addresses: stored findings about them are left
// out of every read (crawlScope/cdnPaths.js).
const { CDN_MANAGED_FINDING_SQL, isCdnManagedFinding } = require('../crawlScope/cdnPaths');

// The six modules the audit profile covers (PRD §11.1 families + the design's
// six-axis profile). `evidenceSource` documents where a real reading will come
// from, so the card can say why it is empty.
const MODULES = [
  {
    key: 'technical',
    label: 'Tech Audit',
    family: 'technical',
    toolPath: '/crawl-scope',
    evidenceSource: 'crawl_runs + crawl_run_findings',
    live: true,
  },
  {
    key: 'hub_spoke',
    label: 'Hub and Spoke',
    family: 'technical',
    toolPath: '/content-architect',
    // Content Architect's pipeline, run over the pages the crawl already stored.
    // Nothing is re-fetched and no separate discovery step is needed: the crawl
    // found the sitemaps and decided what is internal and reachable.
    evidenceSource: 'contentArchitect analysis of crawl_run_results + crawl_run_links, via project_module_runs',
    live: true,
    runnable: true,
    dependsOn: 'a completed site crawl'
  },
  {
    key: 'competitor',
    label: 'Competitor Research',
    family: 'seo',
    toolPath: '/competitor-analysis',
    evidenceSource: 'project_module_runs (module_key = competitor)',
    // Connected in phase 3: runnable against the project's primary domain, and
    // its result is stored so this card reads evidence rather than nothing.
    live: true,
    runnable: true,
  },
  {
    key: 'seo_geo',
    label: 'SEO & GEO',
    family: 'geo',
    toolPath: '/seo-geo-audit',
    evidenceSource: 'project_module_runs (module_key = seo_geo)',
    // Connected in phase 3: runnable against the project's primary domain, and
    // its result is stored so this card reads evidence rather than nothing.
    live: true,
    runnable: true,
  },
  {
    // The API module (modules/aiVisibilityLite), which REPLACES the scraped one
    // on this dashboard.
    //
    // Both measure the same thing — whether an answer engine names this client —
    // and the honest reason only one gets a card is that a card is a claim about
    // what is worth looking at. The scraped module takes 10-35 minutes a run
    // because each capture drives a real browser; this one takes minutes, starts
    // itself when a project is created, and caps its own spend. For a dashboard
    // whose job is "what does this client's profile look like right now", the
    // fast one is the answer.
    //
    // The scraped module is untouched and still fully reachable: its own route
    // (/ai-visibility), its sidebar entry (client/src/toolsMeta.js) and every
    // existing bookmark. Its historical runs are still in project_module_runs
    // under `ai_visibility` and its own screen still reads them. What it no
    // longer has is a card here.
    key: 'ai_visibility_lite',
    label: 'AI Visibility',
    family: 'geo',
    toolPath: '/ai-visibility-lite',
    evidenceSource: 'project_module_runs (module_key = ai_visibility_lite) + aiv_lite_captures',
    // Measures the answer engines — what ChatGPT, Claude and Gemini say about
    // this client — rather than the client's own site. The only module whose
    // evidence is about somebody else's product.
    live: true,
    runnable: true,
    // Same key toolsMeta.js's sidebar entry uses, and the same TAGS dictionary
    // (see that file's header comment: one source of truth for both surfaces).
    // The scoring (named/rank/perception/cited) is new enough that "Beta" on
    // the card matters more here than on modules with years of production use.
    tag: 'beta',
  },
  {
    // The scraped module. STAYS IN THIS LIST, and does not get a card.
    //
    // `card: false` rather than deletion, and the difference is not cosmetic.
    // Several things read this registry by key and keep working only because the
    // entry exists: moduleDetail.js resolves /modules/:key/detail against it,
    // insights/findingIndex.js builds its module-label map from it, and — the
    // one that actually broke when this entry was removed —
    // components/aiVisibility/RunMeasurementButton.jsx polls the overview for
    // `key === 'ai_visibility'` to know whether a measurement is still running.
    // Without the entry that poll finds nothing, concludes the run has finished,
    // and reports success seconds after the button is pressed.
    //
    // So the entry stays and only the CARD goes, which is what was actually
    // wanted: one card for one question, showing the fast module.
    key: 'ai_visibility',
    label: 'AI Visibility (scraped)',
    family: 'geo',
    toolPath: '/ai-visibility',
    evidenceSource: 'project_module_runs (module_key = ai_visibility) + ai_visibility_captures',
    live: true,
    runnable: true,
    card: false,
  },
  {
    key: 'agent_readiness',
    label: 'Agent Readiness',
    family: 'agentic',
    toolPath: '/agent-readiness-audit',
    evidenceSource: 'project_module_runs (module_key = agent_readiness)',
    // Connected in phase 3: runnable against the project's primary domain, and
    // its result is stored so this card reads evidence rather than nothing.
    live: true,
    runnable: true,
  },
];

// PRD §10.5 maps CrawlScope's legacy `stopped` onto `cancelled` for display and
// adds `completed_with_errors`. The stored value is untouched (§30.7).
const RUN_STATUS_DISPLAY = {
  queued: 'queued',
  running: 'running',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
  stopped: 'cancelled',
};

const SEVERITY_RANK = { error: 0, warning: 1, notice: 2, info: 3 };

function displayRunStatus(run) {
  const base = RUN_STATUS_DISPLAY[run.status] || run.status;
  // A run that produced a usable inventory but had URL-level failures is
  // "completed with errors" (§10.5, AC-015). Derived from the stored summary
  // rather than re-labelling rows, so nothing historical is rewritten.
  if (base === 'completed' && Number(run.summary?.counts?.error) > 0) {
    return 'completed_with_errors';
  }
  return base;
}

// The only parts of a run's `summary` anything reads. Everything else in that
// column stays in the database.
//
// `summary` is where the crawler puts what it learned, and one of the things it
// puts there is the media library — every image, video and file it saw, with its
// dimensions. On the live Palo Alto run that is 170.7KB of a 171KB summary, and
// it was being read TWELVE TIMES per dashboard load (once per run in the
// history) to draw a card that shows a status, a date and three counts. The
// media library had a panel on the crawl report once; the panel is gone and the
// column went on being fetched.
//
// `findings` is kept even though it is usually absent, because for a run
// finalized before migration 0023 it is the only place its findings exist —
// siteHealth falls back to it, and dropping it would silently withhold the score
// on historical runs rather than fail loudly.
const SUMMARY_KEYS = ['counts', 'findings', 'robotsStatus', 'resultCount', 'elapsed'];

/** The crawl runs for this project, newest first. */
async function recentCrawlRuns(projectId, limit = 12) {
  let data;
  try {
    data = await db.rows(
      `select id, status, error, trigger, created_at, started_at, finished_at,
              progress, heartbeat_at, options,
              ${SUMMARY_KEYS.map((k) => `summary->'${k}' as "summary_${k}"`).join(', ')}
         from crawl_runs
        where project_id = $1
        order by created_at desc
        limit $2`,
      [projectId, limit]
    );
  } catch (error) {
    throw new Error(`[projects.overview.recentCrawlRuns] ${error.message}`);
  }

  // Rebuilt into the shape every caller already expects. Postgres can project
  // the keys out of the JSON but cannot hand them back nested, so the run rows
  // carry `summary` exactly as before — with only these keys in it.
  return data.map((row) => {
    const summary = {};
    let present = false;
    for (const k of SUMMARY_KEYS) {
      const v = row[`summary_${k}`];
      delete row[`summary_${k}`];
      if (v !== null && v !== undefined) { summary[k] = v; present = true; }
    }
    // A run with no summary at all keeps a null one, not an empty object: the
    // callers test `run.summary?.counts`, and both read the same, but `{}` would
    // claim the crawl stored a summary when it stored nothing.
    return { ...row, summary: present ? summary : null };
  });
}

/**
 * HTML pages in one crawl.
 *
 * The denominator the crawl report's health score divides by. Separate from
 * internalPageCount, which counts internal pages: on the live project those are
 * 85 and 50 respectively, and using the wrong one would put a different health
 * score on the card than on the report.
 */
async function internalHtmlPageCount(runId) {
  try {
    // Internal only. The crawler also fetches the external pages it links out to
    // — 35 of 85 HTML results on the live project — and those can never carry a
    // finding, because every check in analyzer.js runs over internalResults. So
    // leaving them in the denominator fed the score 35 free passes: Site Health
    // read 82 where the site the client actually owns scores 69.
    //
    // Not showing an error on somebody else's page and then counting that page
    // as clean are the same mistake pointing in two directions.
    // Pages that refused the crawler (bot protection, rate limiting) were not
    // audited, so they are not pages the score can describe either way.
    // v5: 2xx pages that were audited. A redirect stub or an error page is not
    // a page of content, and a URL only status-checked past the page budget
    // (`probe`) was never read (client crawlHelpers.js#isScoredPage).
    //
    // Counted by the same statement as healthAffectedPages (SCORED_PAGES_CTE,
    // crawlHealthAggregates below), so a finished crawl reads its results once.
    return (await crawlHealthAggregates(runId)).htmlPages;
  } catch (error) {
    console.error('[projects.overview.internalHtmlPageCount]', error.message);
    return null;
  }
}

// What each caller of findingInstancesForRun actually reads.
//
// Everything else a stored instance carries — targetUrl, rootCauseGroupId,
// reviewStatus, detection, scope, statusCode, evidenceKey — is read by nobody,
// and was crossing the wire 1,590 times per dashboard load to be dropped on
// arrival.
//
// The insight layer's crawlAdapter groups by rule and describes each one from
// its first instance, so it needs the catalog text as well. siteHealth() does
// not read instances at all any more: its distinct-page counts come from
// healthAffectedPages(), a three-row aggregate, instead of a second projection
// of this table (a two-field "light" shape used to exist just for it).
const INSTANCE_KEYS = [
  'ruleId', 'url', 'title', 'severity', 'priority', 'category',
  'detectedValue', 'recommendedValue', 'recommendation', 'detail', 'description',
];
// `->`, not `->>`. The text operator stringifies whatever it projects, and a
// stored instance's detectedValue is a NUMBER on 286 of this run's 1,000 rows —
// a page's title length, a byte count. `->>` hands those back as "1342", which
// every consumer then renders as a string that happens to look right and
// compares as one that does not. `->` returns the JSON value with its type
// intact; the two were diffed key-by-key over 1,000 rows to confirm it.
// The keys are the constants above, never anything from a request, and the
// quoted alias is what keeps the camelCase spelling the callers read.
const selectFor = (keys) => keys.map((k) => `data->'${k}' as "${k}"`).join(', ');
const INSTANCE_SELECT = selectFor(INSTANCE_KEYS);

// One terminal run's instances, kept for a minute.
//
// The dashboard reads this set TWICE per load — once in buildOverview for the
// site health score, once inside the insight layer's finding index — from two
// separate requests that cannot share a promise. It is also re-read every 8
// seconds while a crawl is running, by a poll that is refreshing a DIFFERENT
// run's numbers: the instances belong to the last COMPLETED crawl, which by
// definition is not the one still going.
//
// Only terminal runs are cached, and rows for a terminal run do not change —
// they are chunk-inserted once when the crawl finalizes. The minute is not for
// correctness, then, but to bound the memory of a process that would otherwise
// hold every run it had ever been asked about.
const INSTANCE_TTL_MS = 60_000;
const instanceCache = new Map();   // runId -> { at, rows }

function cachedInstances(key) {
  const hit = instanceCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > INSTANCE_TTL_MS) {
    instanceCache.delete(key);
    return null;
  }
  return hit.rows;
}

function cacheInstances(key, rows) {
  // Bounded: a workspace with many projects would otherwise accumulate one
  // finding set per crawl for as long as the process lives.
  if (instanceCache.size >= 12) {
    const oldest = [...instanceCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) instanceCache.delete(oldest[0]);
  }
  instanceCache.set(key, { at: Date.now(), rows });
}

/**
 * Per-occurrence findings for one run — crawl_run_finding_instances
 * (migration 0023), projected to the keys its callers read (INSTANCE_KEYS).
 *
 * A run finalized before 0023 shipped has no rows here — its findings are
 * still sitting in the old location, crawl_runs.summary.findings — so this
 * falls back there rather than reporting a false "no errors" for every run
 * that predates the migration.
 *
 * The project's hidden checks (hiddenChecks.js) are left out. They are read
 * fresh on every call, after the cache, so hiding a check takes effect on the
 * next request rather than when the cached rows expire.
 *
 * @param {string}  runId
 * @param {object} [opts]
 * @param {boolean} [opts.cache=true]  read and write the terminal-run cache
 */
async function findingInstancesForRun(runId, opts = {}) {
  const [rows, hidden] = await Promise.all([
    allFindingInstancesForRun(runId, opts),
    hiddenChecks.hiddenRulesForRun(runId).catch((error) => {
      throw new Error(`[projects.overview.findingInstancesForRun] ${error.message}`);
    }),
  ]);
  // Nor findings about Cloudflare email-protection addresses (cdnPaths.js, TA-1).
  const kept = rows.some(isCdnManagedFinding) ? rows.filter((f) => !isCdnManagedFinding(f)) : rows;
  return hiddenChecks.excludeHidden(kept, hidden);
}

/** findingInstancesForRun, hidden checks included. */
async function allFindingInstancesForRun(runId, { cache = true } = {}) {
  const select = INSTANCE_SELECT;
  const cacheKey = String(runId);
  if (cache) {
    const hit = cachedInstances(cacheKey);
    if (hit) return hit;
  }
  // PostgREST applies its own `max-rows` ceiling (1,000 on Supabase) and
  // silently returns a SHORT page when asked for more. So "fewer rows than I
  // asked for" does NOT mean "no rows left" — with PAGE above the ceiling it is
  // the normal case on every page, and breaking on it ended this loop after
  // one. A 1,694-finding run served 1,000 findings; the report's own
  // completeness line was the only thing that noticed.
  //
  // The old loop walked the pages one after another and stopped on an empty
  // one, so a run cost (rows / 1,000) + 1 SEQUENTIAL round trips — and against a
  // hosted database every one of those is ~240ms of pure latency, whatever it
  // returns. The first page is asked for an exact count instead, which says how
  // many pages exist, so the rest are fetched AT ONCE and the trailing empty
  // probe is not needed at all. A 10,000-finding run goes from eleven round
  // trips in series to one, then nine in parallel.
  //
  // The pages start AT an id rather than after an OFFSET. The count used to
  // ride on page 0 as count(*) over (), which built every row's projection
  // before page 0 could come back (0028 measured that spilling 19 MB to
  // disk), and each OFFSET page then re-walked every row before it. Now one
  // index-only pass over (run_id, id) returns the count and each page's first
  // id, and a page is `id >= start and id < next start`: the same rows in the
  // same order, found by seeking.
  const PAGE = 1_000;
  const CAP = 50_000;

  const read = async (sql, params) => {
    try {
      return await db.rows(sql, params);
    } catch (error) {
      throw new Error(`[projects.overview.findingInstancesForRun] ${error.message}`);
    }
  };

  const starts = await read(
    `select id, n from (
       select id, row_number() over (order by id) as n
         from crawl_run_finding_instances
        where run_id = $1
     ) s
      where (n - 1) % $2 = 0 and n <= $3
      order by id asc`,
    [runId, PAGE, CAP]
  );

  const pages = await Promise.all(starts.map((start, i) => {
    const following = starts[i + 1];
    return following
      ? read(
        `select ${select}
           from crawl_run_finding_instances
          where run_id = $1 and id >= $2 and id < $3
          order by id asc`,
        [runId, start.id, following.id]
      )
      // The last page has no next start; it ends at PAGE rows or the cap.
      : read(
        `select ${select}
           from crawl_run_finding_instances
          where run_id = $1 and id >= $2
          order by id asc
          limit $3`,
        [runId, start.id, Math.min(PAGE, CAP - (Number(start.n) - 1))]
      );
  }));
  const all = [];
  for (const page of pages) all.push(...page);

  if (all.length) {
    if (cache) cacheInstances(cacheKey, all);
    return all;
  }

  let run;
  try {
    run = await db.maybeOne(`select summary from crawl_runs where id = $1`, [runId]);
  } catch (error) {
    throw new Error(`[projects.overview.findingInstancesForRun] ${error.message}`);
  }
  // The pre-0023 fallback returns whole stored findings rather than the
  // projected keys: narrowing an already-fetched array would only throw away
  // fields a caller may still want.
  const stored = Array.isArray(run?.summary?.findings) ? run.summary.findings : [];
  if (cache) cacheInstances(cacheKey, stored);
  return stored;
}

/**
 * One row per rule for a run, totalled where the data lives: what the fix list
 * is built from (insights/findingIndex.js crawlAdapter).
 *
 * The list used to be built from findingInstancesForRun, which stops at 50,000
 * instances, so on a large crawl whole rules vanished: Eventgroove's fix list
 * read "5 audited pages" beside a card counting 3,759, because the 3,658-page
 * broken-links rule sat past the cap. Every rule is here with its true counts:
 *
 *   instances     occurrences
 *   urls          distinct URLs it was found on (any kind)
 *   scoredPages   distinct SCORED pages it is on (page/template scope, not
 *                 dismissed) — the same filter as the score (computeCrawlHealth)
 *   refusedUrls   distinct URLs that refused our crawler (crawlRefused)
 *   siteScoped    whether any instance is site-scoped rather than on a page
 *   scoredSample  up to `sample` of those scored pages, and otherSample up to
 *                 `sample` of the rest, for a reader to open
 *
 * plus the rule's catalog text from its first instance (INSTANCE_KEYS) and the
 * severity stored on it (`severity`; callers regrade with currentSeverity).
 * Hidden checks are left out, read fresh after the cache as in
 * findingInstancesForRun. An empty array for a run stored before 0023 (no
 * instance rows): the caller falls back to findingInstancesForRun.
 *
 * A finished run's totals are kept while its fingerprint (crawlRunFingerprint:
 * instances, reviews, hidden checks) is unchanged, and concurrent callers share
 * one statement, as the crawl-health aggregates do: it reads the same rows.
 */
const ruleTotalsCache = new Map();   // runId -> { key, at, promise }

async function findingRuleTotalsForRun(runId, { sample = 500, cache = true } = {}) {
  const id = String(runId);
  let rows = null;
  const fingerprint = cache ? await crawlRunFingerprint(id).catch(() => null) : null;
  if (fingerprint?.terminal) {
    let entry = ruleTotalsCache.get(id);
    if (!entry || entry.key !== fingerprint.key) {
      entry = { key: fingerprint.key, at: Date.now(), promise: null };
      const mine = entry;
      entry.promise = computeRuleTotals(id, sample).catch((error) => {
        if (ruleTotalsCache.get(id) === mine) ruleTotalsCache.delete(id);
        throw error;
      });
      if (!ruleTotalsCache.has(id) && ruleTotalsCache.size >= CRAWL_HEALTH_MAX_RUNS) {
        const oldest = [...ruleTotalsCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) ruleTotalsCache.delete(oldest[0]);
      }
      ruleTotalsCache.set(id, entry);
    }
    entry.at = Date.now();
    rows = await entry.promise;
  } else {
    rows = await computeRuleTotals(id, sample);
  }
  const hidden = await hiddenChecks.hiddenRulesForRun(id).catch((error) => {
    throw new Error(`[projects.overview.findingRuleTotalsForRun] ${error.message}`);
  });
  return hiddenChecks.excludeHidden(rows, hidden);
}

/** findingRuleTotalsForRun's statement, uncached. */
async function computeRuleTotals(runId, sample) {
  let rows;
  try {
    rows = await db.boundedRead(CRAWL_HEALTH_STATEMENT_MS, (t) => t.rows(
        `with ${SCORED_PAGES_CTE},
         scored_urls as materialized (
           select distinct url from scored
         ),
         inst as materialized (
           select f.id,
                  coalesce(f.data->>'ruleId', '?') as rule,
                  f.data->>'url' as url,
                  coalesce(f.data->>'scope', 'page') = any($2) as page_scoped,
                  coalesce(f.data->>'scope', 'page') = any($2)
                    and coalesce(v.review_status, '') <> all($3) as counted,
                  coalesce(f.data->>'crawlRefused', 'false') = 'true' as refused
             from crawl_run_finding_instances f
             left join crawl_finding_reviews v
               on v.run_id = f.run_id and v.finding_id = f.finding_id
            where f.run_id = $1
              -- Not a Cloudflare email link (cdnPaths.js, TA-1).
              and not ${CDN_MANAGED_FINDING_SQL('f.data')}
         ),
         per_rule as (
           select i.rule,
                  min(i.id) as first_id,
                  count(*)::int as instances,
                  count(distinct i.url)::int as urls,
                  (count(distinct i.url) filter (where i.counted and s.url is not null))::int as scored_pages,
                  (count(distinct i.url) filter (where i.refused))::int as refused_urls,
                  bool_or(not i.page_scoped) as site_scoped,
                  (array_agg(distinct i.url) filter (where i.counted and s.url is not null))[1:$4] as scored_sample,
                  (array_agg(distinct i.url) filter (where i.url is not null and not (i.counted and s.url is not null)))[1:$4] as other_sample
             from inst i
             left join scored_urls s on s.url = i.url
            group by i.rule
         )
         select p.rule, p.instances, p.urls, p.scored_pages, p.refused_urls, p.site_scoped,
                p.scored_sample, p.other_sample, ${INSTANCE_SELECT}
           from per_rule p
           join crawl_run_finding_instances f on f.id = p.first_id
          order by p.rule`,
        [runId, [...PAGE_LEVEL_SCOPES], DISMISSED_REVIEW_STATUSES, sample],
    ));
  } catch (error) {
    throw new Error(`[projects.overview.findingRuleTotalsForRun] ${error.message}`);
  }
  return (rows || []).map((r) => ({
    ...r,
    ruleId: r.rule,
    instances: Number(r.instances) || 0,
    urls: Number(r.urls) || 0,
    scoredPages: Number(r.scored_pages) || 0,
    refusedUrls: Number(r.refused_urls) || 0,
    siteScoped: r.site_scoped === true,
    scoredSample: Array.isArray(r.scored_sample) ? r.scored_sample : [],
    otherSample: Array.isArray(r.other_sample) ? r.other_sample : [],
  }));
}

/**
 * Per-rule findings for one run — the rollup crawl_run_findings already holds —
 * without the project's hidden checks (hiddenChecks.js).
 *
 * The hidden rules' own rows ride along on the returned array as `hiddenRows`
 * (not enumerable, so a spread or a JSON body never carries them): technicalCard
 * takes their findings out of the run's summary counts with them.
 */
async function findingsForRun(runId) {
  try {
    const rows = await db.rows(
      `select rule_id, severity, severity as stored_severity, category, count, detail,
              rule_id = any(${hiddenChecks.HIDDEN_RULES_FOR_RUN('$1')}) as hidden
         from crawl_run_findings
        where run_id = $1
        order by count desc
        limit 200`,
      [runId]
    );
    // Graded by today's catalog, like the score (currentSeverity.js).
    const graded = rows.map(({ hidden, ...row }) => ({ ...row, severity: currentSeverity(row.rule_id, row.severity), hidden: Boolean(hidden) }));
    const visible = graded.filter((r) => !r.hidden).map(({ hidden, ...row }) => row);
    Object.defineProperty(visible, 'hiddenRows', {
      value: graded.filter((r) => r.hidden).map(({ hidden, ...row }) => row),
      enumerable: false,
    });
    return visible;
  } catch (error) {
    throw new Error(`[projects.overview.findingsForRun] ${error.message}`);
  }
}

/**
 * How many of a run's stored results are pages of the site, as opposed to
 * external URLs the crawler only status-checked.
 *
 * `summary.resultCount` counts both, which made the card read "86 URLs crawled"
 * for a run capped at 50 pages — the 36 extra were outbound link checks, which
 * are governed by maxExternalUrls, not by maxUrlsPerCrawl. Reporting the total
 * against a cap that only applies to one part of it invites exactly the wrong
 * conclusion ("the cap isn't working"), so the two are counted separately.
 *
 * Returns null if the count can't be taken, and the caller falls back to the
 * summary total rather than showing a confident wrong number.
 */
// Finding scopes that describe pages (see siteHealth) and the review statuses
// that take a finding out of the score. Mirrors client crawlHelpers.js.
const PAGE_LEVEL_SCOPES = new Set(['page', 'template']);
const DISMISSED_REVIEW_STATUSES = ['False positive', 'Resolved'];

/**
 * Distinct internal HTML pages carrying at least one counted finding, per
 * severity — the numerator of siteHealth, computed where the data lives.
 *
 * Counted exactly the way the crawl report counts them: page- and
 * template-scoped findings, on pages that are part of the denominator (internal
 * text/html results that did not refuse the crawler), not dismissed by a
 * reviewer. Three rows come back instead
 * of every finding instance crossing the wire to be reduced to three numbers.
 *
 * Returns null when the run stored no instances at all (a crawl from before
 * migration 0023), so siteHealth can fall back to the summary or withhold.
 */
async function healthAffectedPages(runId) {
  try {
    return affectedFrom(await crawlHealthAggregates(runId));
  } catch (error) {
    console.error('[projects.overview.healthAffectedPages]', error.message);
    return null;
  }
}

/** healthAffectedPages' shape, from the aggregates. Null when the run stored no instances. */
function affectedFrom(agg) {
  if (!agg?.hasInstances) return null;
  const row = agg.loss;
  return {
    error: Number(row?.error_pages) || 0,
    warning: Number(row?.warning_pages) || 0,
    notice: Number(row?.notice_pages) || 0,
    siteRules: siteRulesFrom(agg.siteRuleRows),
    // Summed over pages; siteHealth divides by the page count.
    lossTotals: {
      error: Number(row?.error_loss) || 0,
      warning: Number(row?.warning_loss) || 0,
      notice: Number(row?.notice_loss) || 0,
    },
    ...(pagesFoundFrom(agg) ? { found: pagesFoundFrom(agg) } : {}),
  };
}

/**
 * The HTML pages the crawl found inside its budget, and how many of them
 * refused our crawler: what "X of Y HTML pages scored" divides by (TA-5).
 * Images, fonts, CSS/JS, PDFs, redirects and probes past the budget are not
 * pages, so Centered Health's "10 of 83 crawled pages" is "10 of 10". Null
 * when the aggregates predate the count.
 */
function pagesFoundFrom(agg) {
  if (!agg || !Number.isFinite(Number(agg.htmlFound)) || agg.htmlFound === null) return null;
  return { html: Number(agg.htmlFound) || 0, refused: Number(agg.refusedPages) || 0 };
}

// ── The crawl-health aggregates, read once per finished crawl ───────────────
//
// Site Health's numerator (healthAffectedPages), its denominator
// (internalHtmlPageCount), the v7 site-level rules and the rules that cost
// points (costingRulePages) all ask the same question of the same rows: which
// finding instances sit on a SCORED page. They used to ask it four times per
// request, each joining every instance to crawl_run_results and testing seven
// fields of the result's JSON per INSTANCE — so a result's whole stored data was
// read once for every finding on it. IDFC's crawl (11,205 results, 68,865
// instances) never answered inside 90 seconds, and one Overview visit asked it
// again from /overview, /insights, /executive-summary and the previous crawl's
// trend arrow.
//
// Now: one statement. The scored pages are found once (each result's JSON read
// once, by jsonb_to_record), the instances are reduced once, and every figure
// is aggregated off those two sets. Same filters, same grouping, same numbers —
// siteHealthDb.test.js runs the old statements beside it on one fixture.
//
// The results are kept per finished run. A finished crawl's rows do not move,
// with two exceptions that the cache key covers: a reviewer marking a finding
// False positive or Resolved (crawl_finding_reviews), and PageSpeed findings
// added after the crawl (crawl_run_finding_instances rows replaced). The key is
// the run's status and finish time, its instance count and newest instance id,
// and its review count and newest review time — one small indexed read, so a
// review change is reflected on the very next request, in any process.
//
// Concurrent callers share one computation (the cache holds the promise), and
// the statement runs under a statement_timeout (db.boundedRead), so a crawl
// too large to aggregate costs one bounded query, not one per visitor.
const TERMINAL_CRAWL_STATUSES = new Set(['completed', 'stopped', 'failed']);
// How long a dashboard request waits for the aggregates before showing the Tech
// Audit card as "still being worked out" (the computation carries on and fills
// the cache for the next visit).
const CRAWL_HEALTH_WAIT_MS = Number(process.env.CRAWL_HEALTH_WAIT_MS) || 15_000;
// The bound on the statement itself.
const CRAWL_HEALTH_STATEMENT_MS = Number(process.env.CRAWL_HEALTH_STATEMENT_TIMEOUT_MS) || 60_000;
// After the statement times out, the run is not tried again for this long:
// every visitor re-running a statement known to time out is the pile-up this
// exists to stop.
const CRAWL_HEALTH_RETRY_MS = 2 * 60_000;
const CRAWL_HEALTH_MAX_RUNS = 16;
const crawlHealthCache = new Map();   // runId -> { key, at, promise, failedAt, error }

// Every result that is a scored page: internal, HTML, 2xx, audited (not a
// probe, not a refusal, not an unrendered shell, not a JavaScript redirect).
// The same predicates the old per-instance join applied; jsonb_to_record reads
// the five JSON fields in one pass where five ->> reads detoasted the stored
// data five times. Its text columns hold exactly what ->> returns (a JSON
// string unquoted, true as 'true', absent as null). The object guard keeps a
// malformed row out rather than failing the statement, as ->> did.
const SCORED_PAGES_CTE = `scored as materialized (
         select r.url
           from crawl_run_results r
          cross join lateral jsonb_to_record(
                  case when jsonb_typeof(r.data) = 'object' then r.data end
                ) as d(scope text, "crawlRefused" text, probe text, "unrenderedShell" text, "javascriptRedirectUrl" text)
          where r.run_id = $1
            and r.content_type ilike '%text/html%'
            and (r.status is null or r.status between 200 and 299)
            and d.scope = 'Internal'
            and coalesce(d."crawlRefused", 'false') <> 'true'
            and coalesce(d.probe, 'false') <> 'true'
            and coalesce(d."unrenderedShell", 'false') <> 'true'
            -- A page that redirects with JavaScript is a redirect, not a page.
            and coalesce(d."javascriptRedirectUrl", '') = ''
       )`;

/**
 * The cache key for one run, or null when the run does not exist.
 *
 * It carries the run's project's hidden checks (hiddenChecks.js) too: they
 * change what the aggregates count, so hiding or restoring a check makes the
 * next request recompute, in any process. `hidden` is that sorted list, which
 * the statements below exclude.
 */
async function crawlRunFingerprint(runId, client = db) {
  const row = await client.maybeOne(
    `select r.status, r.finished_at,
            (select count(*) from crawl_run_finding_instances f where f.run_id = r.id)::int as instances,
            (select max(f.id) from crawl_run_finding_instances f where f.run_id = r.id) as last_instance,
            (select count(*) from crawl_finding_reviews v where v.run_id = r.id)::int as reviews,
            (select max(v.updated_at) from crawl_finding_reviews v where v.run_id = r.id) as reviewed_at,
            ${hiddenChecks.HIDDEN_RULES_FOR_RUN('r.id')} as hidden
       from crawl_runs r
      where r.id = $1`,
    [runId],
  );
  if (!row) return null;
  const hidden = hiddenChecks.hiddenRuleIds(Array.isArray(row.hidden) ? row.hidden : []);
  return {
    terminal: TERMINAL_CRAWL_STATUSES.has(row.status),
    hasInstances: Number(row.instances) > 0,
    hidden,
    key: [row.status, row.finished_at, row.instances, row.last_instance, row.reviews, row.reviewed_at, hidden.join(',')].join('|'),
  };
}

/**
 * One statement, every crawl-health figure. Plain data, so it can be cached.
 * `hidden` (the project's hidden rule ids) are left out as if never found.
 */
async function computeCrawlHealth(runId, hasInstances, hidden = []) {
  return db.boundedRead(CRAWL_HEALTH_STATEMENT_MS, async (t) => {
    const row = await t.maybeOne(
      `with ${SCORED_PAGES_CTE},
       scored_urls as materialized (
         select distinct url from scored
       ),
       -- What "X of Y HTML pages scored (Z refused)" divides by (TA-5): the
       -- internal HTML pages inside the budget, refusals included, and not
       -- redirects, JavaScript redirects or probes past the budget. Files are
       -- not pages.
       found as (
         select coalesce(d."crawlRefused", 'false') = 'true' as refused
           from crawl_run_results r
          cross join lateral jsonb_to_record(
                  case when jsonb_typeof(r.data) = 'object' then r.data end
                ) as d(scope text, "crawlRefused" text, probe text, "javascriptRedirectUrl" text)
          where r.run_id = $1
            and d.scope = 'Internal'
            and coalesce(d.probe, 'false') <> 'true'
            and (coalesce(d."crawlRefused", 'false') = 'true'
                 or (r.content_type ilike '%text/html%'
                     and not coalesce(r.status between 300 and 399, false)
                     and coalesce(d."javascriptRedirectUrl", '') = ''))
       ),
       inst as materialized (
         select f.data->>'url' as url,
                -- Today's catalog grade (currentSeverity.js), not the one
                -- stored when the crawl was analysed.
                coalesce(($7::jsonb)->>(f.data->>'ruleId'), f.data->>'severity') as severity,
                coalesce(f.data->>'ruleId', '?') as rule,
                coalesce(f.data->>'scope', 'page') = any($2) as page_scoped
           from crawl_run_finding_instances f
           left join crawl_finding_reviews v
             on v.run_id = f.run_id and v.finding_id = f.finding_id
          where f.run_id = $1
            and coalesce(v.review_status, '') <> all($3)
            -- Hidden checks (hiddenChecks.js) count nowhere. Empty for a
            -- project with nothing hidden, which excludes nothing.
            and coalesce(f.data->>'ruleId', '?') <> all($8::text[])
            -- Cloudflare email-protection links are mailto: links, never
            -- broken (cdnPaths.js). Crawls stored before the crawler skipped
            -- them still hold the findings: left out here, so they re-score
            -- on read (TA-1).
            and not ${CDN_MANAGED_FINDING_SQL('f.data')}
       ),
       -- What healthAffectedPages and costingRulePages count: page- and
       -- template-scoped findings on scored pages.
       on_pages as materialized (
         select i.url, i.severity, i.rule
           from inst i
           join scored_urls s on s.url = i.url
          where i.page_scoped
       ),
       -- v5: per page, the distinct failing rules of each severity, weighted
       -- and capped at 100 (healthLoss below, and client
       -- crawlHelpers.js#healthLoss); summed over pages here, divided by the
       -- denominator in siteHealth.
       per_page as (
         select url,
                count(distinct rule) filter (where severity = 'error') * $4::float8 as e,
                count(distinct rule) filter (where severity = 'warning') * $5::float8 as w,
                count(distinct rule) filter (where severity = 'notice') * $6::float8 as n
           from on_pages
          group by url
       ),
       loss as (
         select count(*) filter (where e > 0)::int as error_pages,
                count(*) filter (where w > 0)::int as warning_pages,
                count(*) filter (where n > 0)::int as notice_pages,
                coalesce(sum(case when e + w + n > 0 then e * least(100, e + w + n) / (e + w + n) else 0 end), 0)::float8 as error_loss,
                coalesce(sum(case when e + w + n > 0 then w * least(100, e + w + n) / (e + w + n) else 0 end), 0)::float8 as warning_loss,
                coalesce(sum(case when e + w + n > 0 then n * least(100, e + w + n) / (e + w + n) else 0 end), 0)::float8 as notice_loss
           from per_page
       )
       select (select count(*) from scored)::int as html_pages,
              (select count(*) from found)::int as html_found,
              (select count(*) from found where refused)::int as refused_pages,
              loss.*,
              -- v7 (siteLevelRules): every rule, whether it is site-scoped
              -- anywhere and whether any page-scoped instance is on a scored page.
              (select coalesce(json_agg(json_build_object(
                        'rule', x.rule, 'severity', x.severity,
                        'site_scoped', x.site_scoped, 'on_scored', x.on_scored)), '[]'::json)
                 from (select i.rule, i.severity,
                              bool_or(not i.page_scoped) as site_scoped,
                              bool_or(i.page_scoped and s.url is not null) as on_scored
                         from inst i
                         left join scored_urls s on s.url = i.url
                        group by 1, 2) x) as site_rules,
              -- costingRulePages: HOW MANY scored pages each rule is on. The
              -- URL lists themselves are only read by the fix list, so they
              -- come from computeCostingUrls, on demand, not from every load.
              (select coalesce(json_agg(json_build_object(
                        'rule', c.rule, 'severity', c.severity, 'pages', c.pages)), '[]'::json)
                 from (select rule, severity, count(distinct url)::int as pages
                         from on_pages
                        group by 1, 2) c) as costing
         from loss`,
      [runId, [...PAGE_LEVEL_SCOPES], DISMISSED_REVIEW_STATUSES, HEALTH_WEIGHTS.error, HEALTH_WEIGHTS.warning, HEALTH_WEIGHTS.notice, SEVERITY_TABLE_JSON, hidden || []],
    );
    return {
      hasInstances,
      hidden: hidden || [],
      htmlPages: Number(row?.html_pages) || 0,
      htmlFound: row && row.html_found !== undefined && row.html_found !== null ? Number(row.html_found) || 0 : null,
      refusedPages: Number(row?.refused_pages) || 0,
      loss: row ? {
        error_pages: row.error_pages,
        warning_pages: row.warning_pages,
        notice_pages: row.notice_pages,
        error_loss: row.error_loss,
        warning_loss: row.warning_loss,
        notice_loss: row.notice_loss,
      } : null,
      siteRuleRows: Array.isArray(row?.site_rules) ? row.site_rules : [],
      costingRows: Array.isArray(row?.costing) ? row.costing : [],
    };
  });
}

/**
 * The scored pages each costing rule is on, as URLs, keyed `rule|severity` like
 * the costing rows: what the fix list counts its "pages losing visibility" from
 * (backlog pagesWithCostingErrors). The same rows and grouping as `on_pages` in
 * computeCrawlHealth — page/template scope, scored pages, not dismissed, today's
 * severity — so each list is exactly the pages its costing count describes.
 *
 * Only for rules the fix list can call an error (any instance stored or graded
 * `error`): the backlog reads no other list. Run on demand (costingUrlsFor),
 * not with every dashboard load.
 */
async function computeCostingUrls(runId, hidden = []) {
  return db.boundedRead(CRAWL_HEALTH_STATEMENT_MS, async (t) => {
    const rows = await t.rows(
      `with ${SCORED_PAGES_CTE},
       scored_urls as materialized (
         select distinct url from scored
       ),
       wanted as (
         select distinct coalesce(f.data->>'ruleId', '?') as rule
           from crawl_run_finding_instances f
          where f.run_id = $1
            and coalesce(f.data->>'ruleId', '?') <> all($5::text[])
            and (f.data->>'severity' = 'error'
                 or coalesce(($4::jsonb)->>(f.data->>'ruleId'), f.data->>'severity') = 'error')
       )
       select i.rule, i.severity, array_agg(distinct i.url) as urls
         from (select f.data->>'url' as url,
                      coalesce(($4::jsonb)->>(f.data->>'ruleId'), f.data->>'severity') as severity,
                      coalesce(f.data->>'ruleId', '?') as rule
                 from crawl_run_finding_instances f
                 left join crawl_finding_reviews v
                   on v.run_id = f.run_id and v.finding_id = f.finding_id
                where f.run_id = $1
                  and coalesce(v.review_status, '') <> all($3)
                  and coalesce(f.data->>'scope', 'page') = any($2)
                  -- As computeCrawlHealth: not a Cloudflare email link (TA-1).
                  and not ${CDN_MANAGED_FINDING_SQL('f.data')}) i
         join wanted w on w.rule = i.rule
         join scored_urls s on s.url = i.url
        group by 1, 2`,
      [runId, [...PAGE_LEVEL_SCOPES], DISMISSED_REVIEW_STATUSES, SEVERITY_TABLE_JSON, hidden || []],
    );
    return new Map((rows || []).map((r) => [`${r.rule}|${r.severity}`, Array.isArray(r.urls) ? r.urls : []]));
  });
}

/**
 * computeCostingUrls for a run, kept on the run's crawl-health cache entry (so
 * it is dropped with it, and recomputed when the fingerprint changes). A run
 * still going is computed every time, like its aggregates.
 *
 * Single-flight and backed off exactly like the aggregates: a statement that ran
 * out of time is not run again for CRAWL_HEALTH_RETRY_MS (every visitor
 * re-running a minute-long query known to time out is the pile-up that exists
 * to stop); any other error is dropped so the next caller retries.
 */
async function costingUrlsFor(runId) {
  const id = String(runId);
  const { entry, promise, hidden } = await crawlHealthLookup(id);
  await promise;
  if (!entry || crawlHealthCache.get(id) !== entry || entry.failedAt) return computeCostingUrls(id, hidden);
  if (entry.urlsFailedAt) {
    if (Date.now() - entry.urlsFailedAt < CRAWL_HEALTH_RETRY_MS) throw entry.urlsError;
    entry.urlsFailedAt = null;
    entry.urlsError = null;
  }
  if (!entry.urls) {
    const urls = computeCostingUrls(id, entry.hidden).catch((error) => {
      if (crawlHealthCache.get(id) === entry && entry.urls === urls) {
        entry.urls = null;
        if (db.isStatementTimeout(error)) {
          entry.urlsFailedAt = Date.now();
          entry.urlsError = error;
        }
      }
      throw error;
    });
    entry.urls = urls;
  }
  return entry.urls;
}

/**
 * Every crawl-health figure for one run, from the cache when the run is
 * finished and unchanged. Shared by every caller asking at the same time.
 * Rejects on a database error, including a statement timeout
 * (db.isStatementTimeout).
 */
async function crawlHealthAggregates(runId, opts = {}) {
  const { promise } = await crawlHealthLookup(runId, opts);
  return promise;
}

/**
 * crawlHealthAggregates' cache step: the computation's promise, and the cache
 * entry holding it (null for a run still going, which is never kept).
 *
 * `includeHidden: true` computes the figures WITH the project's hidden checks
 * counted — the counter-figure the card states beside the score ("2 checks
 * hidden (+11 points; 71 with them)", TA-3). Kept under its own cache key, and
 * only ever asked for when something is hidden.
 */
async function crawlHealthLookup(runId, { includeHidden = false } = {}) {
  const id = String(runId);
  const cacheId = includeHidden ? `${id}#withHidden` : id;
  const fingerprint = await crawlRunFingerprint(id);
  const hidden = includeHidden ? [] : fingerprint?.hidden || [];
  // A run still going changes under the reader: computed, never kept.
  if (!fingerprint?.terminal) return { entry: null, hidden, promise: computeCrawlHealth(id, Boolean(fingerprint?.hasInstances), hidden) };

  const hit = crawlHealthCache.get(cacheId);
  if (hit && hit.key === fingerprint.key) {
    if (!hit.failedAt) {
      hit.at = Date.now();
      return { entry: hit, hidden, promise: hit.promise };
    }
    if (Date.now() - hit.failedAt < CRAWL_HEALTH_RETRY_MS) throw hit.error;
  }

  const entry = { key: fingerprint.key, hidden, at: Date.now(), promise: null, failedAt: null, error: null, urls: null };
  entry.promise = computeCrawlHealth(id, fingerprint.hasInstances, hidden).catch((error) => {
    if (crawlHealthCache.get(cacheId) === entry) {
      if (db.isStatementTimeout(error)) {
        entry.failedAt = Date.now();
        entry.error = error;
      } else {
        crawlHealthCache.delete(cacheId);
      }
    }
    throw error;
  });
  // Least recently used out first; a run's aggregates are small, but a process
  // serving many projects would otherwise keep every crawl it was ever asked about.
  if (!crawlHealthCache.has(cacheId) && crawlHealthCache.size >= CRAWL_HEALTH_MAX_RUNS) {
    const oldest = [...crawlHealthCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) crawlHealthCache.delete(oldest[0]);
  }
  crawlHealthCache.set(cacheId, entry);
  return { entry, hidden, promise: entry.promise };
}

const CRAWL_HEALTH_SLOW = Symbol('crawlHealthSlow');

/**
 * Races `work` against `waitMs`. Resolves to work's value, or to
 * CRAWL_HEALTH_SLOW when it is not done in time (it carries on regardless).
 * A `waitMs` of null (or not finite) waits for `work` itself, which is bounded
 * by its statement timeout.
 */
async function withinWait(work, waitMs) {
  if (waitMs == null || !Number.isFinite(waitMs)) return work;
  let timer = null;
  const cap = new Promise((resolve) => {
    timer = setTimeout(() => resolve(CRAWL_HEALTH_SLOW), waitMs);
    timer.unref?.();
  });
  // A rejection after the wait has given up must not become an unhandled one.
  Promise.resolve(work).catch(() => {});
  try {
    return await Promise.race([work, cap]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The aggregates for a dashboard request: waits at most `waitMs`.
 *
 * Returns the aggregates; `{ unavailable: true }` when they are not ready in
 * time or the statement timed out (the card says the score is still being
 * worked out, and the other cards render); or null on any other error, which
 * is what the separate reads returned before and what the card already handles.
 */
async function crawlHealthWithin(runId, waitMs = CRAWL_HEALTH_WAIT_MS, opts = {}) {
  try {
    const out = await withinWait(crawlHealthAggregates(runId, opts), waitMs);
    return out === CRAWL_HEALTH_SLOW ? { unavailable: true } : out;
  } catch (error) {
    if (db.isStatementTimeout(error)) return { unavailable: true };
    console.error('[projects.overview.crawlHealth]', error.message);
    return null;
  }
}

/** The two figures siteHealth takes, from crawlHealthWithin's answer. */
function healthInputs(health) {
  if (!health || health.unavailable) return { htmlPages: null, affected: null, pending: Boolean(health?.unavailable) };
  return { htmlPages: health.htmlPages, affected: affectedFrom(health), pending: false };
}

/**
 * The Tech Audit card while its score is still being added up. Everything the
 * run row says (status, counts, pages crawled) stays; the score is withheld and
 * the card says why, instead of the whole dashboard waiting on it.
 */
function healthPendingCard(card) {
  if (!card || !card.runId || card.status === 'running' || card.status === 'not_run') return card;
  return {
    ...card,
    scored: false,
    score: null,
    scoreBasis: null,
    coverage: null,
    healthPending: true,
    headline: 'Site health is still being worked out',
    detail: 'This crawl is large, so its score is taking longer than usual to add up. The other '
      + `cards are not affected. ${HEALTH_PENDING_RELOAD}`
      + (card.detail ? ` · ${card.detail}` : ''),
  };
}

// What a pending score tells the reader to do, in step with how the server
// actually retries: a computation still running finishes within the statement
// bound (a minute), but one that ran out of time is not tried again until
// CRAWL_HEALTH_RETRY_MS has passed — so "in a minute" was wrong for exactly
// the crawls that show this most.
const HEALTH_PENDING_RELOAD_MINUTES = Math.max(1, Math.ceil(
  Math.max(CRAWL_HEALTH_RETRY_MS, CRAWL_HEALTH_STATEMENT_MS) / 60_000,
));
const HEALTH_PENDING_RELOAD = `Reload in ${HEALTH_PENDING_RELOAD_MINUTES === 1 ? 'a minute' : `${HEALTH_PENDING_RELOAD_MINUTES} minutes`} to see it.`;

/**
 * v7: the rules no scored page carries — site-wide ones, and page rules found
 * only on redirects, error pages and files — classified for siteLevelLoss.
 * Same filters as healthAffectedPages. Error and warning rules only.
 */
function siteRulesFrom(siteRows) {
  return (siteRows || [])
    .filter((x) => x.severity === 'error' || x.severity === 'warning')
    .map((x) => ({ ruleId: x.rule, severity: x.severity, kind: x.site_scoped ? 'site' : (x.on_scored ? null : 'offPage') }))
    .filter((x) => x.kind);
}

/**
 * The rules that cost a crawl points, and the scored pages each costs them on —
 * the same filter as healthAffectedPages (page/template scope, scored pages,
 * not dismissed, today's severity). The executive verdict calls only these
 * "critical": counting every error-severity finding made 17 of 19 projects "at
 * risk" over findings that cost nothing, including our own crawler being
 * rate-limited. Null when it cannot be read, so callers fall back rather than
 * call everything harmless.
 *
 * Each entry's `pageCount` is how many scored pages the rule costs points on.
 * `pages` holds their URLs only when asked for (`urls: true`), and then only for
 * error rules — the one list anything reads (the fix list's pages losing
 * visibility); otherwise it is an empty Set.
 *
 * Waits at most `waitMs`, like the Tech Audit card (crawlHealthWithin): a crawl
 * too large to add up in time reads as null here, never as a held request.
 *
 * @returns {Promise<Map<string, {severity: string, pageCount: number, pages: Set<string>}>|null>}
 */
async function costingRulePages(runId, opts = {}) {
  return (await costingRules(runId, opts)).byRule;
}

/**
 * costingRulePages, saying why it has no answer: `{ byRule, pending }`, where
 * `pending` is true when the figures are still being worked out (not ready in
 * `waitMs`, or the statement ran out of time) rather than unreadable. With
 * `urls: true`, `urlsPending` says the aggregates were ready but the URL lists
 * were not: every rule is there with its pageCount, none `urlsListed`.
 * `waitMs: null` waits for the statements themselves (the report download).
 */
async function costingRules(runId, { urls = false, waitMs = CRAWL_HEALTH_WAIT_MS } = {}) {
  try {
    const startedAt = Date.now();
    // `pending` depends on the aggregates alone — what the Tech Audit card is
    // scored from — so the verdict is never "still being worked out" beside a
    // scored card.
    const agg = await withinWait(crawlHealthAggregates(runId), waitMs);
    if (agg === CRAWL_HEALTH_SLOW) return { byRule: null, pending: true };
    // The URL lists are extra: given whatever is left of the wait, and when they
    // are not ready (or cannot be read) the rules come with their page counts
    // only, flagged `urlsPending`. They carry on in the background for the next
    // request, single-flight and backed off (costingUrlsFor).
    let urlsByRule = null;
    let urlsPending = false;
    if (urls && agg.costingRows.length > 0) {
      const left = waitMs == null || !Number.isFinite(waitMs) ? waitMs : Math.max(0, waitMs - (Date.now() - startedAt));
      try {
        const got = await withinWait(costingUrlsFor(runId), left);
        if (got === CRAWL_HEALTH_SLOW) urlsPending = true;
        else urlsByRule = got;
      } catch (error) {
        if (!db.isStatementTimeout(error)) console.error('[projects.overview.costingUrls]', error.message);
        urlsPending = true;
      }
    }
    // Built fresh per call from the cached rows: callers own the Sets.
    const byRule = new Map();
    for (const row of agg.costingRows) {
      if (!(row.severity in HEALTH_WEIGHTS)) continue;
      const listed = urlsByRule ? urlsByRule.get(`${row.rule}|${row.severity}`) : undefined;
      byRule.set(row.rule, {
        severity: row.severity,
        pageCount: Number(row.pages) || 0,
        pages: new Set(listed || []),
        // Whether `pages` is the rule's list or just empty because nobody asked.
        urlsListed: Boolean(listed),
      });
    }
    // v7: site-wide and off-page rules cost points once for the site — on no
    // page, so their (empty) page list is complete.
    for (const rule of siteRulesFrom(agg.siteRuleRows)) {
      if (!byRule.has(rule.ruleId)) {
        byRule.set(rule.ruleId, { severity: rule.severity, pageCount: 0, pages: new Set(), urlsListed: true, siteLevel: rule.kind });
      }
    }
    return { byRule, pending: false, urlsPending };
  } catch (error) {
    if (db.isStatementTimeout(error)) return { byRule: null, pending: true };
    console.error('[projects.overview.costingRulePages]', error.message);
    return { byRule: null, pending: false };
  }
}

/**
 * A crawl's internal results, split into what its page budget covered and the
 * probes past it.
 *
 * Past the budget the crawler still status-checks the internal URLs that crawled
 * pages link to (`probe` rows, crawler.js#_processProbe, up to one per budgeted
 * page) so a broken link is not missed because its target was over the limit.
 * Those were counted as "pages crawled", so a crawl limited to 10,000 reported
 * 11,000 and a 600-page limit would read ~1,200 — the limit looked ignored.
 *
 * Probes are only ever queued once the budget is spent, and the budget is never
 * exceeded, so the budgeted count is exactly min(internal results, maxUrls). That
 * keeps the index-only count (0043) instead of reading every row to find probes.
 */
// The bound on the page count (UX-054): every dashboard visit, the module panel
// and the fix list ask it, and on an 11,000-result crawl it reads every row's
// JSON. Past this the caller gets null, which the card already reads as "count
// not taken" and falls back to the run summary — the same graceful answer as
// any other failure, instead of a held request and a held connection.
const INTERNAL_COUNTS_STATEMENT_MS = Number(process.env.INTERNAL_COUNTS_STATEMENT_TIMEOUT_MS) || CRAWL_HEALTH_WAIT_MS;

async function internalCounts(runId) {
  try {
    const row = await db.boundedRead(INTERNAL_COUNTS_STATEMENT_MS, (t) => t.maybeOne(
      `select (select count(*) from crawl_run_results
                where run_id = $1 and data->>'scope' = 'Internal')::int as internal,
              (select case when options->>'maxUrls' ~ '^[0-9]+$' then (options->>'maxUrls')::int end
                 from crawl_runs where id = $1) as max_urls`,
      [runId]
    ));
    const internal = Number(row?.internal) || 0;
    const pages = Number.isFinite(row?.max_urls) && row.max_urls > 0 ? Math.min(internal, row.max_urls) : internal;
    return { internal, pages, probes: internal - pages };
  } catch (error) {
    console.error('[projects.overview.internalCounts]', db.isStatementTimeout(error)
      ? `timed out after ${INTERNAL_COUNTS_STATEMENT_MS}ms` : error.message);
    return null;
  }
}

/** Pages the crawl's budget covered — what "pages crawled" means, and what maxUrls caps. */
async function internalPageCount(runId) {
  const counts = await internalCounts(runId);
  return counts ? counts.pages : null;
}

/**
 * The technical module card: real evidence, or a clear "never crawled" state.
 * Reports severity counts, not a score — CrawlScope has no 0–100 rubric, and
 * inventing one here would be the new scoring methodology §6.2 rules out.
 */
/**
 * Which crawl a set of numbers came from, in words.
 *
 * Short and absolute rather than relative ("2 hours ago" is not something two
 * screens can be compared on). The card already shows a relative timestamp
 * separately; this is the identifier.
 */
function crawlLabel(run) {
  const at = run?.finished_at || run?.created_at;
  if (!at) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `from the crawl of ${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// Measured: a healthy crawl advances heartbeat_at every 30 seconds, on its own
// timer rather than per fetch — so a slow page cannot delay a beat, and four
// missed beats means the process is gone rather than busy.
const HEARTBEAT_INTERVAL_MS = 30_000;
const STALE_HEARTBEAT_MS = HEARTBEAT_INTERVAL_MS * 4;

/**
 * Is this in-flight crawl actually alive?
 *
 * Three states worth telling apart, because they need different sentences and the
 * product used to say nothing at all for any of them:
 *
 *   pending  queued, not started. Nothing is wrong; the wait is queue time.
 *   stalled  running, but the heartbeat stopped. Its process is gone and the crawl
 *            is dead until the stale sweep reclaims it ten minutes later.
 *   alive    running and beating.
 */
function crawlHealth(run) {
  if (!run) return null;
  if (['queued', 'pending'].includes(run.status)) {
    return { state: 'pending', since: run.created_at };
  }
  const beat = Date.parse(run.heartbeat_at || run.started_at || '');
  // No parseable beat is not evidence of death: treat it as alive rather than
  // announcing a stall this cannot actually see.
  if (!Number.isFinite(beat)) return { state: 'alive', since: run.started_at };
  const silentFor = Date.now() - beat;
  if (silentFor > STALE_HEARTBEAT_MS) {
    return { state: 'stalled', since: run.started_at, silentMinutes: Math.round(silentFor / 60_000) };
  }
  return { state: 'alive', since: run.started_at };
}

/**
 * The live crawl, as a top-level fact rather than something to dig out of a card.
 *
 * The dashboard could already say a crawl was running, but only inside the Tech
 * Audit card — so the answer to "is anything happening right now" was three
 * cards down, in the same visual weight as five things that were not happening.
 * A crawl is the one event that changes what every other card will say next, so
 * it gets its own line at the top.
 *
 * Returns null when nothing is in flight, which is the common case and renders
 * nothing at all.
 *
 * On the progress bar's denominator — this is the part that is easy to get
 * dishonest. `discovered` grows as the crawl finds links, so a bar drawn as
 * crawled/discovered MOVES BACKWARDS whenever a page turns up new links, which
 * reads as the crawl losing ground. The ceiling (the run's own stored
 * options.maxUrls — see the comment further down on why it is not
 * progress.maxUrls) is fixed for the whole run, so crawled/ceiling only ever
 * advances. It undershoots
 * on a site smaller than the cap — the bar stops at 60% and the crawl finishes —
 * which is why the label says "up to" and prints the discovered count beside it
 * rather than letting the bar imply a total it does not know.
 *
 * @param {Array}  runs       recent crawl runs, newest first
 * @param {number} followers  page-audit modules currently following this crawl
 */
function crawlStatus(runs, followers = 0) {
  const inFlight = (runs || []).find((r) => ['queued', 'running', 'paused'].includes(r.status));
  if (!inFlight) return null;

  const health = crawlHealth(inFlight);
  const p = inFlight.progress || {};
  const num = (v) => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);

  const crawled = num(p.crawled);
  const discovered = num(p.discovered);
  const queued = num(p.queued);
  // NOT p.maxUrls: crawler.js's _progress() reports that as
  // options.maxUrls + options.maxExternalUrls (internal pages plus the
  // external-link check budget), but `crawled` above counts internal pages
  // only — dividing crawled by that ceiling can never reach 100%, and a
  // caller who asked for 300 pages saw "up to 450". The run's own stored
  // options carry the real, uninflated internal cap — the same field
  // crawledPages.js already reads for exactly this reason.
  const ceiling = num(inFlight.options?.maxUrls) ?? num(p.maxUrls);

  // Null, not 0: a queued crawl has measured nothing, and a 0% bar claims it
  // started and got nowhere (§16.11).
  const percent = crawled !== null && ceiling
    ? Math.max(0, Math.min(100, Math.round((crawled / ceiling) * 100)))
    : null;

  const paused = inFlight.status === 'paused';
  const state = paused ? 'paused' : health.state;
  // Past fetching, still 'running' until the audit is written (crawler.js
  // _progress). A stalled run reports as stalled whatever its last phase said.
  const phase = state === 'stalled' ? null : p.phase || null;

  const headline = state === 'pending'
    ? 'Crawl queued'
    : state === 'stalled'
      ? 'Crawl stopped responding'
      : phase === 'stopping'
        ? `Crawl stopping · ${crawled ?? 0} page${crawled === 1 ? '' : 's'} crawled`
        : phase === 'analysing'
          ? `Crawl finished · analysing ${crawled ?? 0} page${crawled === 1 ? '' : 's'}`
          : paused
            ? 'Crawl paused'
            : crawled
              ? `Crawling · ${crawled} page${crawled === 1 ? '' : 's'} so far`
              : 'Crawl starting';

  const detail = state === 'pending'
    ? 'Waiting for a worker to pick it up. This is queue time, not a fault.'
    : state === 'stalled'
      ? `No heartbeat for ${health.silentMinutes} minute(s). It is reclaimed automatically `
        + 'within ten minutes, or you can re-run it now.'
      : phase === 'stopping'
        ? 'No new pages are being fetched. The audit is being built from the pages already crawled.'
        : phase === 'analysing'
          ? 'Every page is fetched. The audit is being built.'
          : paused
            ? 'Paused. Nothing is being fetched until it is resumed.'
            : followers
          ? `${followers} page audit${followers === 1 ? '' : 's'} running behind it, `
            + 'scoring each page as the crawl finds it.'
          : 'Findings appear as soon as the crawl reaches a terminal state.';

  return {
    runId: inFlight.id,
    url: inFlight.url,
    state,                       // pending | alive | stalled | paused
    live: state === 'alive',
    headline,
    detail,
    crawled,
    discovered,
    queued,
    ceiling,
    percent,
    followers,
    startedAt: inFlight.started_at || null,
    queuedAt: inFlight.created_at || null,
    silentMinutes: health.silentMinutes ?? null,
  };
}

/**
 * The live crawl on its own, without building the whole dashboard.
 *
 * buildOverview is expensive — six module cards, findings, activity, two page
 * counts — and the shell polls this every few seconds from every screen in the
 * app so the crawl stays visible when you navigate away from the dashboard.
 * Polling the full overview for one progress bar would be several hundred
 * kilobytes and a dozen queries per tick.
 *
 * Two queries: the recent crawl runs, and a count of the page audits chasing
 * this crawl. Returns null when nothing is in flight, which is the usual answer
 * and renders nothing.
 */
async function liveCrawlStatus(projectId) {
  const runs = await recentCrawlRuns(projectId);
  if (!runs.some((r) => ['queued', 'running', 'paused'].includes(r.status))) return null;

  let count = 0;
  try {
    count = await db.count(
      `select count(*) from project_module_runs
        where project_id = $1 and status = 'running' and module_key = any($2)`,
      [projectId, moduleEvidence.PAGE_MODULE_KEYS]
    );
  } catch (error) {
    console.error('[projects.overview.liveCrawlStatus]', error.message);
  }

  return crawlStatus(runs, count);
}

/**
 * The Site Health percentage the crawl report publishes.
 *
 * Not invented here: this is the crawler's own figure, the same arithmetic the
 * report has always shown (client/src/components/crawlScope/crawlHelpers.js,
 * healthMetrics). §6.2 forbids inventing a scale, not reporting one that exists
 * — the same distinction that lets Hub and Spoke report Content Architect's mean
 * cluster health and On-Page its pass rate.
 *
 * Weighted by AFFECTED PAGES rather than by finding count, which is the part
 * worth understanding: one page with forty warnings is one page's worth of harm,
 * not forty. Errors cost 45 points of the site, warnings 22, notices 8, all
 * scaled by what share of the site they touch.
 *
 * The denominator has to be the crawler's own — HTML pages, falling back to all
 * rows — or this card and the report it links to would publish two different
 * numbers for one crawl, which is the single most damaging thing a dashboard can
 * do to its own credibility.
 *
 * `instances` is pre-fetched by the caller (crawl_run_finding_instances,
 * migration 0023 — full per-occurrence findings moved out of
 * crawl_runs.summary once that single-write embed started timing out on
 * large crawls) rather than read off `run` directly.
 *
 * @returns {{ score: number|null, affected: object, denominator: number }|null}
 */
function siteHealth(run, internalHtmlCount = null, instances = [], affectedPageCounts = null) {
  // Falls back to run.summary.findings when the caller didn't pre-fetch
  // instances (or a run predates migration 0023 and has none stored under
  // its own id) — same fallback findingInstancesForRun/loadRunFindings
  // already use, kept here too so this function stays correct on its own
  // rather than depending on every caller remembering the fallback.
  const effectiveInstances = instances.length
    ? instances
    : Array.isArray(run?.summary?.findings) ? run.summary.findings : [];

  // The internal HTML page count, and nothing else.
  //
  // This used to be Math.max(htmlCount, resultCount), which quietly restored
  // every external page the previous line had just excluded — resultCount counts
  // all 86 fetched URLs, external ones included. Both terms are gone: the
  // denominator is now exactly the set of pages that could have produced a
  // finding, which is what makes the share meaningful.
  //
  // A caller that could not count (null) gets no score rather than a score over
  // a guessed denominator.
  const denominator = Number(internalHtmlCount) > 0 ? Number(internalHtmlCount) : 0;

  // No pages means nothing was measured. Null, never 0: a health score of zero
  // describes a catastrophic site, not an absent crawl (§16.11).
  if (!denominator) return null;

  // The same rule the crawl report's own score applies (client
  // crawlHelpers.js#healthMetrics): page- and template-scoped findings count —
  // 'template' is a page defect found on most pages, not a site setting — while
  // site-wide configuration and resource-file findings are reported on their
  // own, and reviewer-dismissed findings no longer count. A finding stored
  // without a scope predates the field and is a page finding.
  const counted = (f) => PAGE_LEVEL_SCOPES.has(f.scope || 'page')
    && !DISMISSED_REVIEW_STATUSES.includes(f.reviewStatus);
  // Distinct failing rules per page and severity (v5). Rows without a rule id
  // (older stored findings) count as one rule per severity.
  const rulesByPage = new Map();
  for (const f of effectiveInstances) {
    if (!f.url || !counted(f) || !(f.severity in HEALTH_WEIGHTS)) continue;
    const page = rulesByPage.get(f.url) || { error: new Set(), warning: new Set(), notice: new Set() };
    page[f.severity].add(f.ruleId || '?');
    rulesByPage.set(f.url, page);
  }
  const affectedPages = (severity) => [...rulesByPage.values()].filter((p) => p[severity].size).length;

  // Precomputed counts and loss (healthAffectedPages) are exact where the
  // instance list is not: they are restricted to the pages the denominator
  // counts, and they honour stored reviews.
  const useCounts = affectedPageCounts && typeof affectedPageCounts === 'object';
  const error = useCounts ? Number(affectedPageCounts.error) || 0 : affectedPages('error');
  const warning = useCounts ? Number(affectedPageCounts.warning) || 0 : affectedPages('warning');
  const notice = useCounts ? Number(affectedPageCounts.notice) || 0 : affectedPages('notice');
  let loss;
  if (useCounts && affectedPageCounts.lossTotals) {
    const t = affectedPageCounts.lossTotals;
    loss = {
      error: (Number(t.error) || 0) / denominator,
      warning: (Number(t.warning) || 0) / denominator,
      notice: (Number(t.notice) || 0) / denominator,
    };
  } else if (useCounts) {
    // Page counts alone (a caller from before v5): each affected page is taken
    // to fail one rule of that severity.
    loss = healthLoss([
      ...Array.from({ length: error }, () => ({ error: 1 })),
      ...Array.from({ length: warning }, () => ({ warning: 1 })),
      ...Array.from({ length: notice }, () => ({ notice: 1 })),
    ], denominator);
  } else {
    loss = healthLoss(
      [...rulesByPage.values()].map((p) => ({ error: p.error.size, warning: p.warning.size, notice: p.notice.size })),
      denominator,
    );
  }

  // A crawl stored before per-instance findings existed has counts but no urls,
  // so the shares cannot be computed. Withheld rather than reported as 100%,
  // which is what an empty instance list would otherwise produce.
  if (!useCounts && !effectiveInstances.length
      && (Number(run?.summary?.counts?.error) || Number(run?.summary?.counts?.warning))) {
    return null;
  }

  // v7: what no scored page carries, charged once (siteLevelLoss). The SQL
  // count classifies every rule; from an instance list alone only the
  // site- and resource-scoped ones can be told apart.
  const siteRules = useCounts && Array.isArray(affectedPageCounts.siteRules)
    ? affectedPageCounts.siteRules
    : effectiveInstances
      .filter((f) => !PAGE_LEVEL_SCOPES.has(f.scope || 'page') && !DISMISSED_REVIEW_STATUSES.includes(f.reviewStatus))
      .map((f) => ({ ruleId: f.ruleId || '?', severity: f.severity, kind: 'site' }));
  const siteLevel = siteLevelLoss(siteRules);
  loss = { ...loss, site: siteLevel.total };

  // Never a perfect 100 while an error remains: a 300-page site with one
  // broken page rounded to "100 — a clean 100".
  const rounded = Math.max(0, Math.round(100 - loss.error - loss.warning - loss.notice - loss.site));
  const siteErrors = siteLevel.rules.some((r) => r.severity === 'error');
  return {
    score: rounded === 100 && (error > 0 || siteErrors) ? 99 : rounded,
    siteRules: siteLevel.rules,
    affected: { error, warning, notice },
    loss,
    denominator,
  };
}

// Site Health v6, identical to client crawlHelpers.js (HEALTH_WEIGHTS,
// healthLoss); crawlScope/__tests__/health-score.test.js checks they agree.
// v6: notices cost nothing (errors + warnings set the score; see the client).
const HEALTH_WEIGHTS = { error: 40, warning: 10, notice: 0 };

// v7, identical to client crawlHelpers.js (SITE_LEVEL_WEIGHTS, siteLevelLoss):
// a rule no scored page carries — site-wide, or only on redirects, error pages
// and files — costs a small fixed amount once, capped in total.
const SITE_LEVEL_WEIGHTS = { site: { error: 5, warning: 2 }, offPage: { error: 2, warning: 1 } };
const SITE_LEVEL_CAP = 20;
function siteLevelLoss(rules) {
  const seen = new Map();
  for (const r of rules || []) {
    const points = SITE_LEVEL_WEIGHTS[r.kind]?.[r.severity] || 0;
    if (!points) continue;
    const prev = seen.get(r.ruleId);
    if (!prev || points > prev.points) seen.set(r.ruleId, { ...r, points });
  }
  const list = [...seen.values()];
  const raw = list.reduce((sum, r) => sum + r.points, 0);
  const scale = raw > SITE_LEVEL_CAP ? SITE_LEVEL_CAP / raw : 1;
  return {
    total: raw * scale,
    rules: list.map((r) => ({ ...r, points: r.points * scale })).sort((a, b) => b.points - a.points),
  };
}
function healthLoss(rulesPerPage, pageCount) {
  const loss = { error: 0, warning: 0, notice: 0 };
  if (!pageCount) return loss;
  for (const counts of rulesPerPage) {
    const raw = {
      error: (counts.error || 0) * HEALTH_WEIGHTS.error,
      warning: (counts.warning || 0) * HEALTH_WEIGHTS.warning,
      notice: (counts.notice || 0) * HEALTH_WEIGHTS.notice,
    };
    const total = raw.error + raw.warning + raw.notice;
    if (!total) continue;
    const scale = Math.min(100, total) / total;
    for (const key of Object.keys(loss)) loss[key] += (raw[key] * scale) / pageCount;
  }
  return loss;
}

// Versioned, because the formula moves: v2 changed the denominator, v3 the
// numerator (template-wide page findings now count, reviewer-dismissed ones and
// findings on non-page URLs do not), v4 the denominator again (pages that
// refused the crawler are not counted). A stored score and the sentence
// explaining it have to stay readable together after the formula moves.
// v5 (2026-09-29 accuracy audit) changed the numerator: each page loses points
// per distinct failing rule rather than per severity present, so the score no
// longer sits at 70 for every site whose pages all carry a warning and a notice;
// and the denominator: only 2xx pages that were audited.
const SITE_HEALTH_BASIS = 'the site crawl’s own health score (v7, audited internal pages only): '
  + 'each page loses 40 points for every kind of error it has and 10 for every kind of warning, '
  + 'up to 100 per page, and the score is 100 less the average loss. Notices are listed but cost nothing. '
  + 'A problem found on most pages counts on every one of them; findings a reviewer marked false '
  + 'positive or resolved do not count. Problems no audited page carries are charged once for the site, '
  + 'at most 20 points in all: site-wide ones and problems with resource files (a blocked crawler, '
  + 'robots.txt, unminified or uncached CSS and JavaScript) 5 per error and 2 per warning; page problems '
  + 'found only on redirects, error pages or other unscored URLs 2 and 1. '
  + 'External pages, redirects, error pages and pages that refused the crawler (bot protection, rate '
  + 'limiting) are not scored, so the score describes the pages of your site that were audited';

/**
 * The finished crawl the Tech Audit card is scored from: the newest completed
 * one. A stopped (partial) crawl newer than it is used only when it covered at
 * least as many pages, or there is no completed crawl at all (TA-14): a crawl
 * cancelled after 200 pages is not the site's health beside one that read 2,000.
 */
function scoredCrawl(runs) {
  const terminals = (runs || []).filter((r) => ['completed', 'stopped'].includes(r.status));
  const latest = terminals[0] || null;
  if (!latest || latest.status === 'completed') return latest;
  const complete = terminals.find((r) => r.status === 'completed');
  if (!complete) return latest;
  const reach = (r) => Number(r.progress?.crawled) || Number(r.summary?.resultCount) || 0;
  return reach(latest) >= reach(complete) ? latest : complete;
}

/** "30 Sep" — the day a crawl or analysis finished, as the card's evidence line prints it. */
const EVIDENCE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function evidenceDay(at) {
  const d = new Date(at || '');
  // Spelled out rather than toLocaleDateString, whose en-GB "Sept" depends on
  // the runtime's ICU data.
  return Number.isNaN(d.getTime()) ? null : `${d.getUTCDate()} ${EVIDENCE_MONTHS[d.getUTCMonth()]}`;
}

function technicalCard(runs, findings, internalPages = null, internalHtmlPages = null, findingInstances = [], affectedPageCounts = null, probes = 0) {
  const module = MODULES[0];
  const terminal = scoredCrawl(runs);
  const inFlight = runs.find((r) => ['queued', 'running', 'paused'].includes(r.status));

  // A crawl in progress is the most useful thing this card can say, and it was
  // only ever said when there was no earlier crawl to show instead — so a running
  // crawl was invisible on any project that had crawled before, which is every
  // project after its first day. The same shape of bug the module cards had.
  const health = crawlHealth(inFlight);
  if (health) {
    const crawled = Number(inFlight.progress?.crawled);
    const discovered = Number(inFlight.progress?.discovered);
    const hasProgress = Number.isFinite(crawled) && crawled > 0;
    const runningHeadline = health.state === 'pending'
      ? 'Crawl queued'
      : health.state === 'stalled'
        ? 'Crawl stopped responding'
        : hasProgress
          ? `Crawling · ${crawled} page${crawled === 1 ? '' : 's'} so far`
          : 'Crawl starting';
    const runningDetail = health.state === 'pending'
      ? 'Waiting for a crawl worker to pick it up. Nothing is wrong yet; this is queue time.'
      : health.state === 'stalled'
        // The one state the product hid completely. A dead crawl looked exactly
        // like a slow one, and the only way to tell was to read the heartbeat
        // column by hand.
        ? `No heartbeat for ${health.silentMinutes} minute(s), so the process running it has `
          + 'stopped. It is reclaimed automatically within ten minutes, or you can re-run it now.'
        : Number.isFinite(discovered)
          ? `${crawled || 0} of ${discovered} discovered page(s) crawled so far.`
          : 'Findings appear here as soon as the crawl reaches a terminal state.';
    const status = health.state === 'stalled' ? 'completed_with_errors' : 'running';

    // A re-crawl: the last finished crawl keeps its score, named as such, until
    // this one finishes (TA-13). Blanking it took Tech out of the composite for
    // the length of every crawl although the report still opened that crawl.
    if (terminal) {
      const finished = technicalCard(runs.filter((r) => r !== inFlight), findings, internalPages,
        internalHtmlPages, findingInstances, affectedPageCounts, probes);
      const progress = health.state === 'pending'
        ? 're-crawl queued'
        : health.state === 'stalled'
          ? 're-crawl stopped responding'
          : `re-crawl in progress${hasProgress ? ` (${crawled.toLocaleString('en-US')} page${crawled === 1 ? '' : 's'} so far)` : ''}`;
      return {
        ...finished,
        // Without a score to keep, the crawl in progress is the news, and the
        // previous crawl's counts are not shown as if they were this one's.
        ...(finished.scored ? {} : { headline: runningHeadline, evidence: null }),
        status,
        crawlState: health.state,
        reCrawlInProgress: true,
        evidenceLine: [finished.evidenceLine, progress].filter(Boolean).join(' · '),
        detail: [`${runningHeadline}. The score is from the last finished crawl until this one completes`,
          finished.detail].filter(Boolean).join(' · '),
        inFlightRunId: inFlight.id,
        previousRunId: terminal.id,
      };
    }

    return {
      ...module,
      // A stalled crawl is not "running" — saying so would be the same lie as a
      // card that reports a failed run as healthy.
      status,
      scored: false,
      score: null,
      headline: runningHeadline,
      detail: runningDetail,
      crawlState: health.state,
      updatedAt: inFlight.started_at || inFlight.created_at,
      runId: inFlight.id,
      // No evidence block: this crawl has measured nothing yet.
      evidence: null,
      previousRunId: null,
    };
  }

  if (!terminal) {
    return {
      ...module,
      status: 'not_run',
      scored: false,
      score: null,
      headline: 'No crawl yet',
      detail: 'Run a crawl to populate technical findings for this project.',
      updatedAt: null,
      runId: null,
      evidence: null,
    };
  }

  // The project's hidden checks count nowhere (hiddenChecks.js): their findings
  // come out of the run's tallies here, as they are out of `findings` and the
  // score. findingsForRun carries their rows as `hiddenRows`.
  const hiddenRows = Array.isArray(findings?.hiddenRows) ? findings.hiddenRows : [];
  const counts = hiddenRows.length
    ? hiddenChecks.subtractHidden(terminal.summary?.counts || {}, hiddenRows)
    : terminal.summary?.counts || {};
  const errors = Number(counts.error) || 0;
  const warnings = Number(counts.warning) || 0;
  const notices = Number(counts.notice) || 0;
  const results = Number(terminal.summary?.resultCount) || 0;
  const pages = Number.isFinite(internalPages) && internalPages !== null ? internalPages : null;
  // Probes are internal URLs status-checked past the budget, not external links.
  const external = pages === null ? null : Math.max(0, results - pages - (Number(probes) || 0));

  const top = [...findings]
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || b.count - a.count)
    .slice(0, 4)
    .map((f) => ({
      ruleId: f.rule_id,
      title: f.detail?.title || f.rule_id,
      severity: f.severity,
      category: f.category,
      count: f.count,
    }));

  // The crawler publishes a health score on its own report. The card said
  // "no rubric" and showed an em dash next to it for months.
  //
  // Named siteScore, not health: `health` is already taken in this function by
  // crawlHealth(), which answers a different question — is the crawl process
  // alive — and two things called health in one scope is how you get a card that
  // reports liveness as a quality score.
  const siteScore = siteHealth(terminal, internalHtmlPages, findingInstances, affectedPageCounts);
  // Nothing scored and the crawl was refused: the same sentence Hub and Spoke
  // uses for the same block, not "2 error-level findings listed" (UX-036).
  const blockedFinding = siteScore ? null : findings.find((f) => f.rule_id === 'crawl-blocked');
  const blockedLine = blockedFinding
    ? moduleEvidence.siteRefusedLine(String(JSON.stringify(blockedFinding.detail || '')).match(/\b(403|429|503)\b/)?.[1])
    : null;

  // What the score covers, in HTML pages (TA-5): thoughtworks' 85 describes
  // 2,663 of 10,516 HTML pages, 7,853 of which refused the crawler. Counting
  // every internal URL ("10 of 83 crawled pages", 73 of them images and files)
  // read as a coverage failure where there was none. Refusals are said apart.
  const found = affectedPageCounts?.found || null;
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const scoredOf = siteScore
    ? (found && found.html >= siteScore.denominator
      ? `${fmt(siteScore.denominator)} of ${fmt(found.html)} HTML page${found.html === 1 ? '' : 's'}`
      : `${fmt(siteScore.denominator)} HTML page${siteScore.denominator === 1 ? '' : 's'}`)
    : null;
  const refused = found && found.refused ? `${fmt(found.refused)} refused` : null;
  const day = evidenceDay(terminal.finished_at || terminal.created_at);

  return {
    ...module,
    status: displayRunStatus(terminal),
    scored: siteScore !== null,
    score: siteScore === null ? null : siteScore.score,
    scoreBasis: siteScore === null ? null : SITE_HEALTH_BASIS,
    coverage: scoredOf ? `${scoredOf} scored${refused ? ` (${refused})` : ''}` : null,
    // The card contract's visible line: which crawl, and what the score covers.
    // "Crawl of 30 Sep · 1,704 of 1,850 HTML pages · 7,853 refused".
    evidenceLine: [
      day ? `${terminal.status === 'stopped' ? 'Stopped crawl' : 'Crawl'} of ${day}` : null,
      scoredOf,
      refused,
    ].filter(Boolean).join(' · ') || null,
    // What costs points, counted the way the score counts it. The raw finding
    // counts ("7,863 error-level findings" on thoughtworks, where 9 pages carry
    // an error that costs points) stay in the detail line, labelled as listed.
    headline: siteScore
      ? (siteScore.affected.error
        ? `${siteScore.affected.error.toLocaleString('en-US')} ${siteScore.affected.error === 1 ? 'page loses' : 'pages lose'} points to errors`
        : siteScore.affected.warning
          ? `${siteScore.affected.warning.toLocaleString('en-US')} ${siteScore.affected.warning === 1 ? 'page loses' : 'pages lose'} points to warnings`
          : 'No error or warning on an audited page')
      : blockedLine
      ? blockedLine
      : errors
        ? `${errors} error-level ${errors === 1 ? 'finding' : 'findings'} listed`
        : warnings
          ? `${warnings} warning-level ${warnings === 1 ? 'finding' : 'findings'} listed`
          : 'No error or warning findings',
    // Anchored to a named crawl.
    //
    // A project accumulates crawls — the live one has six completed, with warning
    // counts of 310, 311, 309, 308, 253 and 314 — and this card reads the newest.
    // Without saying which, opening any other run from the activity list shows
    // different numbers for what looks like the same audit, and the product
    // appears to disagree with itself. It never did; it just never said.
    detail: [
      pages === null
        ? `${results.toLocaleString('en-US')} URL${results === 1 ? '' : 's'} checked`
        : `${pages.toLocaleString('en-US')} page${pages === 1 ? '' : 's'} crawled`
          + (external ? ` · ${external.toLocaleString('en-US')} external link${external === 1 ? '' : 's'} checked` : ''),
      `${errors} error · ${warnings} warning · ${notices} notice findings listed`,
      crawlLabel(terminal),
    ].filter(Boolean).join(' · '),
    updatedAt: terminal.finished_at || terminal.created_at,
    runId: terminal.id,
    evidence: {
      counts: { error: errors, warning: warnings, notice: notices, info: Number(counts.info) || 0 },
      // Kept distinct: pagesCrawled is what maxUrlsPerCrawl caps, resultCount is
      // every stored row including outbound link checks.
      pagesCrawled: pages,
      // The pages the score is the average of — audited internal 2xx HTML pages.
      // The (i) quoted pages CRAWLED here: thoughtworks read "the average across
      // all 10,000 pages" when 2,663 were scored.
      pagesScored: siteScore ? siteScore.denominator : null,
      // The HTML pages found inside the budget and how many refused us (TA-5).
      htmlPagesFound: found ? found.html : null,
      pagesRefused: found ? found.refused : null,
      externalChecked: external,
      resultCount: results,
      robotsStatus: terminal.summary?.robotsStatus || null,
      topFindings: top,
    },
  };
}

/**
 * The Tech Audit card, saying which checks this client has hidden: they are
 * out of its score and counts (hiddenChecks.js), and a reader comparing it with
 * an unfiltered export has to be told why the numbers differ. Unchanged when
 * nothing is hidden.
 *
 * `scoreWithHidden` is the same crawl scored with the hidden checks counted
 * (crawlHealthWithin with includeHidden). With it the card states the
 * counter-figure in `adjustmentNote`, which the card shows in the default view
 * (TA-3): Eventgroove's 82 is 29 with its three hidden checks, and a note in
 * the hidden detail line was the only trace of it.
 */
function withHiddenChecks(card, hidden, { scoreWithHidden = null } = {}) {
  const ids = hiddenChecks.hiddenRuleIds(hidden);
  if (!card || !ids.length) return card;
  const n = `${ids.length} check${ids.length === 1 ? '' : 's'} hidden`;
  const note = `${n} — excluded from this score`;
  const scored = card.scored && Number.isFinite(card.score);
  const withThem = Number.isFinite(scoreWithHidden) ? Math.round(scoreWithHidden) : null;
  let adjustmentNote = note;
  if (scored && withThem !== null) {
    const lift = Math.round(card.score) - withThem;
    adjustmentNote = lift === 0
      ? `${n} (no change to the score)`
      : `${n} (${lift > 0 ? '+' : '−'}${Math.abs(lift)} point${Math.abs(lift) === 1 ? '' : 's'}; ${withThem} with them)`;
  }
  return {
    ...card,
    hiddenChecks: ids,
    hiddenChecksNote: note,
    scoreWithHidden: scored ? withThem : null,
    adjustmentNote,
    detail: card.detail ? `${card.detail} · ${note}` : note,
  };
}

/**
 * The Tech Audit score of `run` with the project's hidden checks counted, or
 * null when it cannot be had in time. Only asked for when something is hidden.
 */
async function techScoreWithHidden(run, waitMs = CRAWL_HEALTH_WAIT_MS) {
  if (!run) return null;
  const { htmlPages, affected, pending } = healthInputs(await crawlHealthWithin(run.id, waitMs, { includeHidden: true }));
  if (pending) return null;
  const health = siteHealth(run, htmlPages, [], affected);
  return health && Number.isFinite(health.score) ? health.score : null;
}

/**
 * A card for a module that HAS stored evidence (project_module_runs).
 *
 * The score, if any, is the one the module itself computed and stored alongside
 * the methodology that produced it. Nothing is recomputed here and nothing is
 * averaged into existence: a module that does not score (on-page, competitor)
 * shows severity counts and an em dash, exactly as CrawlScope does.
 */
/**
 * One line, for a card.
 *
 * Cards are read at a glance, in a grid, next to five others. A note that runs to
 * six lines is not more informative there — it buries the findings underneath it
 * and makes every card a different height. The full text still travels as `note`
 * and is shown in full on the module's own page.
 */
function cardLine(text, max = 96) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length <= max) return clean;
  // Cut on a word, never mid-word, and mark that it was cut.
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * SEO and GEO sub-scores for one SEO & GEO run: each side's mean across the run's
 * scored pages, the same way the card's headline is the mean of page scores.
 * Reads only each page's stored score summary, never the full report. A page
 * saved before the split had it derived from its stored bars (withAxisScores),
 * so older runs show it too. Null when no page carries a breakdown.
 */
async function seoGeoSideScores(runId) {
  const { withAxisScores } = require('../../checks/seoGeoChecks');
  // The answerability check (T3) rides along: it gates the GEO side (geoGates in
  // seoGeoChecks.js), and without it a saved page would show its ungated GEO here
  // while its own report showed the gated one.
  const t3 = `(select jsonb_agg(c) from jsonb_array_elements(payload->'native'->'findings'->'checks') c
                where c->>'id' = 'T3') as checks`;
  // With the page's stored facts, so each page is read under today's rules
  // as the headline is (moduleEvidence.seoGeoPageRescore): a bot wall is left
  // out, and the sides come from today's scoring of the stored checks.
  const facts = `${moduleEvidence.seoGeoFactsSql('payload')} as "storedFacts"`;
  let source = await db.rows(
    `select score, payload->'native'->'findings'->'scores' as scores, ${t3}, ${facts}
       from project_module_page_runs
      where run_id = $1 and status = 'completed' and score is not null`,
    [runId]
  );
  // Only scored pages — the same set the run's headline averages
  // (moduleEvidence.aggregatePages), so a page left unscored (an error page)
  // is out of all three averages, not just one.
  source = source.filter((r) => r.scores);
  if (!source.length) {
    const own = await db.maybeOne(
      `select score, payload->'native'->'findings'->'scores' as scores, ${t3}, ${facts}
         from project_module_runs where id = $1`,
      [runId]
    );
    if (own?.scores) source = [own];
  }
  const sides = source.map(({ score, scores, checks, storedFacts }) => {
    const findings = storedFacts && Array.isArray(storedFacts.checks)
      ? { checks: storedFacts.checks, meta: { http_status: storedFacts.status ?? null, page_intent: storedFacts.intent ?? null } }
      : null;
    const r = moduleEvidence.seoGeoPageRescore(score, findings);
    if (r.unscored) return null;
    if (r.scores) return r.scores;
    return withAxisScores({ findings: { scores, checks: checks || [] } }).findings.scores;
  }).filter(Boolean);
  const mean = (key) => {
    const values = sides.map((s) => s?.[key]?.score).filter(Number.isFinite);
    return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
  };
  const seo = mean('seo');
  const geo = mean('geo');
  if (seo === null && geo === null) return null;

  // Each side's bars averaged across the same pages, and how many of them a cap
  // held down — so the report's site view can show WHY 53, not just 53, with
  // bars that add up to the score instead of three green bars beside a red one.
  const sideDetail = (key) => {
    const byBar = new Map();
    let capped = 0;
    const reasons = new Set();
    for (const page of sides) {
      const side = page?.[key];
      if (!side) continue;
      for (const b of side.buckets || []) {
        const entry = byBar.get(b.key) || { key: b.key, label: b.label, total: 0, n: 0, weight: b.weight };
        entry.total += Number(b.score) || 0;
        entry.n += 1;
        byBar.set(b.key, entry);
      }
      if (side.cap?.applied) {
        capped += 1;
        for (const r of side.cap.reasons || []) reasons.add(r.replace(/\d+(\.\d+)?\/10/, 'low'));
      }
    }
    return {
      buckets: [...byBar.values()].map((e) => ({ key: e.key, label: e.label, score: Math.round(e.total / e.n), weight: e.weight })),
      capped,
      capReasons: [...reasons],
    };
  };
  return { seo, geo, pages: sides.length, seoDetail: sideDetail('seo'), geoDetail: sideDetail('geo') };
}

const BLOCKED_STATUS_TEXT = 'Blocked — not measured';

/**
 * SEO & GEO and Agent Readiness: what the card's figure covers and when,
 * and whether the site refused the audit.
 *
 *   evidenceLine  "Homepage only · 9 Oct", "5 of 6 pages scored · 12 Oct"
 *                 (Agent Readiness: "Homepage · 16 Nov", "5 pages · 16 Nov")
 *   blocked       true when nothing was measured because the site refused or
 *                 walled the audit (moduleEvidence's re-score on read, or a
 *                 refused run's `reason`). No score; the overview verdict
 *                 reads it.
 *
 * The page counts come from the run's coverage line (`band`, rebuilt from its
 * pages on read by moduleEvidence.reconcilePageRun and the re-scores).
 */
function withPerPageEvidence(card, terminal) {
  if (!card || !terminal || !['seo_geo', 'agent_readiness'].includes(card.key)) return card;
  if (terminal.status === 'failed') return card;
  const day = evidenceDay(terminal.finished_at || terminal.created_at);
  const band = String(terminal.band || '').trim();
  const partial = band.match(/^(\d+) of (\d+) pages? scored$/);
  const all = band.match(/^(\d+) pages? audited$/);
  const homepage = /^Homepage audited$/.test(band) || (all && Number(all[1]) === 1) || (partial && Number(partial[2]) === 1);
  const isSeo = card.key === 'seo_geo';
  const covers = homepage
    ? (isSeo ? 'Homepage only' : 'Homepage')
    : partial
      ? `${partial[1]} of ${partial[2]} pages scored`
      : all
        ? `${all[1]} pages${isSeo ? ' scored' : ''}`
        : null;
  const out = { ...card, evidenceLine: [covers, day].filter(Boolean).join(' · ') || null };
  if (terminal.blocked || terminal.reason === 'site_blocked') {
    return {
      ...out,
      blocked: true,
      scored: false,
      score: null,
      scoreBasis: null,
      sideScores: undefined,
      statusText: BLOCKED_STATUS_TEXT,
      headline: BLOCKED_STATUS_TEXT,
      // Its findings described the refusal, not the site.
      evidence: null,
    };
  }
  return out;
}

/**
 * The AI Visibility card's evidence line, and its failed run's real cause
 * when the project has no questions (moduleEvidence `noQuestions`, AV-14).
 */
function withAiVisibilityEvidence(card, terminal) {
  if (!card || !terminal) return card;
  if (terminal.status === 'failed' && terminal.noQuestions) {
    return { ...card, headline: 'No questions written — redo setup', detail: cardLine(terminal.error) };
  }
  return terminal.evidenceLine ? { ...card, evidenceLine: terminal.evidenceLine } : card;
}

/**
 * Hub and Spoke: the card follows the analysis Content Architect is showing.
 *
 * The card read the last hub_spoke module run, while Content Architect shows the
 * project's saved full_analysis — and an analysis re-run or saved from Content
 * Architect itself writes that artifact without a module run. Gentle Dental's
 * card sat at 48 (a 9/25 run of 960 pages, whose analysis record no longer
 * exists) beside a 62 on the page (the 10/09 analysis of 193 pages).
 *
 * When the saved analysis is newer than the last completed run — or there is no
 * completed run — the card takes its figures from that analysis, by the same
 * formula both screens use (the mean of cluster health). Computed in the
 * database, so the dashboard never loads the whole analysis.
 */
async function freshHubSpokeTerminal(projectId, terminal) {
  const row = await db.maybeOne(
    `select ca.id as ca_id, a.updated_at,
            jsonb_array_length(coalesce(a.data->'clusters', '[]'::jsonb)) as clusters,
            jsonb_array_length(coalesce(a.data->'pages', '[]'::jsonb)) as pages,
            jsonb_array_length(coalesce(a.data->'unassignedPages', '[]'::jsonb)) as unassigned,
            (select round(avg(coalesce((c->>'health')::numeric, 0)))
               from jsonb_array_elements(coalesce(a.data->'clusters', '[]'::jsonb)) c)::int as mean_health,
            (select count(*) from jsonb_array_elements(coalesce(a.data->'clusters', '[]'::jsonb)) c
              where (c->>'isGap')::boolean)::int as gaps,
            -- Which health formula made it (fullAnalysis.js healthVersion; absent
            -- = v1), and which page selection: what the change chip compares.
            a.data->>'healthVersion' as health_version,
            coalesce(a.data->'selection'->'summary'->>'version', a.data->'selection'->>'version') as selection_version,
            a.data->'selection'->'summary'->>'scope' as selection_scope
       from content_architect_projects ca
       join content_architect_artifacts a on a.project_id = ca.id and a.kind = 'full_analysis'
      where ca.platform_project_id = $1`,
    [projectId]
  );
  if (!row || !row.clusters || !Number.isFinite(row.mean_health)) return terminal;

  const savedAt = Date.parse(row.updated_at);
  const runAt = Date.parse(terminal?.finished_at || terminal?.created_at || '');
  // A completed run at least as new as the saved analysis is that analysis
  // (the runner saves it just before closing the run), so the card is current.
  if (terminal?.status === 'completed' && Number.isFinite(runAt) && runAt >= savedAt - 60_000) return terminal;

  const day = new Date(row.updated_at).toISOString().slice(0, 10);
  return {
    ...(terminal || {}),
    status: 'completed',
    score: row.mean_health,
    score_max: 100,
    score_basis: 'the mean of every cluster\u2019s health in the Content Architect analysis',
    band: `${row.clusters} cluster${row.clusters === 1 ? '' : 's'}`
      + (row.unassigned ? ` · ${row.unassigned} page${row.unassigned === 1 ? '' : 's'} not in any topic` : ''),
    counts: {},
    findings: [],
    error: null,
    interrupted: null,
    cardNote: null,
    note: `From the Content Architect analysis saved ${day}: ${row.pages} page(s), ${row.clusters} cluster(s), `
      + `${row.gaps} with no hub, ${row.unassigned} unassigned.`,
    reportRef: row.ca_id,
    finished_at: row.updated_at,
    created_at: row.updated_at,
    // The analysis's own facts, for the evidence line, the method check and
    // the change chip (moduleRunFacts' shape). The run row it spreads over
    // is older than this analysis and describes another one.
    analysisFacts: {
      pagesAnalyzed: Number(row.pages) || 0,
      clusterCount: Number(row.clusters) || 0,
      healthVersion: row.health_version === null || row.health_version === undefined ? null : Number(row.health_version),
      selectionVersion: row.selection_version ?? null,
      scope: row.selection_scope ?? null,
    },
  };
}

// ── Hub and Spoke: which formula, what it covers, and a run in flight ──────

/**
 * The cluster health formula a Hub and Spoke result was made with: the stamp
 * (analysis or run payload `healthVersion`) when there is one; otherwise the
 * v2 runner's basis names "(v2)", and anything else was made with v1. Health is
 * stored when an analysis is made and never recomputed (HS-02).
 */
function hubSpokeMethodVersion({ healthVersion = null, basis = null } = {}) {
  const v = Number(healthVersion);
  if (healthVersion !== null && healthVersion !== undefined && Number.isFinite(v) && v > 0) return v;
  return /\(v2\)/.test(String(basis || '')) ? 2 : 1;
}

/** A terminal's facts: the fresh analysis's when the card reads one, else its run's. */
function hubSpokeFactsOf(terminal, runFacts) {
  if (!terminal) return null;
  if (terminal.analysisFacts) return { ...terminal.analysisFacts, basis: terminal.score_basis || null };
  return runFacts?.get(String(terminal.id)) || { basis: terminal.score_basis || null };
}

const HUB_SPOKE_EARLIER_METHOD = 'Scored with the earlier method; re-run for the current one';

/**
 * The Hub and Spoke card's evidence line, method version and archived-topics
 * counter-figure, from the terminal it was built from. `facts` is
 * hubSpokeFactsOf for that terminal. Unchanged without a score.
 *
 *   evidenceLine    "Analysis of 16 Nov · 290 pages in 24 topics"
 *   methodVersion   the formula the score was made with; with methodCurrent
 *                   false the card is not explained with today's formula, and
 *                   methodNote says so (HS-02)
 *   adjustmentNote  "3 topics archived (74; 69 with them)" (HS-11)
 */
function withHubSpokeEvidence(card, terminal, facts) {
  if (!card || !terminal || !(card.scored && Number.isFinite(card.score))) return card;
  const { CLUSTER_HEALTH_VERSION } = require('../contentArchitect/config');
  const day = evidenceDay(terminal.finished_at || terminal.created_at);
  const archived = Number(terminal.archivedClusterCount) || 0;
  // With topics archived the figures are the filtered analysis's
  // (archivedClusters.applyToRun), not the stored run's.
  const pages = archived && Number.isFinite(terminal.pagesAnalyzed) ? terminal.pagesAnalyzed : facts?.pagesAnalyzed;
  const topics = archived && Number.isFinite(terminal.clusterCount) ? terminal.clusterCount : facts?.clusterCount;
  const covers = Number.isFinite(pages) && Number.isFinite(topics)
    ? `${pages.toLocaleString('en-US')} page${pages === 1 ? '' : 's'} in ${topics.toLocaleString('en-US')} topic${topics === 1 ? '' : 's'}`
    : null;
  const methodVersion = hubSpokeMethodVersion({ healthVersion: facts?.healthVersion, basis: facts?.basis || terminal.score_basis });
  const methodCurrent = methodVersion === CLUSTER_HEALTH_VERSION;
  const out = {
    ...card,
    evidenceLine: [day ? `Analysis of ${day}` : null, covers].filter(Boolean).join(' · ') || null,
    methodVersion,
    methodCurrent,
    ...(methodCurrent ? {} : { methodNote: HUB_SPOKE_EARLIER_METHOD }),
  };
  if (archived) {
    const phrase = `${archived} topic${archived === 1 ? '' : 's'} archived`;
    const withThem = Number.isFinite(terminal.scoreWithArchived) ? terminal.scoreWithArchived : null;
    out.scoreWithArchived = withThem;
    out.adjustmentNote = withThem === null
      ? `${phrase} — left out of this score`
      : `${phrase} (${Math.round(card.score)}; ${withThem} with them)`;
  }
  return out;
}

/**
 * The Hub and Spoke card while a run is in flight: the last result keeps its
 * score, named as the last result (HS-03). The per-page wording ("Auditing the
 * first page") never fitted a module that audits no pages, and with runs queued
 * back to back during a crawl the card had no number most of the day. Null
 * when there is no scored result to keep — the caller builds the usual card.
 */
function hubSpokeInFlightCard(module, entry) {
  const inFlight = entry?.inFlight;
  const terminal = entry?.terminal;
  if (!inFlight || !terminal || !['completed', 'completed_with_errors'].includes(terminal.status)
    || terminal.reportMissing || terminal.score === null || terminal.score === undefined
    || !Number.isFinite(Number(terminal.score))) return null;
  const last = evidenceCard(module, { terminal });
  if (!last.scored) return null;
  const queued = inFlight.status === 'queued';
  return {
    ...last,
    status: queued ? 'queued' : 'running',
    reRunInProgress: true,
    detail: [`${queued ? 'Re-analysis queued' : 'Re-analysing'} — showing the last result until it finishes`, last.detail]
      .filter(Boolean).join(' · '),
    updatedAt: last.updatedAt,
    moduleRunId: inFlight.id,
    inFlightRunId: inFlight.id,
    lastRunId: terminal.id,
  };
}

/**
 * AI Visibility: the card shows the score the AI Visibility report shows.
 *
 * The run stores v1's score (scoring.summarise) when it finishes; the report
 * scores the same answers with report.js's composite (named 40, position 25,
 * sentiment 20, cited 15), re-matched against the current brand and
 * competitors. Two formulas, so Gentle Dental's card read 43 beside a 47.
 * The card now takes the report's own number from the same builder the report
 * route uses (aiVisibilityLite/routes.js buildLiveReport). Kept for five
 * minutes per project and run — the dashboard polls, and the report is a
 * second or two to build.
 */
const liveAivCache = new Map();
async function liveAiVisibilityTerminal(projectRow, terminal, { inFlight = null } = {}) {
  if (!terminal || terminal.status !== 'completed') return terminal;
  // Keyed by the newest finished run AND the project's live-report version
  // (aiVisibilityLite/liveVersion.js: bumped when a run ends, a question or the
  // setup changes, or stored answers are re-read), so the card never shows a
  // figure older than the report beside it. And by the run in flight, if one
  // is: a figure built while it measures is never served as the finished one.
  // (buildLiveReport leaves an unfinished run's answers out either way, so
  // mid-run the card shows the last finished figures.)
  const liveVersion = require('../aiVisibilityLite/liveVersion');
  const key = `${projectRow.id}:${terminal.id}:${terminal.finished_at || ''}:${liveVersion.current(projectRow.id)}`
    + `:${inFlight?.id || ''}`;
  const hit = liveAivCache.get(key);
  let value = hit && Date.now() - hit.at < 5 * 60_000 ? hit.value : undefined;
  if (value === undefined) {
    const { buildLiveReport } = require('../aiVisibilityLite/routes');
    const live = await buildLiveReport(projectRow, { budget: false });
    const v = live?.built?.headline?.score?.value;
    const named = live?.built?.headline?.namedRate?.value;
    value = {
      score: Number.isFinite(v) ? Math.round(v) : null,
      named: Number.isFinite(named) ? named : null,
      built: Boolean(live?.built),
      // The report was read (with or without numbers): its answer is final.
      consulted: Boolean(live),
      answers: Number(live?.built?.meta?.answersMeasured) || 0,
      enginesMeasured: Number(live?.built?.meta?.enginesMeasured) || 0,
      enginesAsked: Number(live?.built?.meta?.enginesAsked) || 0,
      enginesUnavailable: live?.built?.meta?.enginesUnavailable || [],
      latestRunFailed: live?.built?.meta?.latestRunFailed || [],
      latestRunAt: live?.built?.meta?.latestRun?.at || null,
      // Where the report's window ends: the card's figure is "to" this day.
      windowTo: live?.built?.meta?.period?.to || null,
      stale: live?.profileStale || null,
    };
    // One entry per project: an older key can never be read again.
    for (const k of liveAivCache.keys()) if (k.startsWith(`${projectRow.id}:`)) liveAivCache.delete(k);
    liveAivCache.set(key, { at: Date.now(), value });
  }
  const out = { ...terminal };
  // The profile is about the project's previous domain: nothing on file
  // measures this business, so there is no score and no share.
  if (value.stale) {
    out.score = null;
    out.score_basis = null;
    out.metric = {
      value: null,
      display: '—',
      unit: `profile built for ${value.stale.builtFor || 'the previous domain'} — rebuild it`,
      tag: 'Profile out of date',
    };
    // The run's findings are about that other site too; the downloads and the
    // executive summary read this to leave them out.
    out.profileStale = { builtFor: value.stale.builtFor || null };
    return out;
  }
  // When the report could be read, its score is the card's score \u2014 including
  // no score at all. Keeping the stored run score when the report had nothing
  // let a September 0 keep feeding Riccobene's dashboard while its card read "\u2014".
  if (value.consulted) {
    out.score = value.score;
    out.score_basis = value.score === null
      ? null
      : 'the AI Visibility report\u2019s score: named in answers 40%, position 25%, sentiment 20%, cited 15%';
  }
  // "To 22 Sep · 60 answers · 3 engines": the window the figure covers and what
  // it rests on, on the card itself; engines that answered nothing show as
  // "1 of 3 engines" (AV-5, AV-11).
  if (value.consulted && value.built) out.evidenceLine = aivEvidenceLine(value);
  // What the figure rests on: how many answers, from how many engines.
  if (value.consulted && value.enginesAsked) {
    // Silent all period and failed on the latest run are different claims,
    // and a model is never both counted and called unavailable.
    const latestFailed = value.latestRunFailed || [];
    const latestT = value.latestRunAt ? Date.parse(value.latestRunAt) : NaN;
    const latestDay = Number.isFinite(latestT)
      ? new Date(latestT).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
      : null;
    out.coverage = `${value.answers} answer${value.answers === 1 ? '' : 's'} from `
      + `${value.enginesMeasured} of ${value.enginesAsked} AI engines`
      + (value.enginesUnavailable.length || latestFailed.length ? ' answered in this period' : '')
      + (value.enginesUnavailable.length ? `; ${value.enginesUnavailable.join(', ')} answered nothing` : '')
      + (latestFailed.length
        ? `; ${latestFailed.join(', ')} failed on the latest run${latestDay ? ` (${latestDay})` : ''}`
        : '');
  }
  // The dashboard shows this module as a percentage: the share of AI answers
  // that name the brand \u2014 the report's "Mentioned in AI answers" figure.
  // Not below the report's own floor: "0%" from 3 answers has a 95% range of
  // 0-56% and read "Rarely named" (AV-6).
  if (value.named !== null && value.answers < AIV_MIN_ANSWERS) {
    out.metric = {
      value: null,
      display: '—',
      unit: `${value.answers} answer${value.answers === 1 ? '' : 's'} — too few`,
      tag: 'Too few answers',
    };
  } else if (value.named !== null) {
    out.metric = { value: value.named * 100, display: pctDisplay(value.named * 100), unit: 'of AI answers', tag: 'Measured' };
  } else if (value.built) {
    // The report reads the last 30 days, and this project's answers are older.
    out.metric = { value: null, display: '—', unit: 'no AI answers in the last 30 days', tag: 'Re-run due' };
  }
  return out;
}

// The report's floor for a headline (aiVisibilityLite/report.js
// MIN_MEASURED_FOR_SCORE): below it the card shows no percentage.
const AIV_MIN_ANSWERS = 10;

/** "To 22 Sep · 60 answers · 3 engines"; "… · 1 of 3 engines" when some answered nothing. */
function aivEvidenceLine({ windowTo = null, answers = 0, enginesMeasured = 0, enginesAsked = 0 } = {}) {
  const day = evidenceDay(windowTo);
  const n = Number(answers) || 0;
  const engines = enginesAsked
    ? (enginesMeasured < enginesAsked
      ? `${enginesMeasured} of ${enginesAsked} engines`
      : `${enginesAsked} engine${enginesAsked === 1 ? '' : 's'}`)
    : null;
  return [day ? `To ${day}` : null, `${n} answer${n === 1 ? '' : 's'}`, engines].filter(Boolean).join(' · ');
}

/**
 * The AI Visibility card when its profile was built for the project's previous
 * site (liveAiVisibilityTerminal set `profileStale`): the dashboard's own shape
 * \u2014 the out-of-date metric in place of a score, no headline tally, no evidence
 * \u2014 for the module panel, so the two screens agree (UX-108).
 */
function aivProfileStaleCard(card, terminal) {
  if (!card || !terminal?.profileStale) return card;
  return {
    ...card,
    scored: false,
    score: null,
    scoreBasis: null,
    metric: terminal.metric || card.metric || null,
    headline: null,
    detail: null,
    evidence: null,
    profileStale: terminal.profileStale,
  };
}

/** 5.4% under 10, 28% above \u2014 the precision a reader can use. */
function pctDisplay(pct) {
  return `${pct < 10 ? (Math.round(pct * 10) / 10) : Math.round(pct)}%`;
}

/**
 * Competitor Research as a percentage: this site's organic traffic as a share
 * of the strongest tracked competitor's, plus where it ranks among them. The
 * same ratio competitorTrafficScore turns into the 0-100, without the rounding.
 *
 * @param {Array<{domain:string,isClient:boolean,traffic:number}>} domains
 */
function competitorMetric(domains) {
  // A missing or zero figure is "no data" (moduleRunners.knownTraffic), never a
  // 0 — a rival nobody could measure made Cabinet "Leading — 563 vs 0".
  const { knownTraffic, competitorUnmeasured } = require('./moduleRunners');
  const unmeasured = competitorUnmeasured(domains);
  if (unmeasured) {
    return {
      value: null,
      display: '—',
      unit: `no traffic data for ${unmeasured.join(', ')}`,
      tag: 'Not measured',
    };
  }
  const rows = (domains || [])
    .map((d) => ({ ...d, traffic: knownTraffic(d.traffic) }))
    .filter((d) => d.traffic !== null);
  const client = rows.find((d) => d.isClient);
  const rivals = rows.filter((d) => !d.isClient);
  if (!client || !rivals.length) return null;
  const strongest = rivals.reduce((best, d) => (d.traffic > best.traffic ? d : best), rivals[0]);
  const position = [...rows].sort((a, b) => b.traffic - a.traffic).indexOf(client) + 1;
  const ordinal = (n) => {
    const teen = n % 100 >= 11 && n % 100 <= 13;
    return `${n}${(!teen && { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10]) || 'th'}`;
  };
  const rank = `${ordinal(position)} of ${rows.length} tracked`;
  if (!strongest.traffic) {
    return { value: 100, display: 'Leading', unit: 'ahead of every tracked competitor', rank, tag: 'Market position' };
  }
  const pct = (client.traffic / strongest.traffic) * 100;
  return { value: Math.min(100, pct), display: pctDisplay(pct), unit: `of ${strongest.domain}\u2019s traffic`, rank, tag: 'Market position' };
}

/** A stored competitor run's domains, in competitorMetric's shape. */
async function competitorRunDomains(runId) {
  const row = await db.maybeOne(
    `select payload->'domains' as domains from project_module_runs where id = $1`,
    [runId],
  );
  return (row?.domains || []).map((d) => ({
    domain: d.domain, isClient: Boolean(d.isClient), traffic: d.organicTraffic ?? null,
  }));
}

/** competitorMetric over a stored competitor run's payload. */
async function competitorRunMetric(runId) {
  return competitorMetric(await competitorRunDomains(runId));
}

/**
 * Why the automatic competitor search found nobody, from the run that tried
 * (moduleRunners.autoDiscoverCompetitors' note), or null when it did not run
 * or did not fail: "Semrush answered 403." — said on the card instead of
 * offering the search again (CR-16).
 */
function discoveryFailure(terminal) {
  const note = String(terminal?.note || '');
  if (!terminal || terminal.status === 'completed') return null;
  const failed = note.match(/^Auto-discovery found no competitors: ([\s\S]*?)\s*$/);
  if (failed) return `${failed[1].replace(/\.?\s*$/, '')}.`;
  if (/^Auto-discovery found no competitor candidates/.test(note)) return 'it found no competitor candidates for this site.';
  const unsaved = note.match(/^Auto-discovery found \d+ candidate\(s\), but none could be saved/);
  return unsaved ? 'it found candidates, but none could be saved.' : null;
}

function evidenceCard(module, entry) {
  const terminal = entry?.terminal || null;
  const inFlight = entry?.inFlight || null;
  const progress = entry?.progress || null;

  // A run in flight is the most useful thing this card can say, and it used to be
  // reported only when there was no earlier run to show instead. So a module that
  // had failed last week and was working right now displayed "Run failed" for the
  // twenty minutes it took to succeed — the card looked broken exactly while it
  // was working, and the only way to know otherwise was to query the database.
  //
  // The previous result is not thrown away: it is named underneath, because
  // "running, and last time it failed" is different from "running for the first
  // time" and a reader deserves both.
  if (inFlight) {
    const done = Number(progress?.done) || 0;
    const failedPages = Number(progress?.failed) || 0;
    const started = inFlight.started_at || inFlight.created_at;

    // Queued is not running. A run that starts itself when a project's domains
    // are set up (moduleRunners/competitorAutostart) sits at 'queued' for its
    // coalescing window before a worker claims it, and saying "running" for
    // that minute would be the same kind of lie as reporting a stalled crawl as
    // alive: somebody watching for output would conclude it was broken.
    //
    // Read from `status` rather than from `scheduled_for`, which would be the
    // more precise source and is deliberately not selected: it is a 0019
    // column, and a deployment that has not applied 0019 must still be able to
    // load its dashboard.
    const queued = inFlight.status === 'queued';

    // The crawl this run is following, when it is following one. A run with zero
    // pages audited has two completely different explanations — the crawl has not
    // started yet, or it started and something is wrong — and the card used to
    // say "Starting the first page" for both, which is only true of one of them.
    const followed = entry?.followedCrawl || null;

    // The average of the pages finished so far, shown live rather than withheld
    // until the run ends. It said "this module reports findings, not a 0-100
    // score" for twenty-eight minutes while computing a score per page.
    //
    // Null for On-Page, which genuinely has no rubric: a running average of
    // nothing is not zero.
    const runningMean = Number.isFinite(Number(progress?.mean)) && progress?.mean !== null
      ? Number(progress.mean)
      : null;
    const scoredPages = Number(progress?.scored) || 0;

    return {
      ...module,
      status: queued ? 'queued' : 'running',
      scored: runningMean !== null,
      score: runningMean,
      // Every score on this dashboard carries the basis it was computed from, and
      // a moving one has to say that it is moving.
      scoreBasis: runningMean === null
        ? null
        : `Mean of the ${scoredPages} page${scoredPages === 1 ? '' : 's'} scored so far. `
          + 'This run is still going, so it will move.',
      headline: done
        ? (runningMean !== null
          // The number first, the way a finished card reads, so the two do not
          // look like different kinds of result.
          ? `${runningMean}/100 · ${done} page${done === 1 ? '' : 's'} so far`
          : `Running · ${done} page${done === 1 ? '' : 's'} audited`)
        : queued
          ? `${module.label} queued`
          : followed?.state === 'pending'
            ? 'Waiting for the crawl to start'
            : followed?.state === 'stalled'
              ? 'The crawl it is following has stopped'
              : `${module.label} running`,
      // No percentage. The denominator moves while the crawl is still finding
      // pages, and a percentage of an unknown total is a made-up number.
      detail: [
        done
          ? `${done} page${done === 1 ? '' : 's'} audited so far`
          : queued
            ? (inFlight.trigger === 'auto_setup'
              ? 'Started by itself when this project’s domains were set up. '
                + 'It begins shortly, and covers every competitor tracked by then.'
              : 'Waiting for a worker to pick it up.')
          // Each of these says what is actually happening, so nobody has to read
          // the database to find out why nothing has been audited yet.
          : followed?.state === 'pending'
            ? 'These audits run on the pages the crawl finds, and it is still queued. '
              + 'Nothing has been audited yet because there is nothing to audit yet.'
            : followed?.state === 'stalled'
              ? `The crawl stopped responding ${followed.silentMinutes} minute(s) ago, so no `
                + 'pages are arriving. It is reclaimed automatically within ten minutes.'
              : 'Auditing the first page',
        failedPages ? `${failedPages} page${failedPages === 1 ? '' : 's'} failed` : null,
        terminal
          ? (terminal.status === 'failed'
            ? 'The previous run failed; this one replaces it.'
            : 'Findings below are from the previous run until this one finishes.')
          : null,
      ].filter(Boolean).join(' · '),
      updatedAt: started,
      moduleRunId: inFlight.id,
      // Kept so the report can be opened mid-run and show the pages already done.
      inFlightRunId: inFlight.id,
      progress: { done, failed: failedPages, scored: scoredPages, mean: runningMean },
      // So the client can distinguish "waiting" from "working" without parsing
      // the headline it was given.
      waitingOnCrawl: followed?.state === 'pending' || followed?.state === 'stalled',
      note: null,
      reportRef: terminal?.reportRef || null,
      error: null,
      // The previous run's evidence, explicitly labelled as previous above. Null
      // when the last run failed, for the same reason a failed card carries none.
      evidence: terminal && terminal.status !== 'failed' && Array.isArray(terminal.findings)
        ? {
          counts: terminal.counts || {},
          topFindings: [],
          findingCount: terminal.findings.length,
          targetUrl: terminal.target_url,
          scoreBasis: terminal.score_basis || null,
          fromPreviousRun: true,
        }
        : null,
    };
  }

  if (!terminal) {
    return {
      ...module,
      status: inFlight ? 'running' : 'not_run',
      scored: false,
      score: null,
      headline: inFlight ? `${module.label} running` : 'Not run for this project yet',
      detail: inFlight
        ? 'Findings appear here as soon as the run finishes.'
        : `Run it to store ${module.label.toLowerCase()} evidence against this project.`,
      updatedAt: inFlight?.started_at || null,
      moduleRunId: inFlight?.id || null,
      evidence: null,
    };
  }

  const counts = terminal.counts || {};
  const errors = Number(counts.error) || 0;
  const warnings = Number(counts.warning) || 0;
  const notices = Number(counts.notice) || 0;
  const findings = Array.isArray(terminal.findings) ? terminal.findings : [];

  const score = terminal.score === null || terminal.score === undefined
    ? null
    : Number(terminal.score);
  const scored = Number.isFinite(score);

  // Guard against a non-string band reaching a headline as "[object Object]" or
  // as raw JSON — one module already stored a { label, blurb } object here.
  const band = typeof terminal.band === 'string' && terminal.band.trim()
    ? (terminal.band.trim().startsWith('{') ? null : terminal.band.trim())
    : null;

  const top = [...findings]
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || b.count - a.count)
    .slice(0, 4)
    .map((f) => ({
      ruleId: f.ruleId,
      title: f.title,
      severity: f.severity,
      category: f.category,
      count: f.count,
    }));

  // 'insufficient_data' is a real answer, not a failure: the module ran and
  // found it had nothing to measure. Saying "no competitors tracked" beats
  // showing a zero.
  const insufficient = terminal.status === 'insufficient_data';

  return {
    ...module,
    status: terminal.status === 'completed' && errors > 0 ? 'completed_with_errors' : terminal.status,
    scored,
    score: scored ? score : null,
    scoreBasis: terminal.score_basis || null,
    // What the score rests on (AI Visibility: answers and engines).
    coverage: terminal.coverage || null,
    band,
    // A failed run gets its own headline. Without this it fell through to the
    // zero-counts branch and announced "No error or warning findings" — which
    // reads as a clean bill of health for a run that never produced one.
    headline: terminal.status === 'failed'
      ? (terminal.setupFailed ? 'Setup failed' : 'Run failed')
      // The run finished but its report is gone (moduleEvidence.hubSpokeReportMissing).
      : terminal.reportMissing
      ? 'Re-run needed'
      : insufficient
      ? 'Nothing to measure yet'
      : scored
        ? `${Math.round(score)}/${Number(terminal.score_max) || 100}${band ? ` · ${band}` : ''}`
        : errors
          ? `${errors} error-level ${errors === 1 ? 'finding' : 'findings'}`
          : warnings
            ? `${warnings} warning-level ${warnings === 1 ? 'finding' : 'findings'}`
            : 'No error or warning findings',
    // The module's own note first: it names what is missing and what to do about
    // it. The generic sentences below are the fallback for a run that recorded no
    // explanation, not the default.
    // A run that was interrupted says so in a chip, not in a paragraph.
    partial: Boolean(terminal.interrupted === 'true' || terminal.interrupted === true),
    detail: terminal.status === 'failed'
      ? cardLine(terminal.error) || 'The run failed without recording a reason.'
      : terminal.cardNote
      ? cardLine(terminal.cardNote)
      : terminal.note
      ? cardLine(terminal.note)
      : insufficient
        ? (terminal.findings?.length
          ? `${terminal.findings.length} recorded, but no comparison is possible yet.`
          : 'The module ran and found nothing it could measure for this project.')
        : [
          terminal.target_url ? `Audited ${terminal.target_url}` : null,
          `${errors} error`,
          `${warnings} warning`,
          `${notices} notice`,
        ].filter(Boolean).join(' · '),
    updatedAt: terminal.finished_at || terminal.created_at,
    moduleRunId: terminal.id,
    note: terminal.note || null,
    // The id this module's own report is keyed by, when it has one. The card's
    // Open button uses it to go straight to that report.
    reportRef: terminal.reportRef || null,
    error: terminal.status === 'failed' ? terminal.error : null,
    // A failed run measured nothing, so it has no evidence — and an evidence
    // block full of zeros is the exact mistake §16.11 forbids: the card rendered
    // "0 errors, 0 warnings" for a run that never produced a finding, which reads
    // as a clean bill of health for an audit that did not happen. It also made
    // `evidence` truthy, so the button promised "View report" for a report that
    // does not exist.
    needsRerun: Boolean(terminal.reportMissing),
    evidence: terminal.status === 'failed' || terminal.reportMissing || (insufficient && !findings.length) ? null : {
      counts: {
        error: errors, warning: warnings, notice: notices, info: Number(counts.info) || 0,
      },
      topFindings: top,
      findingCount: findings.length,
      targetUrl: terminal.target_url,
      scoreBasis: terminal.score_basis || null,
    },
  };
}

/** A module with nothing project-scoped to read yet. Says so, and says why. */
function pendingCard(module) {
  return {
    ...module,
    status: 'not_run',
    scored: false,
    score: null,
    headline: 'Not connected to this project yet',
    detail: `This module runs standalone today. Project-scoped evidence lands in ${module.pendingPhase}.`,
    updatedAt: null,
    runId: null,
    evidence: null,
  };
}

/**
 * Composite: the mean of the modules that actually produced a score. With none
 * scored — which is today's state — it is null, not zero, and carries the count
 * so the UI can say "0 of 6 modules scored" instead of showing a 0/100 ring
 * that reads as a catastrophic site (PRD §5.2: no single master score, and
 * §16.11: never coerce missing into zero).
 */
// The site-quality modules the overall number averages, equally weighted.
// Competitor Research and AI Visibility are context — market share and brand
// reach — not quality: in a plain mean of all six they drove 89% of the
// overall number's variation and SEO & GEO 0%, ranking brands by size.
const QUALITY_MODULES = ['technical', 'seo_geo', 'agent_readiness', 'hub_spoke'];

function buildComposite(modules) {
  const quality = modules.filter((m) => QUALITY_MODULES.includes(m.key));
  // A score read from the site's refusal (`blocked`, 8x8's SEO & GEO 45 from an
  // HTTP 429 page) or a card whose analysis is gone ("Re-run needed") does not
  // describe the site, so it is not averaged in.
  const scored = quality.filter((m) => m.scored && Number.isFinite(m.score) && m.blocked !== true && !m.needsRerun);
  if (!scored.length) {
    return { value: null, scoredModules: 0, totalModules: quality.length, status: 'insufficient_data', basis: COMPOSITE_BASIS };
  }
  const mean = scored.reduce((sum, m) => sum + m.score, 0) / scored.length;
  return {
    value: Math.round(mean),
    scoredModules: scored.length,
    totalModules: quality.length,
    status: scored.length === quality.length ? 'complete' : 'partial',
    basis: COMPOSITE_BASIS,
  };
}

const COMPOSITE_BASIS = 'The average of the site-quality scores — Tech Audit, SEO & GEO, Agent Readiness and '
  + 'Hub & Spoke — weighted equally. Competitor Research and AI Visibility are market context and are not in it.';

/**
 * @param {object} params
 * @param {object} params.access resolved by services/projectAccess.requireProject
 */
// ── The competitor card, from the comparison that has already been run ──────
//
// The competitor module is METERED — a client with four rivals is close to
// 10,000 SEMrush units — which is why "Run Full Audit" leaves it out. So on a
// project whose analyst has already run the Competitor Research screen, the
// dashboard card said "Not run for this project yet" while a complete
// comparison, captured the same day, sat in that module's own store.
//
// Two stores, one measurement: project_module_runs holds runs started FROM a
// project, and the competitor module keeps its own client records keyed by
// domain. Nothing joined them, so the card reported the absence of a row rather
// than the absence of data.
//
// The score here is the module's own competitorTrafficScore over the module's
// own snapshot — imported, not reimplemented, so a card built this way and a
// card built from a real project run cannot disagree about what the number
// means. What differs is provenance, and the card says so: `source` marks it as
// read from the tool, and `runnable` stays true because running it against the
// project is still what stores it as project evidence.
// Bare host for comparing competitor sets.
function competitorHostKey(v) {
  return String(v || '').toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/:?#].*$/, '').trim();
}

/**
 * Does the Competitor Analysis page compare a different rival set from the
 * one this card measured? The card's set is the project run's rivals (or, for
 * a card read from the tool, the project's own competitor list); the page's set
 * is the rivals in the snapshot the page actually shows — the linked tool
 * client's latest run — not the client's saved list (CR-1). The saved list can
 * carry a www/bare duplicate or a stale entry the page never measured: Gentle
 * Dental's run and page both read 7.5% against aspendental.com from one
 * snapshot, and the card hid it because the list also held www.aspendental.com
 * and another client's site. Hosts are compared without www, deduplicated.
 * Null when they match, or the page shows no snapshot to disagree with.
 */
async function competitorListDrift(project, card, runId) {
  const primaryHost = competitorHostKey(project?.primaryDomain?.host || project?.legacyUrl || project?.url);
  if (!primaryHost) return null;
  const caStore = require('../competitorAnalysis/store');
  const clients = await caStore.getClients().catch(() => []);
  const tool = clients.find((c) => competitorHostKey(c.domain) === primaryHost);
  if (!tool) return null;
  const snapshot = await caStore.getSnapshot(tool.id).catch(() => null);
  const pageHosts = uniqueHosts((snapshot?.domains || []).filter((d) => !d.isClient).map((d) => d.domain));
  if (!pageHosts.length) return null;
  const pageDay = evidenceDay(snapshot.capturedAt);

  if (card.source === 'competitor_analysis_tool') {
    // The card shows the page's own numbers, so it agrees with the page; it
    // can only disagree with the project's list.
    const projectHosts = uniqueHosts((project.competitors || []).map((d) => d.host || d.origin));
    if (!projectHosts.length || sameHostSet(projectHosts, pageHosts)) return null;
    return {
      pageCompetitors: pageHosts,
      projectCompetitors: projectHosts,
      pageCapturedAt: snapshot.capturedAt || null,
      note: `Measured against the Competitor Analysis page's list (${pageHosts.join(', ')}), not this project's competitors`,
    };
  }
  if (!runId) return null;
  const row = await db.maybeOne(`select payload->'domains' as domains from project_module_runs where id = $1`, [runId]);
  const cardHosts = uniqueHosts((row?.domains || []).filter((d) => !d.isClient).map((d) => d.domain));
  if (!cardHosts.length || sameHostSet(cardHosts, pageHosts)) return null;
  return {
    pageCompetitors: pageHosts,
    projectCompetitors: cardHosts,
    pageCapturedAt: snapshot.capturedAt || null,
    note: `This figure is from this project's run against ${cardHosts.join(', ')}; the Competitor Analysis `
      + `page compares ${pageHosts.join(', ')}${pageDay ? ` (run of ${pageDay})` : ''}`,
  };
}

/** Hosts without scheme, www or path, each once. */
function uniqueHosts(values) {
  return [...new Set((values || []).map(competitorHostKey).filter(Boolean))];
}

/**
 * The competitor card once its rival list is known to differ from the
 * Competitor Analysis page's (competitorListDrift).
 *
 * The card keeps its own figure and says what it was measured against (CR-3).
 * Withholding it ("—, competitor lists differ") left 4 of 17 measured projects
 * with no market figure, and the instruction to fix it sat in the hidden
 * detail line. The difference is said in the visible evidence line.
 */
function withCompetitorDrift(card, drift) {
  if (!drift) return card;
  if (card.source === 'competitor_analysis_tool') {
    // The card shows the page's own numbers, so its % already agrees with the
    // page; only the rank against the project's list is withheld.
    return {
      ...card,
      metric: card.metric ? { ...card.metric, rank: null } : card.metric,
      competitorListDiffers: drift,
      detail: [card.detail, drift.note].filter(Boolean).join(' · '),
    };
  }
  return {
    ...card,
    competitorListDiffers: drift,
    comparisonNote: drift.note,
    evidenceLine: [card.evidenceLine, 'the Competitor Analysis page compares other rivals'].filter(Boolean).join(' · '),
    detail: [card.detail, `${drift.note}. Open Competitor Analysis and choose “Use the project’s competitors” `
      + 'to see the same rivals on both screens.'].filter(Boolean).join(' · '),
  };
}

/**
 * The competitor card when competitors await a decision (UX-112). With none
 * tracked the card becomes the prompt; with some tracked, the card keeps its
 * figures and the prompt is added to its detail. Unchanged when none wait.
 */
function withCompetitorReview(card, active = [], proposed = []) {
  const n = proposed.length;
  if (!card || !n) return card;
  const s = n === 1 ? '' : 's';
  const suggested = proposed.some((d) => d?.source === 'accepted');
  const prompt = suggested ? `Review ${n} suggested competitor${s}` : `${n} proposed competitor${s} awaiting a decision`;
  const hosts = proposed.map((d) => d.host).filter(Boolean).join(', ');
  const review = { count: n, suggested, link: '/projects#competitors' };
  // A card read from the Competitor Analysis page's own run is real evidence
  // and keeps its figures too.
  if (active.length || card.source === 'competitor_analysis_tool') {
    return { ...card, competitorReview: review, detail: [card.detail, `${prompt} in project settings`].filter(Boolean).join(' · ') };
  }
  return {
    ...card,
    status: 'needs_setup',
    scored: false,
    score: null,
    evidence: null,
    partial: false,
    metric: null,
    headline: prompt,
    detail: `${hosts}. Nothing is compared, or billed, until you accept them — accepting one starts the comparison.`,
    competitorReview: review,
    setupLink: '/projects#competitors',
    setupLabel: suggested ? 'Review suggestions' : 'Review proposals',
  };
}

function sameHostSet(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((h) => sb.has(h));
}

async function competitorCardFromTool(project) {
  const primaryHost = project?.primaryDomain?.host || project?.legacyUrl || project?.url;
  const key = (v) => String(v || '').toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').trim();
  if (!key(primaryHost)) return null;

  const caStore = require('../competitorAnalysis/store');
  const { competitorTrafficScore, SCORE_BASIS } = require('./moduleRunners');

  const clients = await caStore.getClients().catch(() => []);
  const match = clients.find((c) => key(c.domain) === key(primaryHost));
  if (!match) return null;

  const snapshot = await caStore.getSnapshot(match.id).catch(() => null);
  if (!snapshot?.domains?.length) return null;

  const traffic = competitorTrafficScore(snapshot.domains);
  if (!traffic) return null;

  const rivals = snapshot.domains.filter((d) => !d.isClient).length;
  return {
    metric: competitorMetric(snapshot.domains.map((d) => ({
      domain: d.domain, isClient: Boolean(d.isClient), traffic: d.domainRank?.organicTraffic ?? null,
    }))),
    scored: true,
    score: traffic.score,
    scoreMax: 100,
    scoreBasis: SCORE_BASIS.competitor,
    status: 'completed',
    // Said plainly. A number on a project card that came from somewhere other
    // than a project run has to carry that, or the next reader will look for a
    // run that does not exist.
    source: 'competitor_analysis_tool',
    // The card leads with the percentage (`metric`), so the line under it is
    // the two traffic figures that percentage divides.
    headline: `${traffic.clientTraffic.toLocaleString('en-US')} vs `
      + `${traffic.strongestTraffic.toLocaleString('en-US')} estimated monthly visits`,
    detail: 'Semrush estimate, from the Competitor Research screen, not a project run — run it here '
      + 'to store it as project evidence.',
    updatedAt: snapshot.capturedAt || null,
    evidence: {
      competitorCount: rivals,
      clientDomain: traffic.clientDomain,
      strongestDomain: traffic.strongestDomain,
      capturedAt: snapshot.capturedAt || null,
      competitorClientId: match.id,
      reportRef: match.id,
    },
  };
}

// ── Did each score go up or down since last time (D7) ──────────────────────
//
// Each quality card says how its score moved since the previous measurement.
// Like for like only:
//   technical   the previous crawl, re-scored now with today's formula, so a
//               formula change never reads as the site getting better or worse;
//               a different page budget is flagged rather than compared.
//   page/hub    the previous completed run's stored score, only when the two
//               runs measured the same thing (comparability below). Otherwise
//               the card says why instead of showing an arrow: "Different pages
//               audited" when the pages (or, for Hub and Spoke, the page
//               selection) differ, "Scoring method updated" only when the
//               method itself did.
// Under one point either way is "no change"; for Hub and Spoke, 5 points or
// less (repeat runs on an unchanged crawl move 2–8, HS-06).
const CHANGE_MODULES = ['seo_geo', 'agent_readiness', 'hub_spoke'];
const HUB_SPOKE_NOISE = 5;

function changeOf(current, previous, since, extra = {}) {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  const delta = Math.round(current) - Math.round(previous);
  return {
    previous: Math.round(previous),
    delta,
    direction: delta >= 1 ? 'up' : delta <= -1 ? 'down' : 'same',
    since: since ? new Date(since).toISOString() : null,
    ...extra,
  };
}

/**
 * The finished crawl before the one the card is scored from (scoredCrawl),
 * which technicalChange compares against.
 */
function previousTerminalCrawl(crawlRuns) {
  const latest = scoredCrawl(crawlRuns);
  if (!latest) return null;
  const at = Date.parse(latest.created_at || '');
  return (crawlRuns || []).find((r) => r !== latest && ['completed', 'stopped'].includes(r.status)
    && (!Number.isFinite(at) || !(Date.parse(r.created_at || '') > at))) || null;
}

// `prevHealth` is crawlHealthWithin's answer for the previous crawl, started by
// the caller alongside the latest crawl's rather than after it.
async function technicalChange(crawlRuns, currentScore, prevHealth = undefined) {
  const latest = scoredCrawl(crawlRuns);
  const prev = previousTerminalCrawl(crawlRuns);
  if (!latest || !prev || !Number.isFinite(currentScore)) return null;
  const { htmlPages: pages, affected: counts, pending } = healthInputs(
    await (prevHealth === undefined ? crawlHealthWithin(prev.id) : prevHealth),
  );
  if (pending) return null;
  const health = siteHealth(prev, pages, [], counts);
  if (!health || !Number.isFinite(health.score)) return null;
  const budgetOf = (r) => Number(r?.budget?.granted ?? r?.options?.maxUrls) || null;
  const budgetChanged = Boolean(budgetOf(latest) && budgetOf(prev) && budgetOf(latest) !== budgetOf(prev));
  const change = changeOf(currentScore, health.score, prev.finished_at || prev.created_at);
  if (change && budgetChanged) {
    change.direction = null;
    change.note = `Page budget changed (${budgetOf(prev).toLocaleString('en-US')} → `
      + `${budgetOf(latest).toLocaleString('en-US')}), so the two crawls are not compared`;
  }
  return change;
}

/**
 * What each stored run measured, by run id: the audited page set (a count and
 * a digest of the sorted URLs; a single-page run is its target URL), and for
 * Hub and Spoke the analysis's figures, formula and page selection.
 */
async function moduleRunFacts(runIds) {
  const ids = [...new Set((runIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const PAGES = `jsonb_array_elements(case when jsonb_typeof(payload->'pages') = 'array'
                                           then payload->'pages' else '[]'::jsonb end) p`;
  const rows = await db.rows(
    `select id, score_basis, target_url,
            (select count(*) from ${PAGES})::int as page_count,
            (select md5(string_agg(lower(p->>'url'), '|' order by lower(p->>'url'))) from ${PAGES}) as page_sig,
            payload->>'pagesAnalyzed' as pages_analyzed,
            payload->>'clusterCount' as cluster_count,
            payload->>'healthVersion' as health_version,
            payload->>'selectionVersion' as selection_version,
            payload->>'scope' as scope
       from project_module_runs
      where id::text = any($1::text[])`,
    [ids],
  );
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  return new Map((rows || []).map((r) => [String(r.id), {
    pageCount: Number(r.page_count) || 0,
    pageSig: Number(r.page_count) ? r.page_sig : (r.target_url ? `url:${String(r.target_url).toLowerCase()}` : null),
    pagesAnalyzed: num(r.pages_analyzed),
    clusterCount: num(r.cluster_count),
    healthVersion: num(r.health_version),
    selectionVersion: r.selection_version ?? null,
    scope: r.scope ?? null,
    basis: r.score_basis || null,
  }]));
}

const NOT_COMPARED = {
  method: 'Scoring method updated since the previous run, so the two are not compared',
  pages: 'Different pages audited, so the two runs are not compared',
  topics: 'Topics archived for this client since the previous run, so the two are not compared',
};

/**
 * Why two runs of one module cannot be compared — 'method', 'pages' or
 * 'topics' — or null when they can. `now` and `then` are moduleRunFacts
 * entries (the current card's: hubSpokeFactsOf). A basis string is NOT a proxy
 * for the page set: per-page bases name their page counts ("Mean of 12 page
 * score(s) from …"), so a homepage-only setup run read as "scoring method
 * updated" (SG-8, AR-9, HS-07). The method is the basis without its counts.
 */
function comparability(key, now, then, { archived = 0 } = {}) {
  if (!now || !then) return null;
  if (key === 'hub_spoke') {
    if (hubSpokeMethodVersion(now) !== hubSpokeMethodVersion(then)) return 'method';
    if ((now.selectionVersion ?? null) !== (then.selectionVersion ?? null)
      || (now.scope ?? null) !== (then.scope ?? null)) return 'pages';
    const a = Number(now.pagesAnalyzed);
    const b = Number(then.pagesAnalyzed);
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 0.1 * Math.max(a, b)) return 'pages';
    // The stored previous score counts every topic; the card's leaves the
    // archived ones out.
    if (archived) return 'topics';
    return null;
  }
  const methodOf = (basis) => moduleEvidence.basisTail(basis) ?? (basis || null);
  const m1 = methodOf(now.basis);
  const m2 = methodOf(then.basis);
  if (m1 && m2 && m1 !== m2) return 'method';
  if (now.pageSig && then.pageSig && now.pageSig !== then.pageSig) return 'pages';
  return null;
}

async function moduleChanges(projectId, modules, evidenceByModule) {
  const rows = await db.rows(
    `select id, module_key, score, score_basis, created_at, finished_at
       from project_module_runs
      where project_id = $1 and status = 'completed' and score is not null
        and module_key = any($2)
      order by created_at desc
      limit 60`,
    [projectId, CHANGE_MODULES],
  );
  // Each module's current run and the one it is compared with.
  const pairs = [];
  for (const key of CHANGE_MODULES) {
    const card = modules.find((m) => m.key === key);
    const terminal = evidenceByModule.get(key)?.terminal;
    if (!card || !Number.isFinite(card.score) || !terminal) continue;
    // A Hub and Spoke card read from an analysis saved after its last run is
    // compared with that run (freshHubSpokeTerminal keeps the run's id).
    const fromAnalysis = Boolean(terminal.analysisFacts);
    const at = Date.parse(terminal.created_at || terminal.finished_at || '');
    const prev = rows.find((r) => r.module_key === key && (fromAnalysis || r.id !== terminal.id)
      && (!Number.isFinite(at) || Date.parse(r.created_at) < at));
    if (prev) pairs.push({ key, card, terminal, prev });
  }
  if (!pairs.length) return new Map();
  const facts = await moduleRunFacts(pairs.flatMap((p) => [p.terminal.analysisFacts ? null : p.terminal.id, p.prev.id]));

  const out = new Map();
  for (const { key, card, terminal } of pairs) {
    let { prev } = pairs.find((p) => p.key === key);
    // The card's Agent Readiness score is re-scored on read with the current
    // formula; the previous run is too, so the two are compared like for like.
    // One it cannot re-score keeps its old basis and reads as a method change.
    if (key === 'agent_readiness') [prev] = await moduleEvidence.rescoreAgentRuns([prev]);
    const change = changeOf(card.score, Number(prev.score), prev.finished_at || prev.created_at);
    if (!change) continue;
    const now = key === 'hub_spoke'
      ? hubSpokeFactsOf(terminal, facts)
      : { ...(facts.get(String(terminal.id)) || {}), basis: terminal.score_basis || card.scoreBasis || null };
    const then = { ...(facts.get(String(prev.id)) || {}), basis: prev.score_basis || null };
    const why = comparability(key, now, then, { archived: Number(terminal.archivedClusterCount) || 0 });
    if (why) {
      change.direction = null;
      change.notComparable = why;
      if (why === 'method') change.methodChanged = true;
      change.note = NOT_COMPARED[why];
    } else if (key === 'hub_spoke' && Math.abs(change.delta) <= HUB_SPOKE_NOISE) {
      // Within what two runs on one unchanged crawl differ by.
      change.direction = 'same';
      change.withinNoise = true;
      change.note = `A move of ${HUB_SPOKE_NOISE} points or less is within run-to-run variation`;
    }
    out.set(key, change);
  }
  return out;
}

// ── One build, shared ───────────────────────────────────────────────────────
//
// One Overview visit used to build the overview three times: /overview, then
// /executive-summary (which built it again beside the backlog), then the
// report download. A caller that only READS the overview — the executive
// summary and the report — passes `reuse: true` and is handed the build in
// flight, or one finished within OVERVIEW_REUSE_MS. /overview itself and the
// pollers always build fresh (a poll exists to see what changed), and register
// that build for the readers. The role and capabilities are the caller's own.
const OVERVIEW_REUSE_MS = 60_000;
// How long an unfinished build may be joined by a caller that wants a fresh one.
const OVERVIEW_JOIN_MS = 30_000;
const overviewBuilds = new Map();   // projectId -> { promise, settledAt, startedAt, seq }

// Per project, the sequence number of its last change (markProjectChanged). A
// build records the sequence it started at, and one that started before the
// project's last change is never joined or reused: the client forgets its
// cache and reloads after starting a run or changing settings, and must see
// the change, not a build already under way when it was made. A counter, not a
// clock, so a change and a build in the same millisecond are still ordered.
let changeSeq = 0;
const projectChangeSeq = new Map();   // projectId -> seq of its last change

/**
 * Called by every route that changes a project (routes.js, on start and when
 * the response is sent) and when a module run opens or closes (moduleEvidence).
 */
function markProjectChanged(projectId) {
  if (projectId === null || projectId === undefined || projectId === '') return;
  const key = String(projectId);
  changeSeq += 1;
  projectChangeSeq.delete(key);
  if (projectChangeSeq.size >= 1024) projectChangeSeq.delete(projectChangeSeq.keys().next().value);
  projectChangeSeq.set(key, changeSeq);
}

function overviewBuild({ access, reuse = false }) {
  const key = String(access.project.id);
  let prev = overviewBuilds.get(key);
  // Started before the project's last change: answers a question that is no
  // longer current, for anyone.
  if (prev && (prev.seq ?? 0) < (projectChangeSeq.get(key) || 0)) prev = null;
  if (reuse && prev && (!prev.settledAt || Date.now() - prev.settledAt < OVERVIEW_REUSE_MS)) return prev.promise;
  // A build still running is joined by every caller, /overview and the pollers
  // included (UX-054): it started a moment ago, so it already answers "what is
  // true now", and two identical requests (a second tab, a reload, the client
  // retrying) used to rebuild everything side by side. Only a SETTLED build
  // is refused to a fresh caller, so a poll still sees what changed. A build
  // running longer than OVERVIEW_JOIN_MS is not joined: if one ever hangs, the
  // next request builds its own instead of queueing behind it.
  if (prev && !prev.settledAt && Date.now() - (prev.startedAt || 0) < OVERVIEW_JOIN_MS) return prev.promise;
  const entry = { promise: null, settledAt: null, startedAt: Date.now(), seq: changeSeq };
  entry.promise = buildOverviewCore({ access }).then(
    (built) => { entry.settledAt = Date.now(); return built; },
    (error) => { if (overviewBuilds.get(key) === entry) overviewBuilds.delete(key); throw error; },
  );
  overviewBuilds.delete(key);
  if (overviewBuilds.size >= 64) overviewBuilds.delete(overviewBuilds.keys().next().value);
  overviewBuilds.set(key, entry);
  return entry.promise;
}

/**
 * The dashboard's overview.
 *
 * @param {object}  input
 * @param {object}  input.access  from projectAccess.requireProject
 * @param {boolean} [input.reuse=false]  accept a build at most a minute old
 */
async function buildOverview({ access, reuse = false }) {
  const { overview } = await overviewBuild({ access, reuse });
  return { ...overview, role: access.role, capabilities: access.capabilities };
}

/**
 * The overview AND the per-module evidence its cards were built from — after
 * the same freshness rules (AI Visibility's live report and stale-profile
 * check, Hub and Spoke's Content Architect analysis). The report download
 * reads this, so a file says what the cards say.
 */
async function buildOverviewWithEvidence({ access, reuse = false }) {
  const { overview, evidenceByModule } = await overviewBuild({ access, reuse });
  return {
    overview: { ...overview, role: access.role, capabilities: access.capabilities },
    evidenceByModule,
  };
}

async function buildOverviewCore({ access }) {
  if (!db.isDatabaseConfigured()) {
    throw Object.assign(new Error('Project overview needs the database configured.'), { status: 503 });
  }

  const projectRow = access.project;

  // The project's own row and its crawl history are read TOGETHER.
  //
  // getProject used to be awaited first, on its own, and nothing below it reads
  // what it returns — the crawl history is fetched by project id, which the
  // caller already handed us. So the page sat through a full round trip to a
  // hosted database, ~240ms of it latency, before the query it was actually
  // waiting on had been sent.
  const [project, crawlRuns] = await Promise.all([
    store.getProject(projectRow),
    recentCrawlRuns(projectRow.id),
  ]);

  // The crawl the Tech Audit card is scored from (scoredCrawl: a newer stopped
  // crawl does not displace a complete one, TA-14).
  const latestTerminal = scoredCrawl(crawlRuns);
  // The same crawl scored with the project's hidden checks counted, for the
  // card's counter-figure (TA-3). Only when something is hidden.
  const hiddenIds = hiddenChecks.hiddenRuleIds(project);
  const withHiddenScore = latestTerminal && hiddenIds.length
    ? techScoreWithHidden(latestTerminal).catch(() => null)
    : Promise.resolve(null);
  // The previous crawl's figures feed only the trend arrow (technicalChange).
  // Started now, beside the latest crawl's, rather than serially after it;
  // crawlHealthWithin never rejects.
  const prevTerminal = previousTerminalCrawl(crawlRuns);
  const prevHealth = prevTerminal ? crawlHealthWithin(prevTerminal.id) : Promise.resolve(null);
  const [findings, crawlCounts, latestHealth, evidenceByModule] = await Promise.all([
    latestTerminal ? findingsForRun(latestTerminal.id) : Promise.resolve([]),
    latestTerminal ? internalCounts(latestTerminal.id) : Promise.resolve(null),
    // Site Health's numerator and denominator, counted in the database and
    // kept per finished crawl (crawlHealthAggregates). Waited for at most
    // CRAWL_HEALTH_WAIT_MS: past that the Tech Audit card says its score is
    // still being worked out and the rest of the dashboard renders.
    latestTerminal ? crawlHealthWithin(latestTerminal.id) : Promise.resolve(null),
    moduleEvidence.latestByModule(projectRow.id).catch((e) => {
      // A card that can't read its evidence must fall back to "not run", never
      // to a made-up value.
      console.error('[projects.overview.moduleEvidence]', e.message);
      return new Map();
    }),
  ]);
  const { htmlPages: internalHtmlPages, affected: affectedPageCounts, pending: healthPending } = healthInputs(latestHealth);

  // AI Visibility shows the report's own score (see liveAiVisibilityTerminal),
  // during a run too: the report keeps showing the last finished figures while
  // one is measuring, and moduleDetail.js does the same, so the card, the
  // module panel and the report agree mid-run.
  const aivEntry = evidenceByModule.get('ai_visibility_lite');
  if (aivEntry?.terminal) {
    const live = await liveAiVisibilityTerminal(projectRow, aivEntry.terminal, { inFlight: aivEntry.inFlight || null }).catch((e) => {
      console.error('[projects.overview.aivLive]', e.message);
      return aivEntry.terminal;
    });
    if (live !== aivEntry.terminal) evidenceByModule.set('ai_visibility_lite', { ...aivEntry, terminal: live });
  }

  // Hub and Spoke follows the analysis Content Architect shows (see
  // freshHubSpokeTerminal) — while a run is in flight too, since the card keeps
  // its last result then (hubSpokeInFlightCard, HS-03).
  const hubSpokeEntry = evidenceByModule.get('hub_spoke');
  {
    const fresh = await freshHubSpokeTerminal(projectRow.id, hubSpokeEntry?.terminal || null).catch((e) => {
      console.error('[projects.overview.hubSpokeFresh]', e.message);
      return hubSpokeEntry?.terminal || null;
    });
    if (fresh && fresh !== hubSpokeEntry?.terminal) {
      // Its figures cover every cluster; topics archived for this client are
      // left out again (archivedClusters.js, a no-op when none are).
      const terminal = await require('./archivedClusters')
        .applyToRun(projectRow.id, { ...fresh, module_key: 'hub_spoke' })
        .catch(() => fresh);
      evidenceByModule.set('hub_spoke', { ...(hubSpokeEntry || {}), terminal });
    }
  }

  // Which card shape each module gets is decided by what is stored, not by a
  // hardcoded list: a module becomes "live" the moment it has evidence, and
  // falls back to naming its phase when it has none.
  // Progress for anything currently running. One small count query per in-flight
  // per-page module, and only when something is actually in flight — the common
  // case is none, and then this costs nothing.
  await Promise.all(
    [...evidenceByModule.entries()]
      .filter(([key, entry]) => entry?.inFlight && moduleEvidence.PAGE_MODULE_KEYS.includes(key))
      .map(async ([, entry]) => {
        entry.progress = await moduleEvidence.pageRunProgress(entry.inFlight.id)
          .catch(() => null);

        // The crawl this run is following, so a card with nothing audited yet can
        // say WHY. latestByModule projects only two payload fields, so the id is
        // read explicitly for the few runs that are actually in flight.
        const followedId = await moduleEvidence.followedCrawlRunId(entry.inFlight.id)
          .catch(() => null);
        if (!followedId) return;
        const followed = crawlRuns.find((r) => r.id === followedId);
        entry.followedCrawl = followed ? crawlHealth(followed) : null;
      }),
  );

  const techCard = withHiddenChecks(
    technicalCard(crawlRuns, findings, crawlCounts?.pages ?? null, internalHtmlPages, [], affectedPageCounts, crawlCounts?.probes || 0),
    project.hiddenChecks,
    { scoreWithHidden: await withHiddenScore },
  );
  const modules = [
    healthPending ? healthPendingCard(techCard) : techCard,
    ...MODULES.slice(1).map((module) => {
      const entry = evidenceByModule.get(module.key);
      if (module.key === 'hub_spoke') {
        const kept = hubSpokeInFlightCard(module, entry);
        if (kept) return kept;
      }
      if (entry && (entry.terminal || entry.inFlight)) return evidenceCard(module, entry);
      return module.runnable ? evidenceCard(module, null) : pendingCard(module);
    }),
  ];

  // Hub and Spoke: what the score covers, the formula it was made with, and
  // the archived topics' counter-figure (withHubSpokeEvidence).
  const hubIndex = modules.findIndex((m) => m.key === 'hub_spoke');
  const hubTerminal = evidenceByModule.get('hub_spoke')?.terminal || null;
  if (hubIndex >= 0 && hubTerminal && modules[hubIndex].scored) {
    const runFacts = hubTerminal.analysisFacts
      ? new Map()
      : await moduleRunFacts([hubTerminal.id]).catch((e) => {
        console.error('[projects.overview.hubSpokeFacts]', e.message);
        return new Map();
      });
    modules[hubIndex] = withHubSpokeEvidence(modules[hubIndex], hubTerminal, hubSpokeFactsOf(hubTerminal, runFacts));
  }

  // The SEO & GEO card also shows its two sides — SEO (search) and GEO (AI
  // answers) — averaged over the same pages its headline averages. Only for a
  // finished run: a run in flight shows its moving mean and nothing else.
  const seoGeoIndex = modules.findIndex((m) => m.key === 'seo_geo');
  const seoGeoEntry = evidenceByModule.get('seo_geo');
  if (seoGeoIndex >= 0 && seoGeoEntry?.terminal && !seoGeoEntry.inFlight && modules[seoGeoIndex].scored) {
    const sides = await seoGeoSideScores(seoGeoEntry.terminal.id).catch((e) => {
      console.error('[projects.overview.seoGeoSides]', e.message);
      return null;
    });
    if (sides) modules[seoGeoIndex] = { ...modules[seoGeoIndex], sideScores: sides };
  }

  // SEO & GEO and Agent Readiness: what the figure covers and when, and
  // `blocked` when the site refused the audit (withPerPageEvidence).
  for (const key of ['seo_geo', 'agent_readiness']) {
    const i = modules.findIndex((m) => m.key === key);
    const entry = evidenceByModule.get(key);
    if (i >= 0 && entry?.terminal && !entry.inFlight) modules[i] = withPerPageEvidence(modules[i], entry.terminal);
  }

  // Competitor Research and AI Visibility are shown as percentages, not as
  // 0-100 scores (`metric`; the card and the audit profile read it).
  const aivIndex = modules.findIndex((m) => m.key === 'ai_visibility_lite');
  const aivMetric = evidenceByModule.get('ai_visibility_lite')?.terminal?.metric;
  if (aivIndex >= 0 && aivMetric && !evidenceByModule.get('ai_visibility_lite').inFlight) {
    // The "51/100" headline is the score this card no longer leads with. Only the
    // run's own note is promoted: without one, `detail` is the generic
    // "1 error · 0 warning · 1 notice" tally, which says nothing about visibility.
    const m = modules[aivIndex];
    const aivTerminal = evidenceByModule.get('ai_visibility_lite').terminal;
    const ownNote = aivTerminal.cardNote || aivTerminal.note;
    modules[aivIndex] = { ...m, metric: aivMetric, headline: ownNote ? m.detail : null, detail: null };
    // Named on the card so the executive summary and the downloads can leave
    // out results that describe the project's previous site (UX-108).
    if (aivTerminal.profileStale) modules[aivIndex].profileStale = aivTerminal.profileStale;
  }
  // Its window, answers and engines on the card, and a failed run's real
  // cause when setup wrote no questions (withAiVisibilityEvidence).
  const aivEvidenceEntry = evidenceByModule.get('ai_visibility_lite');
  if (aivIndex >= 0 && aivEvidenceEntry?.terminal && !aivEvidenceEntry.inFlight) {
    modules[aivIndex] = withAiVisibilityEvidence(modules[aivIndex], aivEvidenceEntry.terminal);
  }
  const compIndex = modules.findIndex((m) => m.key === 'competitor');
  const compEntry = evidenceByModule.get('competitor');
  if (compIndex >= 0 && compEntry?.terminal?.id && !compEntry.inFlight
    && (modules[compIndex].scored || compEntry.terminal.status === 'completed')) {
    const domains = await competitorRunDomains(compEntry.terminal.id).catch((e) => {
      console.error('[projects.overview.competitorMetric]', e.message);
      return null;
    });
    const metric = domains ? competitorMetric(domains) : null;
    // "vs 3 competitors · 15 Oct": who the figure is measured against, and when.
    const rivals = (domains || []).filter((d) => !d.isClient).length;
    const day = evidenceDay(compEntry.terminal.finished_at || compEntry.terminal.created_at);
    const compEvidence = rivals
      ? [`vs ${rivals} competitor${rivals === 1 ? '' : 's'}`, day].filter(Boolean).join(' · ')
      : null;
    if (compEvidence) modules[compIndex] = { ...modules[compIndex], evidenceLine: compEvidence };
    if (metric?.tag === 'Not measured') {
      // No traffic figure for the client or every rival: the stored run score
      // (a 100 "Leading" over a rival read as 0) is not a measurement.
      modules[compIndex] = {
        ...modules[compIndex],
        metric,
        scored: false,
        score: null,
        headline: 'Not measured',
        detail: `No Semrush traffic data for ${metric.unit.replace(/^no traffic data for /, '')}`,
      };
    } else if (metric) {
      const m = modules[compIndex];
      modules[compIndex] = {
        ...m,
        metric,
        headline: m.band ? m.band.replace(/monthly visits$/, 'estimated monthly visits') : m.headline,
        detail: 'Semrush estimate',
      };
    }
  }

  // Only when the project itself has no competitor run. A real project run is
  // always the better evidence — it is stored, dated, and exportable — so this
  // fills a gap and never overwrites one.
  const competitorIndex = modules.findIndex((m) => m.key === 'competitor');
  if (competitorIndex >= 0 && modules[competitorIndex].status === 'not_run') {
    const fromTool = await competitorCardFromTool(project).catch((e) => {
      // A card is not worth failing the dashboard for.
      console.error('[projects.overview.competitorFromTool]', e.message);
      return null;
    });
    if (fromTool) {
      const rivals = Number(fromTool.evidence?.competitorCount) || 0;
      const day = evidenceDay(fromTool.updatedAt);
      modules[competitorIndex] = {
        ...modules[competitorIndex],
        ...fromTool,
        evidenceLine: rivals ? [`vs ${rivals} competitor${rivals === 1 ? '' : 's'}`, day].filter(Boolean).join(' · ') : null,
      };
    }
  }

  // UX-221: the card and the Competitor Analysis page must not give two ranks
  // for two different rival sets. Beta Bionics read "2nd of 4" here (the
  // project's auto-picked rivals) and "#4 of 4" there (the tool client's own
  // list). When the sets differ the rank is withheld and the card says why.
  if (competitorIndex >= 0 && modules[competitorIndex].metric) {
    const card = modules[competitorIndex];
    const drift = await competitorListDrift(project, card, compEntry?.terminal?.id).catch((e) => {
      console.error('[projects.overview.competitorDrift]', e.message);
      return null;
    });
    if (drift) modules[competitorIndex] = withCompetitorDrift(card, drift);
  }

  // No competitor at all — none tracked, none awaiting approval, nothing running.
  // The card asks for one instead of showing a stale or empty result: Competitor
  // Research has nothing to measure until somebody picks who to measure against,
  // and adding one (here or on the Competitor Analysis screen) starts the run.
  const competitorAt = modules.findIndex((m) => m.key === 'competitor');
  const competitorEntry = evidenceByModule.get('competitor');
  // A card already filled from the Competitor Analysis screen's own run of this
  // site (competitorCardFromTool) is real evidence and is left as it is.
  if (competitorAt >= 0 && !competitorEntry?.inFlight
    && modules[competitorAt].source !== 'competitor_analysis_tool'
    && !(project.competitors || []).length && !(project.proposedCompetitors || []).length) {
    // The automatic find already ran and found nothing (Semrush refused, or
    // no candidate): "let AI find them" would offer what just failed (CR-16).
    const findFailed = discoveryFailure(competitorEntry?.terminal);
    modules[competitorAt] = {
      ...modules[competitorAt],
      status: 'needs_setup',
      scored: false,
      score: null,
      evidence: null,
      partial: false,
      // The last rival removed: the old percentage goes with it (CR-14).
      metric: null,
      evidenceLine: null,
      competitorListDiffers: undefined,
      comparisonNote: undefined,
      headline: 'Add a competitor to start',
      detail: findFailed
        ? `The automatic search for competitors ran and failed: ${findFailed} Pick the sites to compare `
          + 'against by hand; the comparison runs on its own as soon as one is added.'
        : 'Pick the sites to compare against, or let AI find them. The comparison runs on its own '
          + 'as soon as one is added.',
      ...(findFailed ? { discoveryFailed: findFailed } : {}),
      setupLink: '/projects#competitors',
      setupLabel: 'Add competitor',
    };
  }

  // UX-112: AI-suggested (or contributor-proposed) competitors waiting for a
  // decision. Nothing is compared against them until accepted, so the card
  // says so and links to where they are accepted.
  if (competitorAt >= 0 && !competitorEntry?.inFlight) {
    modules[competitorAt] = withCompetitorReview(
      modules[competitorAt], project.competitors || [], project.proposedCompetitors || [],
    );
  }

  // Competitor Research is market context, not a grade (CR-11): the card
  // carries its percentage (`metric`) and no 0-100 score, so nothing reads the
  // run's stored, capped number as one.
  if (competitorAt >= 0 && modules[competitorAt].score !== null && modules[competitorAt].score !== undefined) {
    modules[competitorAt] = { ...modules[competitorAt], scored: false, score: null, scoreMax: null };
  }

  // D7: how each quality score moved since the previous measurement.
  const [techChange, otherChanges] = await Promise.all([
    technicalChange(crawlRuns, modules.find((m) => m.key === 'technical')?.score, prevHealth).catch((e) => {
      console.error('[projects.overview.techChange]', e.message);
      return null;
    }),
    moduleChanges(projectRow.id, modules, evidenceByModule).catch((e) => {
      console.error('[projects.overview.moduleChanges]', e.message);
      return new Map();
    }),
  ]);
  for (let i = 0; i < modules.length; i += 1) {
    const change = modules[i].key === 'technical' ? techChange : otherChanges.get(modules[i].key);
    if (change && modules[i].status !== 'needs_setup') modules[i] = { ...modules[i], change };
  }

  // Counted from the same evidence the cards were built from, so the bar and the
  // cards cannot disagree about how many audits are chasing this crawl.
  const followers = [...evidenceByModule.values()]
    .filter((e) => e?.inFlight && e.followedCrawl).length;

  const overview = {
    project,
    role: access.role,
    capabilities: access.capabilities,
    crawlStatus: crawlStatus(crawlRuns, followers),
    modules,
    // Built from the CARDS, not from every registered module. The scraped AI
    // Visibility module is in `modules` so its detail route and in-flight status
    // still resolve, but it answers the same question as the API module beside
    // it — counting both would make the composite read "2 of 7 modules scored"
    // under a grid showing six, and would let one question weigh twice as much
    // as every other in the mean.
    composite: buildComposite(modules.filter((m) => m.card !== false)),
    generatedAt: new Date().toISOString(),
    // Named so the UI can render the honest empty state rather than guessing
    // why a card is blank.
    notes: {
      liveModules: modules.filter((m) => m.live).map((m) => m.key),
      pendingModules: modules.filter((m) => !m.live).map((m) => ({ key: m.key, phase: m.pendingPhase })),
    },
  };
  return { overview, evidenceByModule };
}

module.exports = {
  MODULES,
  RUN_STATUS_DISPLAY,
  displayRunStatus,
  // Exported for moduleDetail.js, which builds the expanded per-module view from
  // the same reads the dashboard uses — so a card and its page cannot disagree.
  recentCrawlRuns,
  findingsForRun,
  findingInstancesForRun,
  // The fix list's per-rule totals, uncapped (insights/findingIndex.js).
  findingRuleTotalsForRun,
  internalPageCount,
  internalCounts,
  seoGeoSideScores,
  withPerPageEvidence,
  withAiVisibilityEvidence,
  aivEvidenceLine,
  internalHtmlPageCount,
  technicalCard,
  scoredCrawl,
  previousTerminalCrawl,
  withHiddenChecks,
  techScoreWithHidden,
  withHubSpokeEvidence,
  hubSpokeInFlightCard,
  hubSpokeMethodVersion,
  comparability,
  moduleChanges,
  discoveryFailure,
  siteHealth,
  siteLevelLoss,
  competitorListDrift,
  withCompetitorDrift,
  withCompetitorReview,
  healthAffectedPages,
  costingRulePages,
  costingRules,
  HEALTH_PENDING_RELOAD,
  SITE_HEALTH_BASIS,
  cardLine,
  crawlLabel,
  crawlHealth,
  crawlStatus,
  liveCrawlStatus,
  STALE_HEARTBEAT_MS,
  evidenceCard,
  pendingCard,
  buildComposite,
  // moduleDetail.js gives the AI Visibility detail card the same live score.
  liveAiVisibilityTerminal,
  aivProfileStaleCard,
  QUALITY_MODULES,
  changeOf,
  buildOverview,
  buildOverviewWithEvidence,
  markProjectChanged,
  // The crawl-health aggregates (one statement, cached per finished crawl).
  crawlHealthAggregates,
  crawlHealthWithin,
  healthInputs,
  healthPendingCard,
};
