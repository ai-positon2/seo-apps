// ── Each report's working, for the report assistant ─────────────────────────
//
// What a report hands the assistant so it can rebuild a score from its parts:
// the per-item inputs the score was computed from, picked out of the data the
// report already has loaded. Each report passes one of these to its Legend as
// `working={() => xWorking(...)}`; it runs only when a question is asked.
//
// The server prices each item with the scorer's own constants
// (server/modules/reportChat/working.js); this side only collects inputs.
// Tech Audit is the exception: that score is computed here, in
// crawlHelpers.healthMetrics, so its per-rule cost (metrics.ruleLoss) comes
// computed.

import { standingOf } from '../aiVisibilityLite/standing.js';

const MAX_RULES = 200;
const BAND_KEY = { Errors: 'error', Warnings: 'warning', Notices: 'notice', 'Site-wide': 'site' };
const TARGETS = [50, 60, 70, 75, 80, 85, 90, 95];

/**
 * "The fewest fixes that reach N", exact: rules taken by what fixing each wins
 * back, and the score recomputed page by page after each (metrics
 * exactLossWithout). Adding rule points over-promised on pages at the
 * 100-point cap, where fixing one rule leaves the others to fill the gap.
 */
export function fewestFixesPlan(metrics, nameOf = (r) => r.ruleId) {
  if (typeof metrics?.exactLossWithout !== 'function') return null;
  const scoreOf = (fixed) => Math.max(0, 100 - metrics.exactLossWithout(fixed));
  const order = [...(metrics.ruleLoss || [])].filter((r) => r.gainIfFixed > 0)
    .sort((a, b) => b.gainIfFixed - a.gainIfFixed);
  const out = {};
  for (const target of TARGETS) {
    if (Math.round(scoreOf(new Set())) >= target) continue;
    const fixed = new Set();
    const picked = [];
    for (const r of order) {
      if (Math.round(scoreOf(fixed)) >= target) break;
      fixed.add(`${r.severity}|${r.ruleId}`);
      picked.push(nameOf(r));
    }
    const reached = scoreOf(fixed);
    out[target] = Math.round(reached) < target
      ? 'not reachable by fixing listed items alone'
      : `${picked.length} fix${picked.length === 1 ? '' : 'es'} (the fewest that reach ${target}): ${picked.join(', ')} → the score becomes ${Math.round(reached)} (exact ${Math.round(reached * 100) / 100})`;
  }
  return out;
}
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Tech Audit: EVERY rule the report lists, with the points it cost — zero
 * included. A rule found only on URLs the score leaves out (redirects, error
 * pages, files, site-wide settings) is listed on screen but costs nothing, and
 * leaving it out of the working made the assistant price it itself and
 * conclude the score must be computed some other way.
 */
export function techWorking({ metrics, breakdown = [], groups = [], hiddenChecks = [] }) {
  if (!metrics) return null;
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const lossById = new Map((metrics.ruleLoss || []).map((r) => [`${r.severity}|${r.ruleId}`, r]));
  const listedPages = (g) => (g ? new Set(g.urls || []).size || g.pages || 0 : null);

  const rules = [
    ...(metrics.ruleLoss || []).map((r) => ({ ...r, listed: listedPages(groupById.get(r.ruleId)) })),
    // Listed on screen, never on a scored page.
    ...groups
      .filter((g) => g.severity in { error: 1, warning: 1, notice: 1 } && !lossById.has(`${g.severity}|${g.id}`))
      .map((g) => ({ ruleId: g.id, severity: g.severity, pages: 0, cappedPages: 0, points: 0, gainIfFixed: 0, listed: listedPages(g) })),
  ];
  const nameOf = (r) => groupById.get(r.ruleId)?.label || r.ruleId;
  return {
    score: metrics.health,
    pagesScored: metrics.htmlCount,
    // healthScoreBreakdown rows carry the bar's rounded points; the exact loss
    // each bar rounds is metrics.bandLoss.
    bands: breakdown.map((b) => {
      const severity = BAND_KEY[b.label] || null;
      return { severity, exactPoints: severity ? n(metrics.bandLoss?.[severity]) : null, barShows: b.points, pages: b.pages };
    }),
    exactLoss: n(metrics.exactLoss),
    pagesAtFloor: n(metrics.pagesAtFloor),
    fewestFixesToReach: fewestFixesPlan(metrics, nameOf),
    rules: rules.slice(0, MAX_RULES).map((r) => ({
      rule: nameOf(r),
      ruleId: r.ruleId,
      severity: r.severity,
      pagesAffected: r.pages,
      urlsListedInReport: r.listed,
      pagesCapped: r.cappedPages,
      occurrences: groupById.get(r.ruleId)?.count ?? null,
      points: r.points,
      // What fixing this rule alone wins back; below `points` on capped pages.
      gainIfFixed: n(r.gainIfFixed),
      // 'site' | 'offPage': charged once for the site, not per page (v7).
      siteLevel: r.siteLevel || null,
    })),
    rulesNotListed: Math.max(0, rules.length - MAX_RULES),
    // Checks hidden for this client: already out of everything above. Only
    // sent when there are some, so an unchanged report's working is unchanged.
    ...(hiddenChecks.length ? {
      hiddenChecks: hiddenChecks.map((h) => ({
        ruleId: h.ruleId, rule: h.title || h.ruleId, occurrences: n(h.count),
      })),
    } : {}),
  };
}

/** SEO & GEO: the page's areas and every check with its status. */
export function seoGeoWorking({ findings, scores, breakdown = [] }) {
  if (!findings) return null;
  return {
    url: findings.meta?.url || null,
    pageIntent: findings.meta?.page_intent || null,
    overall: n(scores?.overall),
    composite: n(scores?.composite),
    cap: scores?.cap || null,
    sides: {
      seo: scores?.seo ? { score: scores.seo.score, composite: scores.seo.composite, cap: scores.seo.cap } : null,
      geo: scores?.geo ? { score: scores.geo.score, composite: scores.geo.composite, cap: scores.geo.cap } : null,
    },
    areas: breakdown,
    checks: (findings.checks || []).map((c) => ({
      id: c.id, category: c.category, name: c.name, status: c.status, severity: c.severity,
    })),
  };
}

/** Agent Readiness: every check with its status and points. */
export function agentWorking(result) {
  if (!result) return null;
  return {
    site: result.site,
    cats: result.cats,
    // olderRule: re-weighted from a stored report, not re-checked (AR-14).
    httpChecks: (result.checks || []).map((c) => ({
      id: c.id, label: c.label, cat: c.cat, status: c.status, ...(c.olderRule ? { olderRule: true } : {}),
    })),
    onPageChecks: (result.onPageChecks || []).map((c) => ({
      id: c.id, label: c.label, cat: c.cat, status: c.status, maxScore: c.maxScore, score: c.score,
    })),
  };
}

const metric = (m) => (m && typeof m === 'object' ? (m.value ?? null) : m ?? null);
// A rate as the report prints it ("32%"), never its raw ratio: 0.32 sent bare
// reads as 0.32% as easily as 32%. Counts and scores stay numbers.
const shown = (m) => (m && typeof m === 'object' ? (m.display ?? m.value ?? null) : m ?? null);

/**
 * AI Visibility (API-based): the named rate the screen leads with, its count
 * and range, the qualifiers beside it, and what fed them. No 0–100 blend
 * (D10a, AV-3): the chat was told "this report shows 70.3125" under a
 * headline of 77%.
 */
export function aivisLiteWorking(report) {
  if (!report) return null;
  const rate = report.headline?.namedRate || null;
  const client = (report.brands || []).find((b) => b.isClient) || null;
  const factor = (key) => (report.headline?.scoreBreakdown || []).find((f) => f.key === key && f.included) || null;
  const standing = standingOf(report);
  const interval = rate?.interval || null;
  return {
    namedRate: rate && rate.value !== null && rate.value !== undefined ? shown(rate) : null,
    named: client ? client.named ?? null : null,
    answersMeasured: report.meta?.answersMeasured ?? null,
    range95: interval ? { low: Math.round(interval.low), high: Math.round(interval.high), margin: interval.margin } : null,
    competitorsTracked: Math.max(0, (report.brands || []).length - 1),
    // The qualifiers the screen prints beside the rate, as printed.
    usualPositionWhenNamed: standing.comparable ? factor('rank')?.display ?? null : null,
    howWarmlyDescribed: factor('perception') ? `${factor('perception').display}/100` : null,
    citedRate: shown(report.headline?.citationRate),
    standing: { verdict: standing.verdict, sentence: standing.sentence },
    brands: (report.brands || []).map((b) => ({
      name: b.name, you: Boolean(b.isClient), answersMeasured: b.answers, answersNamingIt: b.named,
      namedRate: shown(b.namedRate), shareOfMentions: shown(b.shareOfMentions), averageMentionPosition: metric(b.mentionRank),
    })),
    byEngine: (report.byEngine || []).map((e) => ({
      engine: e.engine, answers: e.answers, measured: e.measured, named: e.named,
      namedRate: shown(e.namedRate), groundedRate: shown(e.groundedRate),
    })),
    byQuestion: (report.byQuestion || []).map((q) => ({
      question: q.text || q.prompt || null, intent: q.intent || null, state: q.state,
      answers: q.answers ?? null, measured: q.measured ?? null, named: q.named ?? null, namedRate: shown(q.namedRate),
    })),
    sentiment: report.sentiment ? {
      analysed: report.sentiment.analysed, positive: report.sentiment.positive,
      neutral: report.sentiment.neutral, negative: report.sentiment.negative, score: metric(report.sentiment.score),
    } : null,
    gaps: (report.gaps?.rows || []).map((g) => ({
      domain: g.domain, sourceType: g.sourceType, answers: g.answers, namedCompetitor: g.namedCompetitor,
      namedYou: g.namedYou, answersUsingItShare: metric(g.retrievedPct), gapScore: metric(g.gapScore),
    })),
  };
}

/** AI Visibility (scraped): the headline figures and the share-of-voice rows. */
export function aivisWorking({ kpis, meta, shareOfVoice }) {
  if (!kpis) return null;
  return {
    visibility: shown(kpis.visibility),
    sentiment: { value: metric(kpis.sentiment), note: kpis.sentiment?.note || null },
    averagePosition: metric(kpis.position),
    shareOfVoice: shown(kpis.shareOfVoice),
    engines: (kpis.engines || []).map((e) => ({ engine: e.engine, measured: e.measured, visibility: shown(e) })),
    answersCaptured: meta?.captures ?? null,
    promptsMeasured: meta?.promptsMeasured ?? null,
    period: meta?.period ?? null,
    shareOfVoiceRows: (shareOfVoice?.rows || []).map((r) => ({
      brand: r.name, you: Boolean(r.isClient), mentions: metric(r.mentions), share: shown(r),
    })),
    totalMentions: metric(shareOfVoice?.totalMentions),
    mentionsOfUntrackedBrands: metric(shareOfVoice?.otherMentions),
  };
}

// 0 or missing traffic is "no Semrush data", never a figure (CR-4/CR-5).
const trafficFigure = (d) => {
  if ((d?.fetchErrors || []).includes('domainRank')) return null;
  const v = d?.domainRank?.organicTraffic;
  return v === null || v === undefined || !(Number(v) > 0) ? null : Number(v);
};

/**
 * Competitor Research: every tracked domain's figures. The market position is
 * context, not a grade: no capped 0–100 score is sent (CR-4).
 */
export function compWorking({ snapshot }) {
  if (!snapshot) return null;
  const ts = snapshot.trafficScore || null;
  return {
    marketPosition: ts ? {
      ratio: n(ts.ratio),
      strongestDomain: ts.strongestDomain || null,
      clientTraffic: n(ts.clientTraffic),
      strongestTraffic: n(ts.strongestTraffic),
    } : null,
    domains: (snapshot.domains || []).map((d) => ({
      domain: d.domain,
      isClient: Boolean(d.isClient),
      traffic: trafficFigure(d),
      keywords: n(Number(d.domainRank?.organicKeywords)),
      authority: n(Number(d.authorityScore)),
      backlinks: n(Number(d.backlinks?.totalBacklinks)),
    })),
  };
}

// The cluster-health method an analysis was scored with. Older analyses carry
// no stamp: they were scored with the earlier method, and the server will not
// split their health into the current method's parts (HS-04).
const methodStamp = (a) => a?.methodVersion ?? a?.healthMethodVersion ?? a?.healthVersion
  ?? a?.meta?.methodVersion ?? a?.stats?.methodVersion ?? null;

/** Hub and Spoke: every cluster with the inputs its health is built from. */
export function hubWorking({ clusters = [], pageById, archivedClusters = [], analysis = null, methodVersion }) {
  const page = (id) => (pageById && id ? pageById.get(id) : null);
  return {
    methodVersion: methodVersion ?? methodStamp(analysis),
    clusters: clusters.map((c) => {
      const memberIds = [...(c.hubPageId ? [c.hubPageId] : []), ...(c.spokeIds || [])];
      const members = memberIds.map(page).filter(Boolean);
      const depths = members.map((p) => p.depth).filter((d) => typeof d === 'number' && Number.isFinite(d));
      const flags = members.flatMap((p) => p.flags || []);
      return {
        name: c.name,
        health: c.health,
        status: c.isGap ? 'Hub missing' : c.ambiguous ? 'Hub unclear' : c.hubSuggestion ? 'Existing page suggested as hub' : 'Hub found',
        isGap: Boolean(c.isGap),
        ambiguous: Boolean(c.ambiguous),
        hubConfidence: c.hubConfidence ?? null,
        hubUrl: page(c.hubPageId)?.url || c.referenceIndexUrl || null,
        // A suggested existing hub is the cluster's hub page; this says why.
        hubSuggestionReason: c.hubSuggestion?.reason || null,
        missingHubSuggestion: c.isGap ? (c.gapSuggestion?.title || null) : null,
        members: memberIds.length,
        meanDepth: depths.length ? depths.reduce((s, d) => s + d, 0) / depths.length : null,
        orphaned: flags.filter((f) => f === 'orphan').length,
        thin: flags.filter((f) => f === 'thin-or-stale').length,
        buried: flags.filter((f) => f === 'buried').length,
      };
    }),
    // Topics the client archived: already left out of `clusters` and the score.
    ...(archivedClusters.length ? {
      archivedClusters: archivedClusters.map((a) => ({
        name: a.name, health: a.health ?? null, inThisAnalysis: Boolean(a.inAnalysis), archivedAt: a.archivedAt || null,
      })),
    } : {}),
  };
}
