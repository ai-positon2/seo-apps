#!/usr/bin/env node
// ── The server test runner ───────────────────────────────────────────────────
//
// `npm test` used to be 59 commands joined with `&&` on one 4,500-character
// line. That has two costs, and the second one is the expensive one:
//
//   • It is unreadable and unmaintainable. Adding a suite meant editing a line
//     no editor will wrap usefully.
//   • `&&` STOPS AT THE FIRST FAILURE. One broken suite hid the 55 after it, so
//     a run told you about exactly one problem per invocation — and a run that
//     died on suite 4 looked identical to one where everything after it was
//     also broken. That is precisely what happened with the Location Page
//     Builder reference data: one missing file, one stack trace, and no signal
//     at all about the other 55 suites.
//
// This runs every suite, reports each one's outcome as it goes, and prints a
// summary of everything that failed at the end. Exit code is unchanged: zero
// only when every suite passed.
//
// The list is explicit and ordered, not globbed. Globbing would silently pick
// up helpers and fixtures under __tests__ and would change what runs whenever
// somebody adds a file, which is not a property a test command should have.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const SUITES = [
  'modules/contentWriter/__tests__/contentWriter.test.js',
  'routes/__tests__/auth.test.js',
  'routes/__tests__/workspaces.test.js',
  // Saved staging passwords never leave the server, and may not follow a
  // domain to a different host.
  'modules/robotsMonitor/__tests__/domainAuth.test.js',
  // Knowledge Base and module manifest files stay under their own folders.
  'services/__tests__/kbStorePaths.test.js',
  // The Agent Readiness PDF escapes caller fields and loads nothing.
  'routes/__tests__/agentReadinessPdf.test.js',
  'routes/__tests__/agentReadinessChecks.test.js',
  // Agent Readiness: 70 core access, 20 other checks you can do today, 10 emerging standards.
  'checks/__tests__/agentReadinessScore.test.js',
  // A bot-protection wall is not scored as the site's page.
  'checks/__tests__/challengePage.test.js',
  // A project audit only follows that project's own crawl.
  'modules/projects/__tests__/crawlOwnership.test.js',
  // A Content Architect project created from the tool page belongs to a workspace.
  'modules/contentArchitect/__tests__/newProjectWorkspace.test.js',
  'modules/contentArchitect/__tests__/hubPromotion.test.js',
  'modules/contentArchitect/__tests__/collapseCopies.test.js',
  // The report assistant: its screen maps match the client's, it answers only
  // from the project's own data, and only to someone who can view the project.
  'modules/reportChat/__tests__/screens.test.js',
  'modules/reportChat/__tests__/context.test.js',
  'modules/reportChat/__tests__/routes.test.js',
  // How exactly a figure was reached: per-item costs, and exact arithmetic.
  'modules/reportChat/__tests__/working.test.js',
  'modules/reportChat/__tests__/calculator.test.js',
  'modules/reportChat/__tests__/webSearch.test.js',
  // Skips without TEST_DATABASE_URL.
  'modules/reportChat/__tests__/storeDb.test.js',
  // Outbound fetches to a user's URL refuse private hosts on every hop, and
  // the headless browser never opens file:// or an internal address.
  'services/__tests__/safeEgress.test.js',
  'routes/__tests__/egressWiring.test.js',
  // Revoking a platform administrator works, and survives a restart. Skips
  // without TEST_DATABASE_URL.
  'services/__tests__/platformAdminDb.test.js',
  // Queued and scheduled module runs stop for a deleted project. Skips without
  // TEST_DATABASE_URL.
  'services/__tests__/deletedProjectJobsDb.test.js',
  'services/__tests__/teamWorkspace.test.js',
  // The Admin page lists only limits a feature reads and flags the code knows,
  // and no stale database cap.
  'services/__tests__/adminTruth.test.js',
  'locationPageBuilder/__tests__/run.js',
  'locationPageBuilder/__tests__/lsPages.test.js',
  'middleware/__tests__/runTracking.test.js',
  'services/__tests__/runStore.test.js',
  'services/__tests__/platformFoundation.test.js',
  'services/__tests__/projectAccessDb.test.js',
  'modules/projects/__tests__/projects.test.js',
  'modules/projects/__tests__/competitorProposals.test.js',
  // The Overview competitor card withholds its rank when the Competitor
  // Analysis page compares a different rival set.
  'modules/projects/__tests__/competitorDrift.test.js',
  // AI-found competitors are stored as suggestions to accept, never tracked.
  'modules/projects/__tests__/competitorSuggestions.test.js',
  'modules/projects/__tests__/contentArchitect.test.js',
  'modules/projects/__tests__/homepageAutostart.test.js',
  // Site Crawler routes that attach a crawl to a project or edit one go through
  // the project's own access check.
  'modules/projects/__tests__/crawlRouteAccess.test.js',
  'modules/projects/__tests__/competitorAutostart.test.js',
  'modules/projects/__tests__/projectPurge.test.js',
  'services/__tests__/appendOnlySchema.test.js',
  'modules/projects/__tests__/moduleEvidence.test.js',
  'modules/projects/__tests__/hubSpoke.test.js',
  'modules/projects/__tests__/hubSpokeAutostart.test.js',
  'modules/projects/__tests__/latestByModule.test.js',
  // Per-page runs agree with their pages; a missing Hub and Spoke analysis is
  // not a score; a refused site reads the same on every card.
  'modules/projects/__tests__/pageRollup.test.js',
  // Stored Agent Readiness runs are re-scored on read with the current formula.
  'modules/projects/__tests__/agentReadinessRescore.test.js',
  // Stored SEO & GEO pages re-scored on read (bot walls unscored), the cards'
  // evidence lines and blocked state, and the worker's code-version guard.
  'modules/projects/__tests__/storedRescore.test.js',
  'modules/projects/__tests__/auditSpread.test.js',
  'modules/projects/__tests__/scoreChange.test.js',
  'modules/contentArchitect/__tests__/clusterHealth.test.js',
  'modules/projects/__tests__/verdictCosting.test.js',
  // Hub and spoke clusters informational pages only: which pages, how the model
  // is asked, and the crawl facts that still come from every page.
  'modules/contentArchitect/__tests__/informationalSelection.test.js',
  'modules/contentArchitect/__tests__/informationalClassifier.test.js',
  'modules/contentArchitect/__tests__/informationalDiscovery.test.js',
  'modules/contentArchitect/__tests__/sitemapDiscovery.test.js',
  'modules/contentArchitect/__tests__/clusterNaming.test.js',
  // Inline keyword research in the Hub & Spoke report: the seed derived from a
  // topic, and the per-topic saved run (real SQL; skips without a test DB).
  'services/__tests__/topicSeed.test.js',
  'modules/contentArchitect/__tests__/keywordResearchStore.test.js',
  // Keyword sets, drafts and enhancements gathered back onto the report.
  'modules/contentArchitect/__tests__/work.test.js',
  // Saved work follows its topic across a re-run that renumbers the clusters.
  'modules/contentArchitect/__tests__/topicAnchors.test.js',
  // Hub and Spoke topics a client archived: matched by anchor across analyses,
  // and left out of the score, findings, lists and downloads on read.
  'modules/contentArchitect/__tests__/archivedClusters.test.js',
  'modules/projects/__tests__/archivedClusters.test.js',
  'modules/projects/__tests__/crawlToArchitect.test.js',
  'services/__tests__/llmProviders.test.js',
  'modules/projects/__tests__/moduleDetail.test.js',
  'modules/projects/__tests__/moduleReportRoute.test.js',
  'modules/projects/__tests__/perPageAudits.test.js',
  'modules/competitorAnalysis/__tests__/pageTaxonomy.test.js',
  'modules/competitorAnalysis/__tests__/trafficScore.test.js',
  // Every declared sitemap is read; a blocked check is "not measured", not 0.
  'modules/competitorAnalysis/__tests__/sitemapCrawler.test.js',
  // Unknown Semrush figures stay null; each domain is counted on its own brand.
  'modules/competitorAnalysis/__tests__/domainData.test.js',
  // AI-picked competitors: only direct rivals, with the reason kept.
  'modules/competitorAnalysis/__tests__/discovery.test.js',
  'modules/projects/__tests__/insights.test.js',
  'modules/projects/__tests__/executiveSummary.test.js',
  'modules/projects/__tests__/pages.test.js',
  'modules/projects/__tests__/streamingAudit.test.js',
  'modules/projects/__tests__/pageSelection.test.js',
  'modules/aiVisibility/__tests__/capture.test.js',
  'modules/aiVisibility/__tests__/settle.test.js',
  'modules/aiVisibility/__tests__/run.test.js',
  'modules/aiVisibility/__tests__/scoring.test.js',
  'modules/aiVisibility/__tests__/promptLifecycle.test.js',
  'modules/aiVisibility/__tests__/store.test.js',
  'modules/aiVisibility/__tests__/promptTopics.test.js',
  'modules/aiVisibility/__tests__/promptValidator.test.js',
  'modules/aiVisibility/__tests__/chatgptExtract.test.js',
  'modules/aiVisibility/__tests__/geminiExtract.test.js',
  'modules/aiVisibility/__tests__/googleExtract.test.js',
  'modules/aiVisibility/__tests__/brandAliases.test.js',
  'modules/aiVisibility/__tests__/mentionExtract.test.js',
  'modules/aiVisibility/__tests__/domainClassify.test.js',
  'modules/aiVisibility/__tests__/llmExtract.test.js',
  'modules/aiVisibility/__tests__/extractionPass.test.js',
  'modules/aiVisibility/__tests__/metricsFormat.test.js',
  'modules/aiVisibility/__tests__/metricsCore.test.js',
  'modules/aiVisibility/__tests__/metricsPeriod.test.js',
  'modules/aiVisibility/__tests__/metricsReports.test.js',
  // AI Visibility Lite — the API-based module. Its suites are pure (fake
  // surfaces, rows in memory) and need no database.
  'modules/aiVisibilityLite/__tests__/measure.test.js',
  'modules/aiVisibilityLite/__tests__/report.test.js',
  'modules/aiVisibilityLite/__tests__/promptGen.test.js',
  'modules/aiVisibilityLite/__tests__/describe.test.js',
  'modules/aiVisibilityLite/__tests__/brandNames.test.js',
  'modules/aiVisibilityLite/__tests__/answerBrands.test.js',
  'modules/aiVisibilityLite/__tests__/profileDomain.test.js',
  // A run that lost a model says so, per model and in words.
  'modules/aiVisibilityLite/__tests__/runHealth.test.js',
  // The dashboard card's cached live score follows the report.
  'modules/aiVisibilityLite/__tests__/liveVersion.test.js',
  'modules/aiVisibility/__tests__/captureScheduler.test.js',
  'modules/aiVisibility/__tests__/proxyPool.test.js',
  'modules/aiVisibility/__tests__/surfaceAvailability.test.js',
  'modules/aiVisibility/__tests__/surfaceContract.test.js',
  'modules/aiVisibility/__tests__/redirectSafety.test.js',
  'modules/aiVisibility/__tests__/provenance.test.js',
  'modules/aiVisibility/__tests__/budgetRetention.test.js',
  'services/__tests__/moduleQueue.test.js',
  // Needs TEST_DATABASE_URL, like the two suites either side of it: the rules it
  // checks (spend caps, competitor caps, basket versions, cascades) are
  // constraints and single statements, which only a real database can answer.
  'services/__tests__/portedStores.test.js',
  'services/__tests__/moduleScheduler.test.js',
  'modules/projects/__tests__/recommendations.test.js',
  'modules/projects/__tests__/report.test.js',
  // Site Health's aggregates: computed once per finished crawl, shared by
  // concurrent callers, bounded in time, recomputed on a review.
  'modules/projects/__tests__/crawlHealthCache.test.js',
  // Hidden Tech Audit checks: stored per client, out of every score and count.
  'modules/projects/__tests__/hiddenChecks.test.js',
  // A dashboard read stops when its request goes away (UX-054).
  'services/__tests__/boundedRead.test.js',
  // The executive summary's blocked-site and still-being-worked-out verdicts,
  // the AI Visibility panel on a stale profile, and per-page counts on a
  // capped crawl.
  'modules/projects/__tests__/round2Fixes.test.js',
  'config/__tests__/registry.test.js',
  'config/__tests__/moduleRuns.test.js',
  // Site Health's affected-page counts, in SQL. Skips without TEST_DATABASE_URL.
  'modules/projects/__tests__/siteHealthDb.test.js',
  // One queued crawl runs once, however many executors reach for it. Skips
  // without TEST_DATABASE_URL.
  'modules/crawlScope/__dbtests__/runClaim.test.js',
  // A finished crawl writes whole-crawl link counts onto its stored rows.
  'modules/crawlScope/__dbtests__/resultPatches.test.js',
  'modules/crawlScope/__dbtests__/findingsCap.test.js',
  'modules/crawlScope/__dbtests__/resume.test.js',
  'modules/crawlScope/__dbtests__/comparison.test.js',
  // PageSpeed Insights results become Core Web Vitals findings on the run.
  'modules/crawlScope/__dbtests__/pagespeedFindings.test.js',
];

// The crawlScope suite runs through its own script, which picks the right
// --test-isolation spelling for the Node version in use. See testCrawlScope.js.
const EXTRA = [['crawlScope (node:test)', [path.join(__dirname, 'testCrawlScope.js')]]];

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const match = (name) => !only.length || only.some((f) => name.includes(f));

const jobs = [
  ...SUITES.map((s) => [s, [s]]),
  ...EXTRA,
].filter(([name]) => match(name));

if (!jobs.length) {
  console.error(`No suite matches ${only.join(', ')}.`);
  process.exit(1);
}

const failures = [];
const started = Date.now();

for (const [name, args] of jobs) {
  const at = Date.now();
  const run = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  const ms = Date.now() - at;

  // A suite killed by a signal has a null exit code. Treating that as a pass is
  // how an out-of-memory test run goes green.
  const ok = run.status === 0 && !run.signal;
  if (!ok) {
    failures.push({
      name,
      why: run.error ? run.error.message
        : run.signal ? `killed by ${run.signal}`
          : `exit ${run.status}`,
    });
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${(ms / 1000).toFixed(1)}s)`);
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n${jobs.length - failures.length}/${jobs.length} suites passed in ${secs}s`);

if (failures.length) {
  // Repeated at the bottom because the output above is thousands of lines long
  // and the reader has scrolled past every one of these.
  console.error(`\n${failures.length} suite(s) failed:`);
  for (const f of failures) console.error(`  ${f.name} — ${f.why}`);
  process.exit(1);
}
