// Pure display logic for the CrawlScope screens, ported from the standalone
// app's renderer (src/renderer/app.js). Kept in one place, and kept pure, so the
// React pages stay about layout and the numbers stay identical to what the
// desktop app produced — the health score in particular is a published figure
// and must not drift because it was reimplemented.

export const PAGE_SIZE = 25;
// User-selectable "rows per page" for the results table — PAGE_SIZE stays the
// default so nothing else that imports it needs to change.
export const PAGE_SIZE_OPTIONS = [25, 50, 100, 200, 500];

const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const REVIEW_STATUSES = [
  'Needs review',
  'Confirmed issue',
  'False positive',
  'Resolved',
];

// A finding marked either of these is out of the picture for metrics and counts:
// it is not an outstanding problem any more.
const DISMISSED = ['False positive', 'Resolved'];
// Finding scopes that describe the pages themselves, and so count toward Site
// Health. Mirrored by server/modules/projects/overview.js#siteHealth.
const PAGE_LEVEL_SCOPES = new Set(['page', 'template']);

export const SEVERITY_ORDER = ['error', 'warning', 'notice', 'info'];

const SEVERITY_VARIANT = {
  error: 'danger',
  warning: 'warning',
  notice: 'info',
  info: 'neutral',
};

export function severityVariant(severity) {
  return SEVERITY_VARIANT[severity] || 'neutral';
}

export function statusVariant(status) {
  if (!status) return 'neutral';
  if (status >= 200 && status < 300) return 'success';
  if (status >= 300 && status < 400) return 'info';
  if (status >= 400 && status < 500) return 'warning';
  if (status >= 500) return 'danger';
  return 'neutral';
}

export function formatDuration(milliseconds) {
  const totalSeconds = Math.floor((milliseconds || 0) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// The single most serious issue on a result, used for the Priority column.
export function topSeverity(result) {
  const issues = result?.issues || [];
  for (const severity of SEVERITY_ORDER) {
    const hit = issues.find((issue) => issue.severity === severity);
    if (hit) return hit;
  }
  return null;
}

// ── Redirect / refresh summaries ────────────────────────────────────────────
// A 3xx without a usable Location, or a Location that doesn't parse, is itself
// the finding — so the column shows why rather than an empty cell.
export function redirectLocationIssueSummary(result) {
  if (!result) return '';
  if (!HTTP_REDIRECT_STATUSES.has(result.status)) return '';
  if (result.redirectUrl) return '';
  if (!result.locationHeaderRaw) return 'Missing Location header';
  return 'Unparseable Location header';
}

// meta refresh / Refresh header, whichever the crawler recorded.
export function declarativeRefreshData(result) {
  return result?.declarativeRefresh || result?.metaRefresh || null;
}

export function declarativeRefreshSummary(result) {
  const refresh = declarativeRefreshData(result);
  if (!refresh) return '';
  const target = refresh.targetUrl || refresh.url || '';
  const delay = refresh.delaySeconds ?? refresh.delay;
  if (target && delay !== undefined && delay !== null) return `${delay}s → ${target}`;
  if (target) return `→ ${target}`;
  if (delay !== undefined && delay !== null) return `${delay}s (self)`;
  return refresh.raw || '';
}

// ── Table tabs ──────────────────────────────────────────────────────────────
// [key, label, width, align] — the same five report tabs the desktop app had.
export const COLUMN_SETS = {
  all: [
    ['status', 'Status', '70px'],
    ['url', 'URL', '30%'],
    ['pageCategory', 'Category', '110px'],
    ['contentType', 'Content type', '110px'],
    ['title', 'Page title', '20%'],
    ['indexability', 'Indexability', '95px'],
    ['depth', 'Depth', '55px', 'numeric'],
    ['responseTime', 'Time', '65px', 'numeric'],
    ['issues', 'Issues', '60px', 'numeric'],
  ],
  issues: [
    ['severity', 'Priority', '90px'],
    ['url', 'URL', '34%'],
    ['topIssue', 'Top issue', '27%'],
    ['status', 'Status', '65px'],
    ['title', 'Page title', '24%'],
    ['issues', 'Count', '58px', 'numeric'],
  ],
  response: [
    ['status', 'Status', '70px'],
    ['url', 'URL', '38%'],
    ['statusText', 'Status text', '120px'],
    ['contentType', 'Content type', '150px'],
    ['redirectUrl', 'HTTP redirect destination', '24%'],
    ['declarativeRefresh', 'Timed refresh', '24%'],
    ['size', 'Size', '75px', 'numeric'],
    ['responseTime', 'Time', '65px', 'numeric'],
  ],
  metadata: [
    ['url', 'URL', '24%'],
    ['pageCategory', 'Category', '110px'],
    ['title', 'Page title', '22%'],
    ['titleLength', 'Title len.', '65px', 'numeric'],
    ['metaDescription', 'Meta description', '28%'],
    ['metaLength', 'Meta len.', '65px', 'numeric'],
    ['h1', 'H1', '18%'],
    ['h1Count', 'H1s', '45px', 'numeric'],
    ['words', 'Words', '60px', 'numeric'],
  ],
  links: [
    ['url', 'URL', '34%'],
    ['inlinks', 'Inlinks', '65px', 'numeric'],
    ['outlinks', 'Outlinks', '70px', 'numeric'],
    ['externalLinks', 'External', '70px', 'numeric'],
    ['canonical', 'Canonical URL', '34%'],
    ['depth', 'Depth', '55px', 'numeric'],
  ],
};

export const TABLE_TABS = [
  { id: 'all', label: 'All URLs' },
  { id: 'issues', label: 'Issues' },
  { id: 'response', label: 'Response' },
  { id: 'metadata', label: 'Metadata' },
  { id: 'links', label: 'Links' },
];

export const QUICK_FILTERS = [
  { id: '', label: 'No filter' },
  { id: 'errors', label: 'Has an error' },
  { id: 'warnings', label: 'Has a warning' },
  { id: 'indexable', label: 'Indexable' },
  { id: 'non-indexable', label: 'Non-indexable' },
  { id: '2xx', label: '2xx' },
  { id: '3xx', label: '3xx' },
  { id: '4xx', label: '4xx' },
  { id: '5xx', label: '5xx' },
];

/**
 * Is this crawl result an HTML page of the site, rather than a file it serves?
 *
 * The audit universe. A crawl of 1,700 URLs is typically ~1,370 internal rows,
 * of which only some are pages — the rest are images, stylesheets, scripts,
 * PDFs and feeds the crawler fetched because a page referenced them. No check
 * in analyzer.js runs on a stylesheet, so it can never appear in the findings,
 * and listing it in a table of "your pages" pads the count with rows nobody
 * can act on.
 *
 * Exported because this predicate decides the denominator of the health score,
 * the "HTML pages" tile and the page table's contents, and those three have to
 * be the same set by construction rather than by three copies of one filter
 * agreeing by luck.
 */
export const isHtmlPage = (result) => Boolean(result?.contentType?.includes('text/html'));

// ── Filtering ───────────────────────────────────────────────────────────────
export function filterResults(results, { tab = 'all', issueFilter = '', filter = '', category = '', query = '' } = {}) {
  let values = results;

  if (tab === 'issues') {
    values = values.filter((item) => item.issues?.length);
  } else if (tab === 'metadata') {
    values = values.filter(isHtmlPage);
  }

  if (issueFilter) {
    values = values.filter((item) => (item.issues || []).some((issue) => issue.id === issueFilter));
  }

  if (category) {
    values = values.filter((item) => item.pageCategory === category);
  }

  if (filter === 'errors') {
    values = values.filter((item) => (item.issues || []).some((i) => i.severity === 'error'));
  } else if (filter === 'warnings') {
    values = values.filter((item) => (item.issues || []).some((i) => i.severity === 'warning'));
  } else if (filter === 'indexable') {
    values = values.filter((item) => item.indexability === 'Indexable');
  } else if (filter === 'non-indexable') {
    values = values.filter((item) => item.indexability !== 'Indexable');
  } else if (/^[2345]xx$/.test(filter)) {
    const start = Number(filter[0]) * 100;
    values = values.filter((item) => item.status >= start && item.status < start + 100);
  }

  if (query) {
    const q = query.toLowerCase();
    values = values.filter((item) =>
      [
        item.url,
        item.title,
        item.metaDescription,
        item.h1,
        item.statusText,
        ...(item.issues || []).map((issue) => issue.label),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }

  return values;
}

// ── Health (v5) ─────────────────────────────────────────────────────────────
// Each page loses HEALTH_WEIGHTS points per DISTINCT rule it fails, by
// severity, capped at 100 for the page; Site Health is 100 less the average
// loss over the audited pages. A page with five missing alt attributes has
// one rule failing, not five, so one noisy rule cannot sink a page.
//
// v4 counted only whether a page had ANY finding of each severity (45 / 22 / 8
// by page share), so any site where every page had a warning and a notice
// scored 70 whatever else was wrong: five of eleven sites in the 2026-09-29
// accuracy audit scored exactly 70, from 516 findings to 7,763.
//
// Pages scored (isScoredPage): internal 2xx HTML pages the crawl audited. Not
// redirect stubs or error pages (each would count as a clean "page"), not
// responses that refused the crawler, not URLs only status-checked past the
// page budget (`probe`).
//
// Internal pages only, everywhere below.
//
// The crawler follows the external pages a site links out to, and stores them as
// results. No check ever runs on them — analyzer.js evaluates internalResults —
// so they cannot be counted as affected, but they WERE counted in the
// denominator, where each one silently acted as a clean page. On the live project
// that was 35 of 85 HTML results, worth 13 points of Site Health.
//
// The external rows still matter and are still stored: they are the evidence
// behind broken-external-link and external-403, which attach to the internal page
// carrying the link. They are simply not pages of this site, so they are not
// scored as pages of this site.
// Points a page loses per distinct failing rule of each severity.
//
// v6 (2026-11): notices cost nothing. They were 23% of all points lost and, with
// warnings, 74%: sites with no error at all scored 56–84 ("Needs attention",
// "At risk"), and no page in any crawl was issue-free. Errors and warnings set
// the score, as in Semrush's Site Health; notices are still listed in the
// detail. Kept in the weights (at 0) so every caller's shape is unchanged.
export const HEALTH_WEIGHTS = { error: 40, warning: 10, notice: 0 };

// Cloudflare's email-protection address (/cdn-cgi/l/email-protection#…) is a
// mailto: link in disguise, never a page or a broken link. The crawler skips it
// now (server crawlScope/cdnPaths.js), but crawls stored before that hold
// findings about it, charged as broken internal links on every page with an
// email link (Piece of Cake 37 instead of 76). The server leaves them out of
// what it sends; these keep any that arrive another way (an old run's summary,
// a cached list) out of the score and the lists too (TA-1).
const CDN_EMAIL_PROTECTION = /\/cdn-cgi\/l\/email-protection/i;
export const isCdnManagedUrl = (value) => CDN_EMAIL_PROTECTION.test(String(value || ''));
export const isCdnManagedFinding = (finding) =>
  isCdnManagedUrl(finding?.url) || isCdnManagedUrl(finding?.targetUrl);
const withoutCdnManaged = (findings) => {
  const list = findings || [];
  return list.some(isCdnManagedFinding) ? list.filter((f) => !isCdnManagedFinding(f)) : list;
};

export const isScoredPage = (result) =>
  isHtmlPage(result) &&
  !result.crawlRefused &&
  !result.probe &&
  // A page of a rendered crawl that could not be rendered: only its empty
  // shell was read, so it is neither clean nor broken.
  !result.unrenderedShell &&
  // A page that sends visitors on with JavaScript is a redirect, not a page.
  !result.javascriptRedirectUrl &&
  (result.status === undefined || result.status === null || (result.status >= 200 && result.status < 300));

/**
 * The v5 loss, split by severity: for every page, its distinct failing rules
 * per severity (`{ error, warning, notice }` counts), weighted, capped at 100
 * per page, and averaged over `pageCount` pages. The cap is shared out in
 * proportion so the three parts still add up to the page's capped loss.
 */
export function healthLoss(rulesPerPage, pageCount) {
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

// ── v7: problems no page carries, charged once at site level ────────────────
//
// Two kinds of problem were listed but cost nothing: site-wide ones (crawler
// blocked, soft-404s, robots.txt, sitemaps) and page rules that only fired on
// URLs outside the scored pages (redirects, error pages, files). thoughtworks
// scored 83 while over 8,000 of its pages refused the crawl. Each such rule now
// costs a small, fixed amount once — not per URL — and the site-level total is
// capped, so it can mark a site down without swamping the page average.
// overview.js holds the same table; health-score.test.js checks they agree.
export const SITE_LEVEL_WEIGHTS = {
  site: { error: 5, warning: 2 },
  offPage: { error: 2, warning: 1 },
};
export const SITE_LEVEL_CAP = 20;

/**
 * The site-level loss from `[{ ruleId, severity, kind: 'site'|'offPage' }]`,
 * one entry per distinct rule. Returns the total and each rule's share.
 */
export function siteLevelLoss(rules) {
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

/** The rules of `findings` that no scored page carries, classified for siteLevelLoss. */
export function siteLevelRules(findings, scoredUrls) {
  const live = (findings || []).filter((f) => !DISMISSED.includes(f.reviewStatus) && (f.severity === 'error' || f.severity === 'warning'));
  const onScoredPage = new Set(
    live.filter((f) => PAGE_LEVEL_SCOPES.has(f.scope || 'page') && scoredUrls.has(f.url)).map((f) => f.ruleId || '?'),
  );
  const out = [];
  for (const f of live) {
    const rule = f.ruleId || '?';
    if (!PAGE_LEVEL_SCOPES.has(f.scope || 'page')) out.push({ ruleId: rule, severity: f.severity, kind: 'site' });
    else if (!onScoredPage.has(rule)) out.push({ ruleId: rule, severity: f.severity, kind: 'offPage' });
  }
  return out;
}

export function healthMetrics(results, allFindings = []) {
  const findings = withoutCdnManaged(allFindings);
  const internalResults = results.filter((item) => item.scope !== 'External' && !isCdnManagedUrl(item.url));
  // A response that refused the crawler (bot protection, rate limiting — the
  // analyzer's crawl-blocked finding) is not one of the site's pages: nothing
  // was learned about it, so it is neither counted clean nor counted broken.
  const htmlResults = internalResults.filter(isScoredPage);
  const htmlUrls = new Set(htmlResults.map((item) => item.url));
  // `finding.scope` ('page' | 'site' | 'resource' | 'template') is unrelated to
  // a crawl result's own `.scope` ('Internal' | 'External') just above. A
  // site-wide misconfiguration (sitemap/robots, HSTS, llms.txt) or a resource
  // file's issue must never inflate Errors/Warnings/Notices here;
  // siteScopedGroups() is where those are counted instead.
  //
  // 'template' is different: it is a PAGE defect that the analyzer found on at
  // least half the pages (collapseTemplateFindings), so it is grouped as one
  // cause for display — but every one of those pages still has it. Leaving it
  // out made the score rise as a problem spread: 45% of pages missing a meta
  // description scored 90, and 100% of them scored 100.
  const activeFindings = findings.filter(
    (f) => !DISMISSED.includes(f.reviewStatus) && PAGE_LEVEL_SCOPES.has(f.scope || 'page'),
  );
  const useFindings = findings.length > 0;

  const countBySeverity = (severity) =>
    useFindings
      ? activeFindings.filter((f) => f.severity === severity).length
      : internalResults.reduce(
          (sum, item) => sum + (item.issues || []).filter((i) => i.severity === severity).length,
          0,
        );

  // Counted over the same pages as the denominator. A finding on an image,
  // script or unreachable URL is real, but that URL is not one of the HTML
  // pages the share is taken over, so it cannot be one of the pages "with" it.
  const affectedUrls = (severity) =>
    (useFindings
      ? activeFindings.filter((f) => !severity || f.severity === severity).map((f) => f.url)
      : internalResults
          .filter((item) => (item.issues || []).some((i) => !severity || i.severity === severity))
          .map((item) => item.url)
    ).filter((url) => htmlUrls.has(url));
  const affectedPages = (severity) => new Set(affectedUrls(severity)).size;

  const errors = countBySeverity('error');
  const warnings = countBySeverity('warning');
  const notices = countBySeverity('notice');
  const affectedErrorPages = affectedPages('error');
  const affectedWarningPages = affectedPages('warning');
  const affectedNoticePages = affectedPages('notice');
  // Pages with at least one problem of any severity. The three per-severity
  // counts overlap (a page can carry an error and a warning), so adding them
  // up double-counts and can exceed the number of pages crawled.
  const affectedAnyPages = affectedPages(null);

  // Distinct failing rules per scored page and severity. Findings without a
  // rule id (older stored rows) count as one rule per severity, so forty rows
  // of one unnamed warning are still one problem, as in v4.
  const rulesByPage = new Map();
  const note = (url, severity, rule) => {
    if (!htmlUrls.has(url) || !(severity in HEALTH_WEIGHTS)) return;
    const page = rulesByPage.get(url) || { error: new Set(), warning: new Set(), notice: new Set() };
    page[severity].add(rule);
    rulesByPage.set(url, page);
  };
  if (useFindings) {
    for (const f of activeFindings) note(f.url, f.severity, f.ruleId || "?");
  } else {
    for (const item of internalResults) {
      for (const issue of item.issues || []) note(item.url, issue.severity, issue.id || "?");
    }
  }
  const bandLoss = healthLoss(
    [...rulesByPage.values()].map((p) => ({ error: p.error.size, warning: p.warning.size, notice: p.notice.size })),
    htmlResults.length,
  );
  // v7: what no scored page carries, charged once (siteLevelLoss).
  const siteRules = useFindings && htmlResults.length ? siteLevelRules(findings, htmlUrls) : [];
  const siteLevel = siteLevelLoss(siteRules);
  bandLoss.site = siteLevel.total;
  const rounded = htmlResults.length
    ? Math.max(0, Math.round(100 - bandLoss.error - bandLoss.warning - bandLoss.notice - bandLoss.site))
    : null;
  // Never a perfect 100 while an error remains (overview.siteHealth does the same).
  const siteErrors = siteLevel.rules.some((r) => r.severity === 'error');
  const health = rounded === 100 && (affectedErrorPages > 0 || siteErrors) ? 99 : rounded;

  // The same loss, attributed to each rule: on every scored page a failing rule
  // costs its severity's weight, scaled by that page's share of the 100-point
  // cap, over the pages scored. The points of one severity's rules add up to
  // that severity's bandLoss — it is healthLoss's arithmetic, kept per rule so
  // "why did warnings cost 22" can be answered rule by rule.
  const ruleLoss = new Map();
  if (htmlResults.length) {
    for (const page of rulesByPage.values()) {
      const raw = page.error.size * HEALTH_WEIGHTS.error
        + page.warning.size * HEALTH_WEIGHTS.warning
        + page.notice.size * HEALTH_WEIGHTS.notice;
      if (!raw) continue;
      const scale = Math.min(100, raw) / raw;
      for (const severity of Object.keys(HEALTH_WEIGHTS)) {
        for (const rule of page[severity]) {
          const key = `${severity}|${rule}`;
          const entry = ruleLoss.get(key) || { ruleId: rule, severity, pages: 0, cappedPages: 0, points: 0 };
          entry.pages += 1;
          if (scale < 1) entry.cappedPages += 1;
          entry.points += (HEALTH_WEIGHTS[severity] * scale) / htmlResults.length;
          ruleLoss.set(key, entry);
        }
      }
    }
  }

  // The exact loss with some rules fixed (keys `${severity}|${ruleId}`),
  // recomputed page by page. A rule's own points are NOT what fixing it gains
  // on a page at the 100-point cap: the page's other rules take up the slack
  // (fix 3.6 — the assistant subtracted shares and over-promised).
  const pageList = [...rulesByPage.values()];
  const exactLossWithout = (fixed) => {
    if (!htmlResults.length) return 0;
    let pages = 0;
    for (const page of pageList) {
      let raw = 0;
      for (const severity of Object.keys(HEALTH_WEIGHTS)) {
        for (const rule of page[severity]) if (!fixed.has(`${severity}|${rule}`)) raw += HEALTH_WEIGHTS[severity];
      }
      pages += Math.min(100, raw);
    }
    const site = siteLevelLoss(siteRules.filter((r) => !fixed.has(`${r.severity}|${r.ruleId}`))).total;
    return pages / htmlResults.length + site;
  };
  const exactLoss = exactLossWithout(new Set());
  // One rule at a time, only the pages carrying it change.
  const rawOf = (page) => Object.keys(HEALTH_WEIGHTS).reduce((sum, sev) => sum + page[sev].size * HEALTH_WEIGHTS[sev], 0);
  const gainIfFixed = (severity, rule) => {
    let pages = 0;
    if (htmlResults.length && HEALTH_WEIGHTS[severity]) {
      for (const page of pageList) {
        if (!page[severity]?.has(rule)) continue;
        const raw = rawOf(page);
        pages += Math.min(100, raw) - Math.min(100, raw - HEALTH_WEIGHTS[severity]);
      }
      pages /= htmlResults.length;
    }
    const site = siteLevel.total
      - siteLevelLoss(siteRules.filter((r) => !(r.severity === severity && r.ruleId === rule))).total;
    return pages + site;
  };

  return {
    errors,
    warnings,
    notices,
    health,
    exactLoss,
    exactLossWithout,
    // Fix 3.5: pages whose problems add up to 100 points or more. They score 0
    // and further problems on them no longer move the site score.
    pagesAtFloor: pageList.filter((page) => rawOf(page) >= 100).length,
    // Exact points each severity cost (healthScoreBreakdown apportions them).
    bandLoss,
    // Exact points each rule cost, largest first. Page rules sum per severity to
    // bandLoss[severity]; the `siteLevel` ones sum to bandLoss.site.
    // `gainIfFixed` is what fixing that rule alone would win back, exactly.
    ruleLoss: [
      ...ruleLoss.values(),
      ...siteLevel.rules.map((r) => ({ ruleId: r.ruleId, severity: r.severity, pages: 0, cappedPages: 0, points: r.points, siteLevel: r.kind })),
    ].map((r) => ({ ...r, gainIfFixed: gainIfFixed(r.severity, r.ruleId) }))
      .sort((a, b) => b.points - a.points),
    indexable: htmlResults.filter((item) => item.indexability === 'Indexable').length,
    htmlCount: htmlResults.length,
    refusedCount: internalResults.filter((item) => item.crawlRefused).length,
    affectedErrorPages,
    affectedWarningPages,
    affectedNoticePages,
    affectedAnyPages,
  };
}

// Structured version of the same weighted breakdown, for an always-visible
// panel rather than a hover-only tooltip — a score with a hidden formula
// isn't credible to a client. Lists every tier, even ones contributing zero,
// so the panel reads as the whole formula, not just the parts that hurt.
//
// ── Why the rounding is apportioned rather than per-band ────────────────────
//
// The parts have to add up to the whole, and until now they did not. `health`
// rounds ONCE, at the end (`round(100 - a - b - c)`); this rounded each band
// separately and the panel printed their sum as "how the N points were lost".
// Two different roundings of the same arithmetic disagree constantly — a site
// with 2 HTML pages and one page in error scored 78 beside the words "How the
// 23 points were lost", and 100 − 78 is 22. On the one panel in the product
// whose entire job is to show its working, that is the worst possible defect:
// it invites the reader to check the number and then fails the check.
//
// So the deductions are apportioned by LARGEST REMAINDER against the score the
// crawler actually published. Each band gets the floor of its exact
// contribution, and the leftover points — always fewer than three — go to the
// bands with the largest fractional parts. The result sums to `100 - health`
// exactly, by construction, and each band still lands within a point of its
// true weight. The bars are still the real formula; they just reconcile.
//
// The published score is NOT recomputed here. It is stored on runs, drives the
// dashboard's composite and appears in exports, so the display bends to the
// score and never the other way round.
export function healthScoreBreakdown(metrics) {
  if (!metrics || metrics.health === null) return [];
  const denominator = Math.max(metrics.htmlCount, 1);

  const bands = [
    { label: 'Errors', key: 'error', pages: metrics.affectedErrorPages, weight: HEALTH_WEIGHTS.error },
    { label: 'Warnings', key: 'warning', pages: metrics.affectedWarningPages, weight: HEALTH_WEIGHTS.warning },
    { label: 'Notices', key: 'notice', pages: metrics.affectedNoticePages, weight: HEALTH_WEIGHTS.notice },
    // v7: charged once for the site, not per page (siteLevelLoss). Only shown
    // when it cost something, so older stored metrics read as before.
    ...(Number(metrics.bandLoss?.site) > 0
      ? [{ label: 'Site-wide', key: 'site', pages: 0, weight: SITE_LEVEL_WEIGHTS.site.error }]
      : []),
  ].map((b) => {
    // v5 metrics carry each band's exact loss; a caller with only page counts
    // (older stored metrics) gets the page-share approximation.
    const exact = metrics.bandLoss
      ? Number(metrics.bandLoss[b.key]) || 0
      : ((b.pages || 0) / denominator) * b.weight;
    return { ...b, exact, points: Math.floor(exact) };
  });

  // What the score says was lost. `health` is clamped at 0, so on a site bad
  // enough to bottom out this is 100 and the bands are scaled down to fit it —
  // which is right: the panel must explain the score that was published, not
  // the one the unclamped arithmetic would have given.
  const target = 100 - metrics.health;
  const exactTotal = bands.reduce((sum, b) => sum + b.exact, 0);
  if (exactTotal > 0 && Math.abs(exactTotal - target) > 0.5) {
    // Clamped, or a caller passed a score from a different computation. Rescale
    // to the published figure before apportioning, rather than printing bands
    // that sum to something else.
    const scale = target / exactTotal;
    bands.forEach((b) => { b.exact *= scale; b.points = Math.floor(b.exact); });
  }

  let remaining = target - bands.reduce((sum, b) => sum + b.points, 0);
  // Largest fractional part first; ties broken by weight so a point lands on
  // the more serious band, and the order is stable run to run.
  const order = [...bands].sort(
    (a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)) || b.weight - a.weight,
  );
  for (const band of order) {
    if (remaining <= 0) break;
    band.points += 1;
    remaining -= 1;
  }

  return bands.map(({ label, key, pages, weight, points }) => ({ label, key, pages, weight, points }));
}

// Plain-language breakdown so a health score is never an unexplained number.
// Points lost mirror the weights above exactly.
// Built from healthScoreBreakdown rather than recomputing the weights, so the
// sentence in a tooltip and the bars in the panel can never quote two different
// numbers for one deduction. They did before: this rounded per band and the
// panel summed those, while the score rounded once.
const BAND_NOUN = { Errors: 'errors', Warnings: 'warnings', Notices: 'notices' };

export function healthScoreExplanation(metrics) {
  if (!metrics || metrics.health === null) return 'Run a crawl to calculate site health.';
  const parts = healthScoreBreakdown(metrics)
    .filter((b) => b.pages || (b.key === 'site' && b.points))
    .map((b) => (b.key === 'site'
      ? `−${b.points} for site-wide problems`
      : `−${b.points} from ${b.pages} page(s) with ${BAND_NOUN[b.label]}`));
  if (!parts.length) return 'No issues found — a clean 100.';
  return `Starting from 100: ${parts.join(', ')}. That is ${metrics.health} out of 100.`;
}

// ── Issue overview ──────────────────────────────────────────────────────────
// Groups the crawl's per-URL issues into one row per distinct issue, ordered by
// severity then by how many URLs it touches. Findings marked resolved or false
// positive are excluded so the overview tracks outstanding work.
export function issueGroups(results, allFindings = []) {
  const findings = withoutCdnManaged(allFindings);
  const dismissed = new Set(
    findings.filter((f) => DISMISSED.includes(f.reviewStatus)).map((f) => `${f.ruleId}|${f.url}`),
  );
  const map = new Map();
  for (const result of results) {
    if (isCdnManagedUrl(result.url)) continue;
    for (const issue of result.issues || []) {
      if (dismissed.has(`${issue.id}|${result.url}`)) continue;
      const existing = map.get(issue.id) || {
        id: issue.id,
        label: issue.label,
        severity: issue.severity,
        urls: [],
      };
      existing.urls.push(result.url);
      map.set(issue.id, existing);
    }
  }
  return [...map.values()].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
    return bySeverity !== 0 ? bySeverity : b.urls.length - a.urls.length;
  });
}

// A page×check matrix can't represent a whole-site finding without either
// double-counting it per host or dropping it — this is issueGroups()'s
// counterpart for the ~12 catalog entries that carry a non-'page' scope
// (site/template/resource), read directly from `findings` rather than from
// any one page's `.issues`, since these aren't really about one page. Each
// finding already carries its own `reviewStatus`, so dismissal-checking here
// is a direct field check rather than issueGroups()'s composite-key lookup.
export function siteScopedGroups(findings = []) {
  const map = new Map();
  for (const f of withoutCdnManaged(findings)) {
    if (DISMISSED.includes(f.reviewStatus)) continue;
    const scope = f.scope || 'page';
    if (scope === 'page') continue;
    const existing = map.get(f.ruleId) || {
      id: f.ruleId,
      label: f.title,
      severity: f.severity,
      scope,
      urls: [],
    };
    existing.urls.push(f.url);
    map.set(f.ruleId, existing);
  }
  return [...map.values()].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
    return bySeverity !== 0 ? bySeverity : b.urls.length - a.urls.length;
  });
}

// ── SEO snapshot (Passed Checks / On-Page Issues / Quick Wins / Indexability
//    Risks — the SWOT quadrants, in SEO-native language) ─────────────────────
// A quadrant read of a single run's own findings — there is no second crawl or
// competitor data here, so this is deliberately scoped to what one run's
// catalog coverage actually supports, not a trend or a rival comparison:
//   Passed Checks       — catalog checks that came back clean.
//   On-Page Issues      — confirmed on-page/content problems (Metadata,
//                         Content, Links, Accessibility & Social, Performance).
//   Indexability Risks  — problems that risk whether pages can be crawled or
//                         indexed at all (Indexability, Technical) — the ones
//                         that can get worse, not just the ones that already
//                         fired.
//   Quick Wins          — the catalog's own "Low Priority" tier: notice-
//                         severity items, i.e. quick, non-urgent wins.
// Severity partitions Indexability Risks/On-Page Issues from Quick Wins
// (notice vs. error/warning) and category partitions Indexability Risks from
// On-Page Issues, so a given issue id can only ever land in exactly one
// quadrant.
const RISK_CATEGORIES = new Set(['Indexability', 'Technical']);

function snapshotItem(group, catalogById) {
  const meta = catalogById.get(group.id);
  return {
    id: group.id,
    label: group.label,
    detail: meta?.description || '',
    severity: group.severity,
    count: group.urls.length,
  };
}

export function buildSeoSnapshot(pages, groups, catalog) {
  const catalogById = new Map(catalog.map((c) => [c.id, c]));

  // Strengths: how much of the catalog's automatic coverage came back clean.
  const flaggedIds = new Set(groups.map((g) => g.id));
  const automaticChecks = catalog.filter((c) => c.detection === 'Automatic');
  const passedCount = automaticChecks.filter((c) => !flaggedIds.has(c.id)).length;

  const categoryTotals = new Map();
  for (const c of automaticChecks) categoryTotals.set(c.category, (categoryTotals.get(c.category) || 0) + 1);
  const flaggedCategories = new Set(
    groups.map((g) => catalogById.get(g.id)?.category).filter(Boolean),
  );
  const cleanCategories = [...categoryTotals.entries()]
    .filter(([category]) => !flaggedCategories.has(category))
    .sort((a, b) => b[1] - a[1]);

  const htmlPages = pages.filter(isHtmlPage);
  const indexableCount = htmlPages.filter((p) => p.indexability === 'Indexable').length;
  const indexableRatio = htmlPages.length ? indexableCount / htmlPages.length : null;

  const strengths = [];
  if (automaticChecks.length) {
    strengths.push({
      id: 'checks-clean',
      label: `${passedCount} of ${automaticChecks.length} checks clean`,
      detail: 'No findings across these automatic checks this run.',
    });
  }
  for (const [category, count] of cleanCategories.slice(0, 3)) {
    strengths.push({
      id: `category-${category}`,
      label: `${category}: ${count}/${count} checks clean`,
      detail: `Every automatic ${category.toLowerCase()} check passed.`,
    });
  }
  if (indexableRatio !== null && indexableRatio >= 0.9) {
    strengths.push({
      id: 'indexable-ratio',
      label: `${indexableCount} of ${htmlPages.length} HTML pages indexable`,
      detail: 'Most pages are eligible to appear in search results.',
    });
  }

  // groups is already sorted severity-first then by affected-page count
  // (issueGroups), and filtering preserves that order.
  const threatGroups = groups.filter(
    (g) => g.severity !== 'notice' && RISK_CATEGORIES.has(catalogById.get(g.id)?.category),
  );
  const weaknessGroups = groups.filter(
    (g) => g.severity !== 'notice' && !RISK_CATEGORIES.has(catalogById.get(g.id)?.category),
  );
  const opportunityGroups = groups.filter((g) => g.severity === 'notice');

  return {
    strengths: strengths.slice(0, 4),
    weaknesses: weaknessGroups.slice(0, 3).map((g) => snapshotItem(g, catalogById)),
    threats: threatGroups.slice(0, 3).map((g) => snapshotItem(g, catalogById)),
    opportunities: opportunityGroups.slice(0, 3).map((g) => snapshotItem(g, catalogById)),
  };
}

// ── Issue overview grouping ─────────────────────────────────────────────────
// Organizes issueGroups()'s flat list into the catalog's own category
// sections (Technical, Indexability, Metadata, ...) — reusing the category
// each card already shows as its eyebrow label, just using it to group
// instead of only to label. A group whose id has no catalog match (shouldn't
// happen post-fix, but a live crawl can still be mid-flight) falls into an
// "Other" section rather than silently vanishing.
export function groupsByCategory(groups, catalogById) {
  const sections = new Map();
  for (const g of groups) {
    const category = catalogById.get(g.id)?.category || "Other";
    const list = sections.get(category) || [];
    list.push(g);
    sections.set(category, list);
  }
  return [...sections.entries()]
    .map(([category, items]) => ({
      category,
      items,
      affectedPages: new Set(items.flatMap((g) => g.urls)).size,
      worstSeverity: SEVERITY_ORDER.find((s) => items.some((g) => g.severity === s)) || "info",
    }))
    .sort((a, b) => {
      const bySeverity = SEVERITY_ORDER.indexOf(a.worstSeverity) - SEVERITY_ORDER.indexOf(b.worstSeverity);
      return bySeverity !== 0 ? bySeverity : b.affectedPages - a.affectedPages;
    });
}

// ── What a finding says to do ───────────────────────────────────────────────
// The analyzer writes page-specific advice onto a finding: a suggested value
// (a rewritten title, a starter meta description, an H1) in recommendedValue,
// and for some rules a recommendation built from this page's own evidence —
// the sitemap fix naming the canonical URL, the robots.txt line naming the real
// domain. The report showed only the catalog's text for the rule, so that
// advice reached the Excel export and nowhere else. `fix` is null when the
// finding only repeats the catalog text, which the issue card already shows.
export function findingFix(finding, entry) {
  const raw = finding?.recommendedValue;
  const suggestion = raw === undefined || raw === null ? '' : String(raw).trim();
  const own = String(finding?.recommendation || '').trim();
  const generic = String(entry?.recommendation || '').trim();
  return {
    suggestion: suggestion || null,
    fix: own && own !== generic ? own : null,
  };
}

// ── Did the crawl reach the whole site, and run every check? ────────────────
// Why a crawl was partial, and which checks it could not run, in words.
//
// `truncated` is set by the page budget, the depth limit and crawl traps alike,
// so "it reached its budget" (and "raise the budget") is said only when the
// crawler recorded budgetReached; a run stored before that flag existed is read
// as budget-limited when nothing else explains its truncation.
//
// `notEvaluated` / `partlyChecked` come from the analyzer's coverage block
// (run.summary.coverage), grouped by reason so a capped crawl reads as one
// sentence naming its two link checks, not two sentences.
export function crawlCoverageNotice(run, catalogById = new Map()) {
  const sum = run?.summary || {};
  // run.budget is the budget the run ACTUALLY executed with, resolved against
  // the admin limit at the moment it started (crawlScope/run/manager.js).
  // run.options is what the row was created with, which is the same number
  // only when nothing clamped it — so a run cut from 5,000 to 500 used to
  // report "budget 5,000 pages", the one figure nobody got. Falls back to
  // options for runs that predate the column.
  const limit = Number(run?.budget?.granted ?? run?.options?.maxUrls);
  const depthCap = Number(run?.options?.maxDepth);
  const budgetReached = sum.budgetReached !== undefined
    ? Boolean(sum.budgetReached)
    : Boolean(sum.truncated && !sum.depthLimited && !sum.edgesTruncated && !sum.trapTemplates?.length);
  const reasons = [];
  if (run?.status === 'stopped') reasons.push('it was stopped before it finished');
  // Interrupted and resumed, and the pages stored before the interruption could
  // not be loaded back: they have rows but are not in this analysis.
  if (sum.resumed?.reloadFailed) {
    reasons.push('it was interrupted, and the pages it had stored before then could not be reloaded into this analysis');
  }
  if (budgetReached) {
    reasons.push(Number.isFinite(limit) && limit > 0
      ? `it reached its budget of ${limit.toLocaleString('en-US')} pages`
      : 'it reached its page budget');
  }
  if (sum.depthLimited) {
    reasons.push(Number.isFinite(depthCap) && depthCap > 0
      ? `pages deeper than ${depthCap} clicks from the homepage were not followed`
      : 'pages past the depth limit were not followed');
  }
  if (sum.edgesTruncated) reasons.push('the internal link graph hit its size limit');
  if (sum.trapTemplates?.length) {
    reasons.push(`${sum.trapTemplates.length} URL pattern`
      + `${sum.trapTemplates.length === 1 ? ' was' : 's were'} capped as a crawler trap`);
  }

  const byReason = (entries = []) => {
    const groups = new Map();
    for (const { ruleId, reason } of entries) {
      const titles = groups.get(reason) || [];
      titles.push(catalogById.get(ruleId)?.title || ruleId);
      groups.set(reason, titles);
    }
    return [...groups].map(([reason, titles]) => ({ reason, titles }));
  };

  return {
    limit: Number.isFinite(limit) && limit > 0 ? limit : null,
    partial: reasons.length > 0,
    reasons,
    budgetReached,
    // Set only when the run asked for more pages than it was allowed, so the
    // page can name the limit that cut it instead of leaving "why is this
    // number smaller than the one I typed" to be guessed at.
    clamped: run?.budget?.clamped
      ? {
        requested: Number(run.budget.requested),
        granted: Number(run.budget.granted),
        source: run.budget.source,
      }
      : null,
    notEvaluated: byReason(sum.coverage?.notEvaluated),
    partlyChecked: byReason(sum.coverage?.partial),
    // Pages reached but not audited (robots.txt closing them to CrawlScope
    // while leaving them open to Google), each as one sentence.
    pagesNotAudited: (sum.coverage?.pagesNotAudited || []).map((entry) => entry.reason).filter(Boolean),
  };
}

// One review decision applied to many findings, split into requests the review
// endpoint accepts (at most 5,000 reviews each; server api/routes.js).
export const REVIEW_BATCH_SIZE = 5_000;
export function reviewBatches(findingIds, reviewStatus, size = REVIEW_BATCH_SIZE) {
  const batches = [];
  for (let at = 0; at < findingIds.length; at += size) {
    batches.push(findingIds.slice(at, at + size).map((findingId) => ({ findingId, reviewStatus, reviewerNotes: '' })));
  }
  return batches;
}

// ── One row per rule ────────────────────────────────────────────────────────
// issueGroups() reads each page's .issues and siteScopedGroups() reads the
// findings, and a template- or site-scoped finding reaches BOTH: the analyzer
// puts every finding on its page's .issues list. So a rule collapsed to
// "template" was listed twice, with the same id — the issue list showed it
// twice, the tab counts counted it twice, and the duplicate React key left
// stale rows behind when the severity tabs were switched.
//
// Merged per rule, page by page: a page's count is the larger of the two
// copies, so an exact duplicate collapses to one and a rule genuinely split
// across page and template scope keeps every occurrence. The non-page scope
// wins, since that copy says what kind of fix it is.
export function mergeRuleGroups(groups) {
  const byId = new Map();
  for (const g of groups) {
    const seen = byId.get(g.id);
    if (!seen) {
      byId.set(g.id, { ...g, urls: [...g.urls] });
      continue;
    }
    const tally = (urls) => urls.reduce((m, u) => m.set(u, (m.get(u) || 0) + 1), new Map());
    const a = tally(seen.urls);
    const b = tally(g.urls);
    const urls = [];
    for (const u of new Set([...a.keys(), ...b.keys()])) {
      for (let i = 0; i < Math.max(a.get(u) || 0, b.get(u) || 0); i += 1) urls.push(u);
    }
    const scope = [seen.scope, g.scope].find((s) => s && s !== 'page') || seen.scope || g.scope;
    byId.set(g.id, { ...seen, ...(scope ? { scope } : {}), urls });
  }
  return [...byId.values()];
}

// ── Which problem first ─────────────────────────────────────────────────────
// The run's own order (server rule-order.js: severity, site-wide first, then how
// much the affected pages matter), the one the workbook and the email use too,
// with its reason per rule. A run analysed before it existed keeps severity
// then affected pages.
export function orderIssueGroups(groups, ruleOrder = null) {
  const ranked = new Map((ruleOrder || []).map((row) => [row.ruleId, row]));
  const rankOf = (id) => ranked.get(id)?.rank ?? Number.MAX_SAFE_INTEGER;
  return [...groups]
    .map((group) => ({ ...group, reason: ranked.get(group.id)?.reason || null }))
    .sort((a, b) =>
      rankOf(a.id) - rankOf(b.id)
      || SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
      || (b.pages || 0) - (a.pages || 0));
}

// ── What changed since the last crawl ──────────────────────────────────────
// run.summary.comparison (run/comparison.js on the server): new / fixed /
// persisting issues against the previous crawl of the same site, and how many
// false positives were carried over from it. null when there was no previous
// crawl to compare with.
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const plural = (count, one, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

export function crawlComparison(run) {
  const comparison = run?.summary?.comparison;
  if (!comparison?.totals) return null;
  const { totals } = comparison;
  const carried = Number(comparison.carriedReviews) || 0;
  // Spelled out rather than toLocaleDateString, whose month abbreviations
  // differ between ICU versions ("Sep" / "Sept").
  const finished = comparison.previousFinishedAt ? new Date(comparison.previousFinishedAt) : null;
  const since = finished && Number.isFinite(finished.getTime())
    ? `${finished.getUTCDate()} ${MONTHS_SHORT[finished.getUTCMonth()]} ${finished.getUTCFullYear()}`
    : null;
  const sentence = `${since ? `Since the crawl of ${since}` : 'Since the last crawl'}: `
    + `${plural(totals.new, 'new issue')}, ${totals.fixed.toLocaleString('en-US')} fixed, `
    + `${totals.persisting.toLocaleString('en-US')} still open.`
    + (carried ? ` ${plural(carried, 'false positive')} ${carried === 1 ? 'was' : 'were'} carried over from it.` : '');
  // Fix 3.4: the same site scored 87 on 50 pages and 26 on 1,850, so a change
  // between crawls with different page budgets is not a like-for-like change.
  const budget = Number(comparison.pageBudget) || null;
  const previousBudget = Number(comparison.previousPageBudget) || null;
  const budgetChanged = Boolean(budget && previousBudget && budget !== previousBudget);
  const budgetWarning = budgetChanged
    ? `The page budget changed from ${previousBudget.toLocaleString('en-US')} to ${budget.toLocaleString('en-US')} pages, `
      + 'so the score and these counts cover a different set of pages and are not a like-for-like change.'
    : null;
  return { since, totals, byRule: comparison.byRule || {}, carried, sentence, budgetChanged, budgetWarning };
}

// One rule's movement since the last crawl, or null when it did not move.
export function ruleTrend(comparison, ruleId) {
  const trend = comparison?.byRule?.[ruleId];
  if (!trend || (!trend.new && !trend.fixed)) return null;
  const parts = [];
  if (trend.new) parts.push(`${trend.new.toLocaleString('en-US')} new`);
  if (trend.fixed) parts.push(`${trend.fixed.toLocaleString('en-US')} fixed`);
  return `${parts.join(', ')} since the last crawl`;
}

// A finding's evidence as two lines: what it means (`detail`, e.g. "2 redirect
// hops", "HTTP 404 Not Found") and what was found (`detectedValue`: the hops,
// the link text, the title itself). Rows used to print `detail || value`, so a
// finding with both showed only the first. The value is left off when it says
// the same thing, or is only a placeholder for "nothing there".
const ABSENT_VALUES = new Set(['(absent)', '(none)']);
const EVIDENCE_MAX = 240;

export function findingEvidence(finding) {
  const detail = String(finding?.detail ?? '').trim();
  const raw = finding?.detectedValue;
  const value = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!detail) return { primary: value || '—', secondary: null };
  const secondary = value && value !== detail && !ABSENT_VALUES.has(value)
    ? (value.length > EVIDENCE_MAX ? `${value.slice(0, EVIDENCE_MAX - 1)}…` : value)
    : null;
  return { primary: detail, secondary };
}

// The issue cards on one page's own view. Page- AND template-scoped findings:
// a template finding is a page defect found on most pages, so it is on this
// page too, and it counts toward Site Health; leaving it off the page's own
// view made a page "have" a problem it did not list. Dismissed findings are
// left out, matching the page table's issue count.
export function pageIssueCards(findings, pageUrl, catalogById, pagesByRule = new Map()) {
  return findings
    .filter((f) => f.url === pageUrl
      && PAGE_LEVEL_SCOPES.has(f.scope || 'page')
      && !DISMISSED.includes(f.reviewStatus))
    .map((f) => {
      const entry = catalogById.get(f.ruleId);
      const { suggestion, fix } = findingFix(f, entry);
      const evidence = findingEvidence(f);
      return {
        // Per finding, not per rule: a page with two broken links has two.
        key: f.id || `${f.ruleId}|${f.targetUrl || ''}|${f.detail || ''}`,
        id: f.ruleId,
        title: entry?.title || f.title || f.ruleId,
        severity: f.severity,
        detected: evidence.primary === '—' ? null : evidence.primary,
        found: evidence.secondary,
        // Counted on the first 5 MB of a larger page: a floor, not the count.
        truncated: Boolean(f.sourceTruncated),
        targetUrl: f.targetUrl || null,
        suggestion,
        description: entry?.description || null,
        recommendation: fix || entry?.recommendation || null,
        pages: pagesByRule.get(f.ruleId) || 1,
      };
    });
}

// ── Effective issues & count hierarchy ──────────────────────────────────────
// A crawled page's embedded `.issues` is `quickIssues()` output from crawl time
// (crawler.js) — a small synchronous rule set evaluated per-page as it's fetched.
// The full picture — analyzer.js's whole rule catalog, with detectedValue/
// recommendedValue — only exists in `findings`, fetched once after the crawl
// completes, and is never written back onto the stored per-page rows. Left
// alone, that means "Issues found" cards, this table's Issues column, and the
// SEO snapshot quadrants all show the SMALLER crawl-time set forever, while
// "Issue review" and the Excel export show the full one — two different
// detection passes presented as if they were one number.
//
// This re-derives every page's `.issues` from `findings` once findings exist,
// so everything downstream reads the same, authoritative set. Dismissed
// findings (False positive / Resolved) are excluded here too, matching
// `issueGroups`'s existing dismissal semantics — a page you've already
// resolved shouldn't still show a live issue badge for it.
export function withEffectiveIssues(results, allFindings = []) {
  if (!allFindings.length) return results;
  const findings = withoutCdnManaged(allFindings);
  const dismissed = new Set(
    findings.filter((f) => DISMISSED.includes(f.reviewStatus)).map((f) => `${f.ruleId}|${f.url}`),
  );
  const byUrl = new Map();
  for (const f of findings) {
    if (dismissed.has(`${f.ruleId}|${f.url}`)) continue;
    // Site/template/resource-scoped findings don't belong on any one page's
    // issue list — the URL they're attached to (robots.txt, llms.txt, a
    // representative host, a specific asset) is where the check happened to
    // run, not "this page has this problem." They live in
    // siteScopedGroups()'s own section instead.
    if ((f.scope || 'page') !== 'page') continue;
    const list = byUrl.get(f.url) || [];
    list.push({ id: f.ruleId, label: f.title, severity: f.severity, category: f.category });
    byUrl.set(f.url, list);
  }
  return results.map((r) => ({ ...r, issues: byUrl.get(r.url) || [] }));
}

// One coherent count hierarchy instead of several numbers that look related
// but are actually different units of different things:
//   URLs fetched (all content types, incl. external)
//     └─ HTML pages (the audit universe)
//          └─ page findings + site findings + resource findings
//               └─ occurrences (page findings only — see below)
//                    └─ issue types / root-cause groups (distinct checks that fired)
// In this codebase issue types and root-cause groups are currently the same
// number — nothing here consolidates several related rule ids into one fix
// action yet, so the hierarchy is honestly four tiers, not five.
//
// `occurrences` (page-level) is computed TWO independent ways — once per
// issue type (summing each group's affected-URL list) and once per page
// (summing each page's own issue count) — and asserted equal. They're built
// from the same underlying data via different code paths, so this is a real
// invariant, not a tautology: `reconciled` goes false, loudly, if a future
// edit ever lets them drift apart. Site/resource/template occurrences are
// counted separately (from siteScopedGroups()) and are NEVER added into this
// page-level total — a site-wide finding isn't one more "page finding."
export function buildCountHierarchy(results, effectivePages, metrics, groups, siteGroups = []) {
  const occurrencesByCheck = groups.reduce((sum, g) => sum + g.urls.length, 0);
  const occurrencesByPage = effectivePages.reduce((sum, p) => sum + (p.issues || []).length, 0);
  const byScope = (scope) =>
    siteGroups.filter((g) => g.scope === scope).reduce((sum, g) => sum + g.urls.length, 0);
  return {
    urlsFetched: results.length,
    htmlPages: metrics.htmlCount,
    siteOccurrences: byScope('site'),
    resourceOccurrences: byScope('resource'),
    templateOccurrences: byScope('template'),
    occurrences: occurrencesByCheck,
    occurrencesByCheck,
    occurrencesByPage,
    issueTypes: groups.length,
    rootCauseGroups: groups.length,
    reconciled: occurrencesByCheck === occurrencesByPage,
  };
}

// ── Backlog (issues carried across scheduled runs) ─────────────────────────
// How long a still-open issue has been sitting there, and whether it's
// getting better or worse — only meaningful for a scheduled project with
// real crawl history, so this is built from a bounded window of *previous*
// runs' findings (fetched by the page, not by this module) rather than from
// anything stored per-run today. `crawl_runs.summary.counts` (see
// worker/index.js) only carries severity totals, not a per-check breakdown,
// so there is no cheap server-side shortcut here — this walks the findings
// arrays the existing /runs/:id/findings endpoint already returns.
export const BACKLOG_HISTORY_WINDOW = 6;

function ruleCounts(findings = []) {
  const map = new Map();
  for (const f of findings) {
    if (DISMISSED.includes(f.reviewStatus)) continue;
    const existing = map.get(f.ruleId) || { id: f.ruleId, label: f.title, severity: f.severity, count: 0 };
    existing.count += 1;
    map.set(f.ruleId, existing);
  }
  return map;
}

// `historyRuns`: [{ id, finishedAt, findings }], strictly before the current
// run, ordered newest-first — as many as the caller fetched (bounded by
// BACKLOG_HISTORY_WINDOW). A rule only counts as "backlog" once it has shown
// up in the current run AND at least the one immediately before it; a rule
// that only ever appeared once is new, not a backlog. `openEnded` on an item
// means the streak ran to the edge of the fetched window while still
// present — the issue may be older than `runsPresent` says, just not
// verifiably so from what was fetched.
export function buildBacklog(currentFindings, historyRuns = []) {
  if (!historyRuns.length) return { items: [], windowRuns: 0 };
  const current = ruleCounts(currentFindings);
  const history = historyRuns.map((r) => ({ ...r, counts: ruleCounts(r.findings) }));

  const items = [];
  for (const [ruleId, cur] of current) {
    let runsPresent = 1; // the current run
    let firstSeenAt = null;
    let openEnded = true;
    for (const h of history) {
      const prevCount = h.counts.get(ruleId)?.count || 0;
      if (prevCount <= 0) { openEnded = false; break; }
      runsPresent += 1;
      firstSeenAt = h.finishedAt;
    }
    if (runsPresent < 2) continue; // first appearance this run — not backlog yet
    const previousCount = history[0]?.counts.get(ruleId)?.count || 0;
    const changePercent = previousCount > 0
      ? Math.round(((cur.count - previousCount) / previousCount) * 100)
      : null;
    items.push({
      id: ruleId,
      label: cur.label,
      severity: cur.severity,
      count: cur.count,
      previousCount,
      changePercent,
      runsPresent,
      firstSeenAt: firstSeenAt || history[0]?.finishedAt || null,
      openEnded,
    });
  }

  items.sort((a, b) => {
    if (b.runsPresent !== a.runsPresent) return b.runsPresent - a.runsPresent;
    return SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
  });
  return { items, windowRuns: historyRuns.length };
}

// ── Summary text builders (copyable) ────────────────────────────────────────
// Deterministic, data-only recaps of everything else on the page — never a
// generated narrative, so each is exactly as trustworthy as the numbers it's
// built from and never drifts from them. Each is a fixed number of lines
// regardless of site size (a handful of overview facts + a bounded top-N
// list), so none of them can balloon on a large crawl.
function hostOf(url) {
  try { return new URL(url || '').hostname; } catch { return url || 'this site'; }
}

// Page-scope and site-scope issues, unified into one priority-ordered list —
// the same severity-then-affected-count ordering issueGroups/siteScopedGroups
// already use individually, just interleaved so "what to fix first" reads as
// one list instead of two.
function combinedPriorityGroups(groups = [], siteGroups = []) {
  return [...groups, ...siteGroups].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
    return bySeverity !== 0 ? bySeverity : b.urls.length - a.urls.length;
  });
}

// A deterministic, data-only recap of everything else on the page, not a
// generated narrative — so it's exactly as trustworthy as the numbers it's
// built from, and never drifts from them. It's a fixed number of bullet
// lines regardless of site size, so it stays comfortably under a 1000-word
// ceiling for any crawl this app produces.
export function buildExecutiveSummaryText({ run, metrics, counts, seoSnapshot, groups = [], backlog }) {
  if (!metrics || !counts) return '';
  const host = hostOf(run?.url);
  const when = run?.finished_at || run?.started_at || run?.created_at;
  const lines = [];

  lines.push(`SEO CRAWL SUMMARY — ${host}`);
  if (when) lines.push(`Crawled ${new Date(when).toLocaleString()}`);
  lines.push('');

  lines.push('OVERVIEW');
  lines.push(`- Site health: ${metrics.health ?? '—'}/100 (${metrics.errors} error, ${metrics.warnings} warning, ${metrics.notices} notice findings)`);
  const indexablePct = counts.htmlPages ? Math.round((metrics.indexable / counts.htmlPages) * 100) : 0;
  lines.push(`- ${counts.htmlPages} pages audited; ${metrics.indexable} indexable (${indexablePct}%)`);
  lines.push(`- ${counts.occurrences} page-level issue occurrences across ${counts.issueTypes} distinct checks`);
  const nonPageTotal = counts.siteOccurrences + counts.resourceOccurrences + counts.templateOccurrences;
  if (nonPageTotal > 0) {
    lines.push(`- ${counts.siteOccurrences} site-wide, ${counts.resourceOccurrences} resource, ${counts.templateOccurrences} template-level finding(s) — tracked separately, not in the counts above`);
  }
  lines.push('');

  const topIssues = [...groups].sort((a, b) => b.urls.length - a.urls.length).slice(0, 5);
  if (topIssues.length) {
    lines.push('TOP ISSUES');
    for (const g of topIssues) {
      lines.push(`- ${g.label} — ${g.urls.length} page${g.urls.length === 1 ? '' : 's'} (${g.severity})`);
    }
    lines.push('');
  }

  if (seoSnapshot) {
    lines.push('SEO SNAPSHOT');
    lines.push(`- ${seoSnapshot.strengths[0]?.label || 'Passed checks not available'}`);
    lines.push(`- On-page issues flagged: ${seoSnapshot.weaknesses.length}`);
    lines.push(`- Quick wins queued: ${seoSnapshot.opportunities.length}`);
    lines.push(`- Indexability risks: ${seoSnapshot.threats.length}`);
    lines.push('');
  }

  if (backlog?.items?.length) {
    const oldest = backlog.items[0];
    lines.push('BACKLOG');
    lines.push(`- ${backlog.items.length} issue(s) carried over from a previous crawl`);
    lines.push(`- Longest-standing: ${oldest.label}, open ${oldest.runsPresent}${oldest.openEnded ? '+' : ''} crawls in a row`);
    lines.push('');
  }

  if (topIssues.length) {
    lines.push('SUGGESTED NEXT STEPS');
    for (const g of topIssues.slice(0, 3)) {
      lines.push(`- Fix "${g.label}" — affects ${g.urls.length} page${g.urls.length === 1 ? '' : 's'}`);
    }
  }

  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

// "Email to dev" — plain text, paste-ready for an email body: a Subject:
// line to split off by hand, the two links a recipient actually needs (the
// dashboard and the Excel download), then the same overview/backlog facts as
// the on-screen summary, then a prioritized fix list instead of just the top
// 3. Tone follows the scheduled-crawl email (worker/email.js) — terse and
// data-first, no "Dear team," greeting or sign-off invented for it.
// The run's report address as shared outside the app. It names the run's own
// client (?project=), so a recipient whose last client was another one still
// opens it on this one. A one-off crawl with no client gets the bare address.
export function runDashboardUrl(origin, id, run) {
  if (!id) return '';
  const pid = run?.project_id;
  return `${origin || ''}/crawl-scope/runs/${id}${pid ? `?project=${encodeURIComponent(pid)}` : ''}`;
}

export function buildEmailShareText({
  run, id, metrics, counts, backlog, groups = [], siteGroups = [], email,
}) {
  if (!metrics || !counts) return '';
  const host = hostOf(run?.url);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const dashboardUrl = runDashboardUrl(origin, id, run);
  const excelUrl = id ? `${origin}/api/crawl-scope/runs/${id}/report.xlsx` : '';
  const lines = [];

  lines.push(`Subject: CrawlScope audit — ${host}: ${metrics.errors} errors, ${metrics.warnings} warnings`);
  lines.push('');
  if (dashboardUrl) lines.push(`Dashboard report: ${dashboardUrl}`);
  if (excelUrl) {
    // Worth saying once: this is a cookie-gated app link, not a public one —
    // the one destination here where a reader might otherwise assume it just
    // opens for anyone.
    lines.push(`Excel audit download: ${excelUrl}`);
    lines.push('  (opens for anyone signed in to SEO Studio — not a public link)');
  }
  lines.push('');

  lines.push('OVERVIEW');
  lines.push(`- Site health: ${metrics.health ?? '—'}/100 (${metrics.errors} error, ${metrics.warnings} warning, ${metrics.notices} notice findings)`);
  const indexablePct = counts.htmlPages ? Math.round((metrics.indexable / counts.htmlPages) * 100) : 0;
  lines.push(`- ${counts.htmlPages} pages audited; ${metrics.indexable} indexable (${indexablePct}%)`);
  lines.push(`- ${counts.occurrences} page-level issue occurrences across ${counts.issueTypes} distinct checks`);
  const nonPageTotal = counts.siteOccurrences + counts.resourceOccurrences + counts.templateOccurrences;
  if (nonPageTotal > 0) {
    lines.push(`- ${counts.siteOccurrences} site-wide, ${counts.resourceOccurrences} resource, ${counts.templateOccurrences} template-level finding(s) — tracked separately, not in the counts above`);
  }
  lines.push('');

  if (backlog?.items?.length) {
    const oldest = backlog.items[0];
    lines.push('BACKLOG');
    lines.push(`- ${backlog.items.length} issue(s) carried over from a previous crawl`);
    lines.push(`- Longest-standing: "${oldest.label}", open ${oldest.runsPresent}${oldest.openEnded ? '+' : ''} crawls in a row`);
    lines.push('');
  }

  const priority = combinedPriorityGroups(groups, siteGroups).slice(0, 8);
  if (priority.length) {
    lines.push('STEPS TO TAKE, BY PRIORITY');
    priority.forEach((g, i) => {
      lines.push(`${i + 1}. "${g.label}" — ${g.severity}, ${g.urls.length} page${g.urls.length === 1 ? '' : 's'}`);
    });
    lines.push('');
  }

  if (email) lines.push(`Prepared by ${email} via SEO Studio CrawlScope`);

  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

// "Message for a channel" — the same plain, structured style as the on-screen
// quick summary (ALL-CAPS section headers, "- " bullets, no emoji, no chat
// markdown) just shorter: a condensed version of buildExecutiveSummaryText
// for a channel post rather than a different voice entirely.
export function buildChannelShareText({
  run, id, metrics, counts, backlog, groups = [], siteGroups = [],
}) {
  if (!metrics || !counts) return '';
  const host = hostOf(run?.url);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const dashboardUrl = runDashboardUrl(origin, id, run);
  const lines = [];

  lines.push(`CrawlScope — ${host}`);
  lines.push(`Health: ${metrics.health ?? '—'}/100 (${metrics.errors} errors, ${metrics.warnings} warnings, ${metrics.notices} notices)`);
  lines.push(`${counts.htmlPages} pages audited, ${metrics.indexable} indexable`);
  lines.push('');

  const top = combinedPriorityGroups(groups, siteGroups).slice(0, 5);
  if (top.length) {
    lines.push('TOP ISSUES');
    for (const g of top) {
      lines.push(`- ${g.label} — ${g.urls.length} page${g.urls.length === 1 ? '' : 's'} (${g.severity})`);
    }
    lines.push('');
  }

  if (backlog?.items?.length) {
    const oldest = backlog.items[0];
    lines.push('BACKLOG');
    lines.push(`- ${backlog.items.length} issue${backlog.items.length === 1 ? '' : 's'} recurring, oldest since ${oldest.runsPresent}${oldest.openEnded ? '+' : ''} crawls ago`);
    lines.push('');
  }
  if (dashboardUrl) lines.push(`Full report: ${dashboardUrl}`);

  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

// "Task table" — tab-separated, not markdown: pasted into Excel/Sheets/
// Notion this becomes real, editable columns (including a blank Owner column
// to assign), where a markdown pipe table would paste as literal `| ... |`
// text with no columns at all. Every outstanding issue group, not just a
// top-N — these are root-cause groups, capped at the size of the catalog, so
// even a large site produces a manageable row count, and a task list that
// silently dropped items past #8 would be a worse task list than a long one.
function tsvEscape(value) {
  // A tab or newline inside a field would corrupt the row/column structure
  // on paste, so it's collapsed to a single space rather than preserved.
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

export function buildTaskTableTsv({ groups = [], siteGroups = [], backlog }) {
  const all = combinedPriorityGroups(groups, siteGroups);
  const header = ['Issue', 'Severity', 'Scope', 'Pages affected', 'Age (crawls)', 'Change vs last crawl', 'Owner'];
  // Header alone on a clean crawl (no open issues) rather than nothing —
  // pasting an empty tracker shell is still useful, and it means the button
  // always does something when clicked instead of silently no-op-ing.
  if (!all.length) return header.join('\t');
  const ageByRule = new Map((backlog?.items || []).map((item) => [item.id, item]));
  const rows = all.map((g) => {
    const b = ageByRule.get(g.id);
    const age = b ? `${b.runsPresent}${b.openEnded ? '+' : ''}` : '—';
    const change = b ? (b.changePercent === null ? '—' : `${b.changePercent > 0 ? '+' : ''}${b.changePercent}%`) : '—';
    return [
      tsvEscape(g.label),
      g.severity,
      g.scope || 'page',
      String(g.urls.length),
      age,
      change,
      '', // Owner — left blank for manual assignment once pasted
    ].join('\t');
  });
  return [header.join('\t'), ...rows].join('\n');
}

// ── CSV export ──────────────────────────────────────────────────────────────
const CSV_COLUMNS = [
  ['url', 'URL'],
  ['pageCategory', 'Category'],
  ['status', 'Status'],
  ['statusText', 'Status text'],
  ['contentType', 'Content type'],
  ['indexability', 'Indexability'],
  ['indexabilityStatus', 'Indexability detail'],
  ['title', 'Page title'],
  ['titleLength', 'Title length'],
  ['metaDescription', 'Meta description'],
  ['metaLength', 'Meta description length'],
  ['h1', 'H1'],
  ['h1Count', 'H1 count'],
  ['words', 'Word count'],
  ['size', 'Size (bytes)'],
  ['responseTime', 'Response time (ms)'],
  ['clickDepth', 'Click depth'],
  ['inlinks', 'Inlinks'],
  ['outlinks', 'Outlinks'],
  ['externalLinks', 'External links'],
  ['canonical', 'Canonical URL'],
  ['redirectUrl', 'Redirect destination'],
  ['sourceUrl', 'Discovered from'],
];

// Excel reads a leading =, +, - or @ as a formula, so any cell starting with one
// is prefixed with a quote. Without this a URL in a spreadsheet can execute.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

// The fewest links from the start page, once the crawl has been analysed (null:
// no followable link reaches the page). A crawl analysed before click depth
// existed only has the order the crawler found the page in.
function clickDepthCell(result) {
  if (result.clickDepth === undefined) return result.depth;
  return result.clickDepth === null ? 'not linked' : result.clickDepth;
}

export function toCsv(results) {
  const header = CSV_COLUMNS.map(([, label]) => csvCell(label)).join(',');
  const rows = results.map((result) => {
    const cells = CSV_COLUMNS.map(([key]) => csvCell(key === 'clickDepth' ? clickDepthCell(result) : result[key]));
    const issues = (result.issues || []).map((i) => i.label).join('; ');
    return [...cells, csvCell(issues)].join(',');
  });
  return [`${header},${csvCell('Issues')}`, ...rows].join('\r\n');
}

// ── Schedule formatting ─────────────────────────────────────────────────────
export const DAY_NAMES = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];

export const TIMEZONES = [
  { id: 'America/Chicago', label: 'Central (America/Chicago)' },
  { id: 'America/New_York', label: 'Eastern (America/New_York)' },
  { id: 'America/Denver', label: 'Mountain (America/Denver)' },
  { id: 'America/Los_Angeles', label: 'Pacific (America/Los_Angeles)' },
  { id: 'Europe/London', label: 'UK (Europe/London)' },
  { id: 'Asia/Kolkata', label: 'India (Asia/Kolkata)' },
  { id: 'UTC', label: 'UTC' },
];

// The day-of-week + hour a given instant falls on, read in a specific IANA
// timezone — `Date#getDay`/`getHours` only ever answer for the browser's own
// zone, which is wrong here: a schedule's day/hour picker is local to the
// timezone the project itself picks, not to whoever happens to be filling
// out the form. Used to default a new project's schedule to the day/time its
// first report was (or, with no run yet, will be) generated — see
// ProjectForm.jsx.
export function dayAndHourInTimezone(instant, timezone) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) return { dayOfWeek: 0, hour: 0 };
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      hour: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(date);
    const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const dayOfWeek = DAY_NAMES.findIndex((d) => d.startsWith(weekday));
    return {
      dayOfWeek: dayOfWeek >= 0 ? dayOfWeek : date.getDay(),
      hour: Number.isFinite(hour) ? hour % 24 : date.getHours(),
    };
  } catch {
    return { dayOfWeek: date.getDay(), hour: date.getHours() };
  }
}

export function hour12Label(hour) {
  const h = Number(hour);
  if (!Number.isFinite(h)) return '';
  if (h === 0) return '12:00 AM';
  if (h < 12) return `${h}:00 AM`;
  if (h === 12) return '12:00 PM';
  return `${h - 12}:00 PM`;
}

// Only weekly "minute hour * * day" expressions round-trip through the pickers;
// anything hand-written is shown verbatim rather than mis-described.
export function parseWeeklyCron(cron) {
  const parts = String(cron || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, dom, month, dow] = parts;
  if (dom !== '*' || month !== '*') return null;
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || !/^\d+$/.test(dow)) return null;
  return { minute: Number(minute), hour: Number(hour), dayOfWeek: Number(dow) };
}

export function describeSchedule(project) {
  const parsed = parseWeeklyCron(project?.cron);
  if (!parsed) return project?.cron || '—';
  const day = DAY_NAMES[parsed.dayOfWeek] || `day ${parsed.dayOfWeek}`;
  const zone = (project.timezone || 'UTC').split('/').pop().replace(/_/g, ' ');
  return `${day}s at ${hour12Label(parsed.hour)} ${zone}`;
}

export function formatInTimezone(instant, timezone) {
  if (!instant) return '—';
  try {
    return new Date(instant).toLocaleString(undefined, {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(instant).toLocaleString();
  }
}

// ── Run status ──────────────────────────────────────────────────────────────
export const TERMINAL_STATUSES = ['completed', 'failed', 'stopped'];

export function runStatusVariant(status) {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'stopped') return 'warning';
  if (status === 'running') return 'info';
  return 'neutral';
}

// Crawls with these triggers are executed by the worker, so they are the ones
// that produce an emailed report.
export const WORKER_EXECUTED_TRIGGERS = ['schedule', 'initial'];

// ── Crawl option defaults ───────────────────────────────────────────────────
// Mirrors parseCrawlRequest in server/modules/crawlScope/shared/options.js. The
// server clamps against operator ceilings regardless of what is sent, so these
// are starting points for the form, not limits.
// The limits the audit judges pages by, at their defaults. Mirrors
// server/modules/crawlScope/thresholds.js.
export const DEFAULT_THRESHOLDS = {
  titleMinLength: 30,
  titleMaxLength: 60,
  metaMinLength: 70,
  metaMaxLength: 160,
  minWords: 200,
  slowResponseMs: 1000,
  maxClickDepth: 3,
  urlMaxLength: 200,
  maxLinksPerPage: 3000,
};

// Plain-language names for a run's budget `source`, mirroring
// BUDGET_SOURCE_LABELS in server/modules/crawlScope/shared/options.js so a
// toast, a run page and a server log all describe the same reduction the same
// way. "the operator ceiling" used to be the wording for every case, including
// the ones that were nothing of the kind.
const BUDGET_SOURCE_LABELS = {
  platform: 'the platform admin limit',
  workspace: "your workspace's admin limit",
  tier: "this project's tier limit",
  hard_max: 'the platform hard maximum',
  env_fallback: 'the server fallback limit',
  run_override: 'a per-run tightening',
  default: 'the built-in default limit',
};

export function describeBudgetSource(source) {
  return BUDGET_SOURCE_LABELS[source] || 'the limit in force';
}

export const DEFAULT_OPTIONS = {
  maxUrls: 500,
  maxExternalUrls: 500,
  concurrency: 4,
  timeout: 15000,
  perHostDelay: 250,
  respectRobots: true,
  includeSubdomains: false,
  crawlAssets: true,
  checkExternalLinks: true,
  discoverSitemaps: true,
  userAgentProfile: 'desktop',
  renderCheck: true,
  renderJavaScript: false,
  // Crawl scope. Lists are sent as typed (one entry per line); the server
  // parses, trims and bounds them, and saved projects come back as arrays.
  includePatterns: [],
  excludePatterns: [],
  scopeToFolder: false,
  removeParameters: [],
  sitemapUrls: [],
  thresholds: { ...DEFAULT_THRESHOLDS },
};

// A list option as the text a textarea edits: one entry per line, whether it
// was saved as an array (the server's parsed form) or is still the typed text.
export function listOptionText(value) {
  if (Array.isArray(value)) return value.join('\n');
  return typeof value === 'string' ? value : '';
}
