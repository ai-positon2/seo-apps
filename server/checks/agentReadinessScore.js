// ── Agent Readiness: the overall score ──────────────────────────────────────
//
// One pure scoring function, shared by the audit route (fresh runs, both the
// plain and the streaming path, the quick-win projection, the PDF) and by the
// project read paths that re-score stored runs (modules/projects/moduleEvidence.js).
// No I/O and no heavy requires, so the dashboard can load it without pulling
// in the browser and LLM clients the route needs. The client mirrors it once,
// in client/src/lib/agentReadinessReport.js.
//
// The score measures future readiness, but most of the standards it checks
// for cannot be adopted yet, so pooling every check's points left most sites
// near the bottom for things nobody can do. The checks sit in three tiers:
//
//   core    letting AI tools reach and find the content — AI bot rules,
//           robots.txt, sitemap. Worth 70 of the 100.
//   now     the rest of what any site can ship today — Link headers and every
//           on-page check that ran. Worth 20.
//   future  emerging standards: barely adopted (markdown negotiation, content
//           signals), only relevant to sites with public APIs (API catalog,
//           OAuth discovery and protected resource), or still drafts (MCP
//           server cards, agent skills, WebMCP, Web Bot Auth). Worth 10.
//
// score = round(70 × coreEarned ÷ coreMax + 20 × nowEarned ÷ nowMax
//               + 10 × futureEarned ÷ futureMax)
//
// Within a tier a check keeps its relative weight (WEIGHTS for the site-level
// checks, maxScore/score for on-page checks, which can earn partial credit).
// A tier with nothing to score (max 0) hands its points to the other tiers in
// proportion to their points, so the score is always out of 100. Moving a
// check between tiers is a one-line change to READINESS_TIERS.

// Relative weights of the site-level (HTTP) checks. webbotauth = 0: it is
// informational, so it counts in neither earned nor max.
const WEIGHTS = {
  robots: 7, sitemap: 7, linkheaders: 6,
  markdown: 10,
  aibots: 11, contentsignals: 9, webbotauth: 0,
  apicatalog: 8, oauth: 8, oauthresource: 8, mcp: 10, agentskills: 10, webmcp: 6,
};

// Ordered. A check not listed in any tier is treated as 'now'.
const READINESS_TIERS = [
  { key: 'core', label: 'Core access', points: 70, ids: ['aibots', 'robots', 'sitemap'] },
  {
    key: 'now', label: 'Other checks you can do today', points: 20,
    ids: [
      'linkheaders',
      // On-page checks (scored only when they ran)
      'captcha', 'cookie_banner', 'js_rendering', 'form_labels', 'input_type',
      'autocomplete', 'vague_buttons', 'interactive_divs', 'schema_action', 'schema_search',
    ],
  },
  {
    key: 'future', label: 'Emerging standards', points: 10,
    ids: [
      'markdown', 'contentsignals', 'apicatalog', 'oauth', 'oauthresource',
      'mcp', 'agentskills', 'webmcp', 'webbotauth',
    ],
  },
];
const TIER_POINTS = Object.fromEntries(READINESS_TIERS.map((t) => [t.key, t.points]));
const CORE_POINTS = TIER_POINTS.core;
const NOW_POINTS = TIER_POINTS.now;
const FUTURE_POINTS = TIER_POINTS.future;

// The methodology sentence stored with every Agent Readiness score. Versioned:
// the dashboard compares two runs only when their basis matches
// (overview.js moduleChanges), so this method change reads as "scoring method
// updated", not as the site improving. moduleRunners and streamingAudit use it.
const SCORE_BASIS = 'the agent readiness audit v5 (70 points for core access — AI bot rules, '
  + 'robots.txt, sitemap — 20 for the other checks any site can do today — Link headers, '
  + 'on-page checks — 10 for emerging standards; '
  + 'allow-all robots counts for AI bots, WebMCP detected in the page, no SearchAction)';
const SCORE_BASIS_MARK = 'agent readiness audit v5';
// A run stored before v5 and re-scored on read: the v5 weights over the
// checks it stored, which kept the rules of the day they ran (AR-8). It keeps
// the mark, so a re-scored row is never re-scored a second time.
const RESCORED_BASIS = 'the agent readiness audit v5 weights (70 points for core access, 20 for the '
  + 'other checks any site can do today, 10 for emerging standards), re-applied to the checks stored '
  + 'with this run — the checks were not re-run; a check scored under a retired rule (AI bot rules, '
  + 'WebMCP) is left out, and a page whose robots.txt was refused is not scored';

// ── Stored reports written under older rules ────────────────────────────────
//
// Two checks changed rules after reports were stored (the client's
// reconcileStoredReport in client/src/lib/agentReadinessReport.js marks them
// the same way, so the page and the score agree):
//
//   aibots  failed any robots.txt that did not NAME an AI crawler, so a site
//           letting every crawler in lost the check. A stored report keeps the
//           verdict but not robots.txt's text, so it cannot be re-decided: it
//           is "not re-checked" (olderRule) and left out of the score.
//   webmcp  could not pass at all ("not detectable via HTTP"): the same.
//
// The interim aibots rule ("…and the general rules do not let every crawler
// in") is re-read rather than left out: with robots.txt readable it was a
// real block.
const OLD_AIBOTS_FAIL = 'No AI-specific bot rules found in robots.txt';
const INTERIM_AIBOTS_FAIL = /^No AI-specific bot rules found in robots\.txt, and the general rules do not let every crawler in/;
const OLD_WEBMCP = /not detectable via HTTP/i;
const OLDER_RULE_TECH = {
  aibots: 'Not re-checked. This report was scored with an older rule that failed any robots.txt not naming AI crawlers, even one letting every crawler in. Re-run the audit to check whether robots.txt lets AI crawlers in.',
  webmcp: 'Not measured. This report was scored when WebMCP could not be detected at all, so it failed on every site. Re-run the audit to check the page for a WebMCP registration.',
};

/**
 * A stored report's HTTP checks with the retired rules marked. Returns
 * { checks, olderRules, changed }; `checks` is the same array when nothing
 * needed it.
 */
function markOlderRules(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const robotsPassed = list.some((c) => c?.id === 'robots' && c.status === 'pass');
  const olderRules = [];
  let changed = false;
  const out = list.map((c) => {
    if (!c || c.olderRule) return c;
    const tech = String(c.tech || '');
    if (c.id === 'aibots' && c.status === 'fail' && INTERIM_AIBOTS_FAIL.test(tech)) {
      changed = true;
      return robotsPassed
        ? { ...c, blocking: true, tech: 'robots.txt blocks AI crawlers: every crawler is refused by "User-agent: *" with "Disallow: /"' }
        : { ...c, tech: 'robots.txt could not be read, so it states no rules for AI crawlers' };
    }
    if ((c.id === 'aibots' && c.status === 'fail' && tech.trim() === OLD_AIBOTS_FAIL)
      || (c.id === 'webmcp' && c.status === 'fail' && OLD_WEBMCP.test(tech))) {
      changed = true;
      olderRules.push(c.id);
      return { ...c, status: 'info', olderRule: true, tech: OLDER_RULE_TECH[c.id] };
    }
    return c;
  });
  return { checks: changed ? out : list, olderRules, changed };
}

/**
 * Why a stored report measured a refusal rather than the site: robots.txt
 * answered 401, 403 or 429, or nothing. Runs stored before refusals were
 * caught (or by an old worker) scored such a page — 8x8 and Affordable
 * Dentures read 11/100 (AR-3). Null when robots.txt was read.
 */
function robotsRefusal(checks) {
  const robots = (Array.isArray(checks) ? checks : []).find((c) => c?.id === 'robots');
  if (!robots || robots.status === 'pass') return null;
  const m = String(robots.tech || '').trim().match(/^robots\.txt returned (401|403|429|no response)$/);
  if (!m) return null;
  return m[1] === 'no response' ? 'no response' : `HTTP ${m[1]}`;
}

/** The `blocked` sentence for a stored report whose robots.txt was refused. */
function refusedBlockedText(what) {
  return `The site refused the audit's request for robots.txt (${what}) when this report was stored, `
    + 'so its checks read a refusal, not the site. Not measured — re-run the audit.';
}

/**
 * True for a report written under the current rules: v5 stores the tiers'
 * numbers (site.scoring). Only older reports are judged by the stored-data
 * rules above; a current one already applied today's.
 */
function isCurrentReport(report) {
  const s = report?.site?.scoring;
  return Boolean(s && typeof s === 'object' && 'corePoints' in s);
}

/** 'core', 'now' or 'future'. A check not listed is treated as 'now'. */
function tierOf(id) {
  const t = READINESS_TIERS.find((tier) => tier.ids.includes(id));
  return t ? t.key : 'now';
}
// Older name, kept for callers.
const groupOf = tierOf;

// HTTP checks come either as the route's raw map { id: { status } } or as the
// report's list [{ id, status }].
function asList(checks) {
  if (Array.isArray(checks)) return checks;
  if (checks && typeof checks === 'object') {
    return Object.entries(checks).map(([id, c]) => ({ ...(c || {}), id }));
  }
  return [];
}

/**
 * The overall score and how it was made.
 *
 * A check that was not scored — absent from the report, or marked `olderRule`
 * (scored with an older rule and not re-checked) — is left out of both earned
 * and max. Advisory checks keep today's treatment: webbotauth weighs 0, and a
 * flag-only on-page check that did not pass earns 0 of its points.
 *
 * @returns {{ score: number|null, exact: number|null, core: { earned, max, points },
 *            now: { earned, max, points }, future: { earned, max, points } }}
 */
function readinessScore({ httpChecks, onPageChecks } = {}) {
  const tiers = Object.fromEntries(READINESS_TIERS.map((t) => [t.key, { earned: 0, max: 0 }]));

  for (const c of asList(httpChecks)) {
    if (!c || !c.id || c.olderRule) continue;
    const weight = WEIGHTS[c.id];
    if (!Number.isFinite(weight)) continue;
    const g = tiers[tierOf(c.id)];
    g.max += weight;
    if (c.status === 'pass') g.earned += weight;
  }

  for (const c of Array.isArray(onPageChecks) ? onPageChecks : []) {
    if (!c || c.olderRule) continue;
    const max = Number(c.maxScore);
    if (!Number.isFinite(max) || max <= 0) continue;
    const earned = Math.max(0, Math.min(max, Number(c.score) || 0));
    const g = tiers[tierOf(c.id)];
    g.max += max;
    g.earned += earned;
  }

  // A tier with nothing to score hands its points to the others, in
  // proportion to their own points.
  const activePoints = READINESS_TIERS.reduce((sum, t) => sum + (tiers[t.key].max > 0 ? t.points : 0), 0);
  const out = {};
  let exact = 0;
  for (const t of READINESS_TIERS) {
    const g = tiers[t.key];
    const points = g.max > 0 ? (t.points * 100) / activePoints : 0;
    out[t.key] = { ...g, points };
    if (g.max > 0) exact += points * (g.earned / g.max);
  }
  if (!activePoints) return { score: null, exact: null, ...out };
  return { score: Math.round(exact), exact, ...out };
}

/**
 * How many score points one check is worth: its points ÷ its tier's max ×
 * the tier's share of 100. `breakdown` is a readinessScore() result.
 */
function scorePointsFor(breakdown, id, points) {
  const g = breakdown?.[tierOf(id)];
  if (!g || !g.max || !Number.isFinite(points)) return 0;
  return (points / g.max) * g.points;
}

/**
 * "Fixing this week's quick wins would take you to N/100".
 *
 * The report re-scored with every failing quick-effort check passed (an
 * on-page check at its full points). Only status 'fail' counts: an 'info'
 * check is an advisory flag, not a failure, and fixing it promises nothing.
 * `httpChecks` must carry `effort` (the report's list does; the route passes
 * describeHttpChecks()). A check not re-checked (olderRule) is never a win:
 * fixing a rule that was retired promises nothing (AR-7).
 */
function quickWinProjection({ httpChecks, onPageChecks } = {}) {
  let count = 0;
  const http = asList(httpChecks).map((c) => {
    if (c?.status !== 'fail' || c.effort !== 'quick' || c.olderRule) return c;
    count += 1;
    return { ...c, status: 'pass' };
  });
  const onPage = (Array.isArray(onPageChecks) ? onPageChecks : []).map((c) => {
    if (c?.status !== 'fail' || c.effort !== 'quick' || c.olderRule) return c;
    count += 1;
    return { ...c, score: c.maxScore || 0 };
  });
  const { score } = readinessScore({ httpChecks: http, onPageChecks: onPage });
  return { quickWinScore: score === null ? null : Math.min(100, score), quickWinCount: count };
}

// How future-ready the site is for AI agents. The protocols this measures are
// new, so few sites score high yet; the names say where a site stands on that
// path, not whether search engines can see it ("Not Indexed" was printed on
// sites Google indexes fine). The steps sit on the platform's bands (80 / 60).
function levelFromScore(score) {
  if (score >= 90) return 'Level 4 — Agent native';
  if (score >= 80) return 'Level 3 — Future-ready';
  if (score >= 60) return 'Level 2 — Getting ready';
  if (score >= 40) return 'Level 1 — Early steps';
  return 'Level 0 — Not started';
}

/** The `site.scoring` block a report carries: the three tiers' numbers. */
function scoringSummary(breakdown) {
  return {
    coreEarned: breakdown.core.earned, coreMax: breakdown.core.max, corePoints: breakdown.core.points,
    nowEarned: breakdown.now.earned, nowMax: breakdown.now.max, nowPoints: breakdown.now.points,
    futureEarned: breakdown.future.earned, futureMax: breakdown.future.max, futurePoints: breakdown.future.points,
  };
}

/**
 * A stored report (the route's result object: { site, checks, onPageChecks })
 * scored with the current formula, on read.
 *
 * Reports stored before the split kept a score under the old formula; their
 * checks are all here, so the score, level and quick-win projection are worked
 * out again rather than re-running a paid audit. Returned unchanged (the same
 * object) when it lacks the check detail, was refused, or has no score.
 *
 * An older report is first held to what its stored data can still show: a
 * check under a retired rule is marked "not re-checked" and left out of the
 * score and the quick wins (markOlderRules; `olderRules` lists them and
 * `olderRulesPoints` is how many points they could add), and a report whose
 * robots.txt was refused is blocked, with no score (robotsRefusal).
 */
function rescoreStoredReport(report) {
  if (!report || typeof report !== 'object' || !report.site || typeof report.site !== 'object') return report;
  if (report.blocked || report.site.blocked) return report;
  if (report.site.score === null || report.site.score === undefined) return report;
  if (!Array.isArray(report.checks) || !report.checks.length) return report;
  // Already marked "not re-checked" — by this function on an earlier read, or
  // by the page (the client's reconcileStoredReport): it carries the score it
  // was shown with, so it is not re-scored a second time.
  if (report.checks.some((c) => c?.olderRule)) return report;
  const current = isCurrentReport(report);
  const refusal = current ? null : robotsRefusal(report.checks);
  if (refusal) return blockedStoredReport(report, refusedBlockedText(refusal));
  const { checks, olderRules } = current ? { checks: report.checks, olderRules: [] } : markOlderRules(report.checks);
  const breakdown = readinessScore({ httpChecks: checks, onPageChecks: report.onPageChecks });
  if (breakdown.score === null) return report;
  return {
    ...report,
    checks,
    ...(olderRules.length ? {
      olderRules,
      olderRulesPoints: olderRulesPoints(checks, report.onPageChecks, breakdown),
    } : {}),
    site: {
      ...report.site,
      score: breakdown.score,
      level: levelFromScore(breakdown.score),
      scoring: scoringSummary(breakdown),
      ...quickWinProjection({ httpChecks: checks, onPageChecks: report.onPageChecks }),
    },
  };
}

/** How many points the checks not re-checked could add if they passed. */
function olderRulesPoints(checks, onPageChecks, breakdown = readinessScore({ httpChecks: checks, onPageChecks })) {
  const best = readinessScore({
    httpChecks: asList(checks).map((c) => (c?.olderRule ? { ...c, olderRule: false, status: 'pass' } : c)),
    onPageChecks,
  });
  if (breakdown.exact === null || best.exact === null) return 0;
  return Math.max(0, Math.round(best.exact - breakdown.exact));
}

/** A stored report that measured a refusal, in the shape a fresh refused audit has. */
function blockedStoredReport(report, blocked) {
  return {
    ...report,
    site: {
      ...report.site,
      score: null,
      level: 'Blocked — not measured',
      blocked,
      httpScore: null,
      onPageScore: null,
      quickWinScore: null,
      quickWinCount: 0,
      scoring: undefined,
    },
    cats: [],
    checks: [],
    onPageChecks: [],
    // Written from the refusal page ("completely locked out"), not the site.
    cmoBrief: null,
    blocked,
  };
}

/**
 * One stored page's score from its projected checks ({ blocked, checks,
 * onPageChecks, current }), by the same rules as rescoreStoredReport.
 * Returns { score, blocked } — score null when nothing can be scored.
 */
function storedChecksScore({ checks, onPageChecks, current = false } = {}) {
  if (!current && robotsRefusal(checks)) return { score: null, blocked: true };
  const marked = current ? asList(checks) : markOlderRules(checks).checks;
  return { score: readinessScore({ httpChecks: marked, onPageChecks }).score, blocked: false };
}

module.exports = {
  WEIGHTS,
  READINESS_TIERS,
  TIER_POINTS,
  CORE_POINTS,
  NOW_POINTS,
  FUTURE_POINTS,
  SCORE_BASIS,
  SCORE_BASIS_MARK,
  RESCORED_BASIS,
  OLD_AIBOTS_FAIL,
  markOlderRules,
  robotsRefusal,
  refusedBlockedText,
  isCurrentReport,
  olderRulesPoints,
  blockedStoredReport,
  storedChecksScore,
  tierOf,
  groupOf,
  readinessScore,
  scorePointsFor,
  quickWinProjection,
  levelFromScore,
  scoringSummary,
  rescoreStoredReport,
};
