// ── How every score is actually calculated ──────────────────────────────────
//
// The info icons explain each score for a CMO in a sentence. That is enough to
// say WHAT a score measures, and not enough to answer "why did warnings cost
// 22 points?" — which needs the weights, the caps, what is left out and where
// the rounding happens. This is that level, written from the scoring code
// itself (file references beside each part), and sent to the assistant for
// the report on screen so it can rebuild a figure from its parts.
//
// When a scoring rule changes in one of the referenced files, change it here.
// The figures themselves are never written here: they come from the report's
// own working (working.js) and the project's data.

// Stated once and put in front of every method (SG-9, AR-14): the rules below
// are the code's rules today. A stored result keeps the outcomes of the rules
// in force when it ran, so a rule added since says nothing about it.
const STORED = `STORED RESULTS
- The methods below are the rules in force today. A stored result (a page audit, a scan, a run, an analysis) keeps the outcomes of the rules in force when it ran; it is not re-checked when a rule changes. Where a rule below is newer than a stored result, say the result predates it rather than describing the result as if the new rule had applied.`;

const TECH = `TECH AUDIT — SITE HEALTH (client/src/components/crawlScope/crawlHelpers.js healthMetrics, healthLoss; server/modules/projects/overview.js siteHealth uses the same arithmetic)
- Pages scored: internal pages that returned 2xx HTML and were audited. Not scored: redirects, error pages (4xx/5xx), external sites, images/files, pages that refused the crawler (bot protection), status-only probes past the page budget, pages that could not be rendered.
- The issue list shows rules on every URL crawled. A rule's occurrences on scored pages cost per page (below); a rule on more URLs than scored pages costs per page only for its scored pages.
- Findings counted per page: page-level and template-level findings on scored pages. Reviewer-dismissed findings never count.
- Hidden checks (Semrush's "exclude check"; server/modules/projects/hiddenChecks.js): a client can hide a whole check (a rule such as page-4xx). A hidden check is treated as if it did not exist, on every crawl of that client: it costs no points (per page or site-level), is not in the error/warning/notice counts, the pages-with-errors counts, the issue list, the fix list or the downloads, and the previous crawl in the change indicator is scored without it too. The report's working lists the hidden checks (hiddenChecks) when there are any; name them when a figure is asked about, and never add their points back.
- Each scored page loses points per DISTINCT failing rule, by severity (v6+): error 40, warning 10, notice 0 — notices are listed but cost nothing. A rule repeating on one page counts once (five images missing alt text = one rule).
- Site-level charge (v7): a rule no scored page carries is charged ONCE for the site, not per URL — site-wide problems (crawler blocked, robots.txt, sitemaps, soft-404s; also resource files) 5 per error rule and 2 per warning rule; page rules found only on redirects, error pages or files 2 per error rule and 1 per warning rule. All site-level charges together are capped at 20 points (scaled down proportionally above that). Notices cost nothing here either.
- Graded today: a rule's severity is read from the current rule catalog, not the one stored when the crawl ran. v7 downgraded links to redirects, titles a little long, a single slow page load and external sites that were down when checked to notices.
- Cap: a page's loss is capped at 100. When a page's raw loss exceeds 100, every rule on that page is scaled by 100 ÷ raw loss, so the parts still add up.
- Per-severity loss = sum over pages of that severity's (scaled) points ÷ number of pages scored.
- Site health = round(100 − error loss − warning loss − site-level charge), never below 0. Rounding happens once, at the end. Never 100 while an error remains (shown as 99).
- The "How the points were lost" bars (Errors, Warnings, Notices, and Site-wide when it cost anything) show each exact loss rounded so they add up to 100 − score exactly (largest-remainder rounding): each bar is the floor of its exact value, and the leftover points go to the bars with the largest fractions. So a bar can be up to 1 point off its exact value.
- A rule's cost = its weight × (pages it is on, each scaled by that page's cap factor) ÷ pages scored. Uncapped, that is simply weight × pages affected ÷ pages scored — e.g. a warning on 600 of 3,000 pages costs 10 × 600 ÷ 3,000 = 2 points. The rules of one severity sum to that severity's loss; site-level rules sum to the Site-wide bar.
- What-ifs: on a page at the 100-point cap, fixing one rule wins back LESS than its share, because the page's other rules fill the gap. Use the report's scoreIfOnlyThisWereFixed / gainIfFixed / fewestFixesToReach, which recompute page by page; never subtract shares. "Pages at the floor" = pages whose problems add up to 100+ points.
- Comparing crawls: only like for like. The report warns when the page budget changed between crawls, since a score over 50 pages and one over 1,850 pages are different measurements.`;

const SEOGEO = `SEO & GEO AUDIT — PAGE SCORE (server/checks/seoGeoChecks.js calculateScores, checkPoints, checkTier, SCORE_BUCKETS, BLOCKER_GROUPS, geoGates)
- Check points by status: pass 100, notice 85, warning 50, fail 0 if its severity is error, fail 25 otherwise (a warning-severity fail is usually a knock-on of another failure). Skipped / not applicable / informational checks are left out entirely.
- Newer audit rules (duplicate checks counted once; title 30–60 and meta description 70–160 characters, as in Tech Audit) apply to audits run under them. Stored pages audited before them keep their own outcomes: do not state either as a fact about a stored page; read the page's own checks.
- Check importance (tier): 3 for checks whose failure de-indexes or breaks the page, 1 for advisory checks, 2 otherwise. Page intent shifts a few: commercial pages T2, T10, T11, T12, R12, J23 → 3, T13 → 2, T4 → 1; informational pages T4 → 3, T2 → 2.
- Area (bar) score = round(Σ tier × points ÷ Σ tier × 100 × 100) over the scored checks in that area. An area with no scored checks is dropped, never counted as 100.
- The 9 areas and weights. SEO side: Title & Meta 0.14, Content & Structure 0.20, Indexability 0.14, Technical & Performance 0.09, Links & Media 0.07, Keyword Targeting 0.12 (only when keywords were given). GEO side: Schema 0.13, GEO Signals 0.13, E-E-A-T 0.10.
- Composite = round(Σ weight × area score ÷ Σ weight) over the areas present. Each area's effective weight = its weight ÷ Σ weights present; its "points lost" = effective weight × (100 − area score), rounded to 1 decimal.
- Blocking caps (any listed check failing triggers its group): noindex 25 (C1, C3), meta refresh 40 (C10), thin content 50 (F2), no title 60 (A1, A2), no H1 65 (E1, E3), no viewport 65 (M5, M6), canonical conflict 70 (D2), invalid JSON-LD 75 (J3, GEO side only). Cap = max(10, lowest triggered cap − 5 × (number triggered − 1)). Overall = min(composite, cap). Points removed by the cap = composite − overall.
- The overall page score is NOT a blend of the SEO and GEO side scores. It comes straight from the areas, as above.
- SEO and GEO side scores: separate views — the same weighted mean over only that side's areas, with only the caps that apply to that side. GEO is also held when the answerability check (T3) scores under 7/10: capped at 74 for 4–6.9, at 55 below 4.
- Answerability (T3, out of 10) is also reported as its own figure: 7+ "AI can answer from this page", 4–6.9 "Partly answerable", below 4 "Hard for AI to answer from". When it holds the GEO score, that is said beside the headline; the overall score itself is not held.
- A check's cost inside its area = tier × (100 − its points) ÷ (Σ tier × 100 of the area's scored checks) × 100 area points; × the area's effective weight = headline points (before rounding).
- Bands: 90 Excellent, 80 Good, 60 Needs work, 40 Poor, below that Critical.
- The project dashboard's SEO & GEO score is the mean of the scored pages' overall scores, rounded; pages that returned an error are left out, not counted as 0.
- Which pages were audited, and whether a bot wall was scored, depend on the rules in force when the audit ran; the stored page list is the record. Do not claim pages were sampled from each section or that bot walls were left out unless the stored data shows it.`;

const AGENT = `AGENT READINESS (server/checks/agentReadinessScore.js WEIGHTS, READINESS_TIERS and readinessScore; server/routes/agentReadinessAudit.js; server/checks/onpage.js)
- It measures how future-ready the site is for AI agents. The checks sit in three tiers: CORE access (70 of the 100 points), the OTHER checks a site can do today (NOW, 20 points), and EMERGING standards (FUTURE, 10 points).
- CORE tier (70 points, letting AI tools reach and find the content): AI bot rules, robots.txt, XML sitemap.
- NOW tier (20 points, other checks you can do today): link headers, plus every on-page check that ran (form labels, input types, autocomplete, action schema, CAPTCHA, cookie banner, JS rendering, vague buttons, interactive divs).
- FUTURE tier (10 points, emerging standards): markdown negotiation, content signals, API catalog, OAuth discovery, OAuth protected resource, MCP server card, agent skills index, WebMCP, web bot auth (web bot auth weighs 0: informational).
- Why future readiness counts for less: most agent standards (MCP, WebMCP, agent skills, API catalogs, markdown versions of pages) are still drafts or barely adopted, so few sites can act on them yet. The score puts 90 of its 100 points on what can be done today — 70 for letting AI tools reach and find your content (AI bot rules, robots.txt, sitemap) and 20 for the rest of today's checks — and keeps 10 for emerging standards, so it shows how ready you are now while still crediting early adopters.
- Relative weights inside a tier: robots 7, sitemap 7, link headers 6, markdown 10, AI bots 11, content signals 9, API catalog 8, OAuth 8, OAuth resource 8; MCP 10, agent skills 10, WebMCP 6, web bot auth 0. Only a pass earns the points. Protocol files must be real JSON documents (a web page answering the address does not count).
- Link headers pass only for a rel that points an agent somewhere (api-catalog, service-desc, service-doc, describedby, alternate, sitemap and the like), not preload/preconnect. AI bots pass with named AI-crawler rules, or when robots.txt lets every crawler in, or when there is no robots.txt at all (404/410 means allow-all under the robots standard). WebMCP passes when the page's own HTML registers tools with navigator.modelContext (scripts in separate files are not read).
- robots.txt, the sitemap and /.well-known files are fetched once per site and shared by every page of a run (10 minutes).
- Up to 9 on-page checks, run only when the matching page/form URL was given, with these relative weights: form labels 10, input types 6, autocomplete 6, action schema 5, CAPTCHA 8, cookie banner 6, JS rendering 8, vague buttons 4 (shown as an advisory flag, still costs its 4 when it fails), interactive divs 5. SearchAction is no longer checked (Google retired the feature it powered in November 2024). All or nothing; across several pages, a fail on any page fails the check. Checks that did not run are left out.
- A site that refused the audit (robots.txt and the page both refused or errored) is "Blocked — not measured", never 0.
- Total = round(70 × CORE points earned ÷ CORE points available + 20 × NOW points earned ÷ NOW points available + 10 × FUTURE points earned ÷ FUTURE points available). Only the total is rounded. If a tier has nothing to score, its points go to the other tiers in proportion to their points (e.g. no NOW checks: CORE 87.5, FUTURE 12.5), so the total stays out of 100. A check that was not scored is left out of both earned and available.
- A failed check's effect on the total = its points ÷ its tier's points available × that tier's share (70, 20 or 10). E.g. with only the 13 site checks, CORE has 25 points available, NOW 6 (link headers) and FUTURE 69, so robots (7) is worth 7 ÷ 25 × 70 = 19.6 score points, link headers (6) 6 ÷ 6 × 20 = 20, and MCP (10) 10 ÷ 69 × 10 = 1.4.
- Category scores = round(points earned ÷ points available in that category × 100); they are unchanged by the tiers. HTTP categories: Discoverability 20, Content 10, Bot Access 20, API/Auth/MCP 50.
- Levels: 90+ Level 4 Agent native, 80+ Level 3 Future-ready, 60+ Level 2 Getting ready, 40+ Level 1 Early steps, below Level 0 Not started. The quick-win projection re-scores the report with every failed quick-effort check passed, using the same formula, capped at 100.
- Reports stored under an older formula (score basis before "agent readiness audit v5", e.g. the v4 90/10 split) are re-weighted to the 70/20/10 tiers from their stored checks when read. They are NOT re-checked: each check keeps the pass/fail it got under the rules of its own run (e.g. the AI bot rules check before allow-all and no robots.txt counted as a pass). A page whose stored report lacks its checks keeps its old score.
- What-ifs on a stored check: do not price a fix (e.g. "AI bot rules would add 31 points") from a check outcome recorded under older rules; say the site may already pass under today's rules and that a re-scan would tell. Price only checks whose stored outcome would fail today's rule too.
- The project dashboard's Agent Readiness score is the mean of the scored pages' totals.`;

const AIVIS_LITE = `AI VISIBILITY (server/modules/aiVisibilityLite/report.js; aiVisibility/scoring.js; aiVisibility/metrics/core.js)
- Answers counted: captured answers that are not off-region, for questions that still exist, where it could be decided whether the brand was named. Failed captures are left out, not counted as misses.
- Headline = the named rate: answers naming the brand ÷ answers measured, shown with the count ("5 of 178 answers"). Its 95% range (Wilson interval) is in the ring's info; with 30–40 answers (10 questions × 3–4 engines: ChatGPT, Claude, Gemini, Grok) that is about ±15 points. Below 10 measured answers the rate is still shown but rests on very few answers: say so. A change smaller than the range is not shown as a rise or fall, and every change compares only the questions both periods asked.
- There is no 0–100 visibility score. Never compute, estimate or quote one; the dashboard card shows the same named rate.
- Against tracked brands: a verdict (leading, holding, behind, tied) needs at least one tracked competitor named in 3 or more answers and at least 10 measured answers; otherwise "No tracked competitor appears in these answers".
- Stages on the rate: under 10% Rarely named, under 25% Sometimes, under 50% Often, under 75% Usually, else Almost always named.
- Usual position, how warmly described (perception) and cited rate are shown beside the rate as qualifiers, not blended into it. The rate is also given separately for recommendation questions and informational ones; the mix of the two differs by project (from 2 to 9 recommendation questions of 10), so read the counts per type from the report.
- Answers judged not to be about the brand ("not about you") count as not named. Engines that did not answer are flagged and left out, not counted as misses.
- Usual position = the brand's average place in the order tracked brands first appear in each answer that names it. Needs at least 3 answers naming the brand and a tracked competitor that is named; otherwise not shown.
- Perception = average over answers naming the brand of a tone × position score: positive 100 / 85 / 75 / 70, neutral 58 / 55 / 50 / 50, negative 10 / 20 / 25 / 25, for named first in the answer's list / in its top 3 / lower in the list / only in running text. Needs at least 3 toned answers; otherwise the latest run's single overall sentiment reading is used.
- Cited = answers linking to the brand's own domain ÷ all measured answers where citations could be read × 100 (not only the answers naming the brand).
- Share of voice = answers naming the brand ÷ the sum of answers naming each tracked brand (counted in answers, not repeat mentions). Grounded rate = answers where the model ran a web search ÷ all captured answers.
- Per model and per question: named ÷ measured for that slice. Strongest/weakest model needs at least 20 measured answers per model and two models that qualify.
- Source gap score = round(max(0, answers using the source that named a competitor − answers using it that named the brand) × (answers using the source ÷ all measured answers) × 100 × source-type weight). Weights: competitor 1.0, reference 1.0, institutional 0.9, editorial 0.8, user-generated 0.7, corporate 0.6, other 0.5, your own site 0.
- Questions are written for the project's country (its market); the site is read with that country's language preference.`;

const AIVIS = `AI VISIBILITY, SCRAPED (server/modules/aiVisibility/metrics/reports.js kpis; metrics/core.js; captureEngines)
- Answers counted: captured, not off-region; mentions marked as negated ("not X") are excluded.
- Visibility = answers that mention the brand ÷ answers captured.
- Sentiment = plain average of each mention's 0–100 score (0–19 hostile, 20–39 negative, 40–59 neutral with a bare listing at 50, 60–79 positive, 80–100 strongly recommended). Mentions that could not be scored are left out, not counted as neutral. Position does not adjust it.
- Position = average order of mention over the brand's mentions (map-card position where there is one, otherwise after the cards by order in the text). Lower is better; answers without the brand are not counted.
- Share of voice = answers naming the brand ÷ the sum of answers naming each measured brand; an answer that repeats a name counts once (as in the API-based report).
- Where you stand: brands ranked by answers naming them. A brand named in no answer has no rank ("Not named"), and with fewer than 10 measured answers there is no ranking.
- Strongest/weakest model needs at least 20 captures per model. Source gaps use the same formula as the API-based report.`;

const COMP = `COMPETITOR RESEARCH (server/modules/projects/moduleRunners.js competitorTrafficScore; overview.js competitorMetric)
- Uses Semrush's estimated monthly organic traffic per domain. Domains without a traffic figure are left out.
- Strongest competitor = the tracked competitor with the most traffic.
- Market position is context, not a grade: your traffic as a share of the strongest competitor's, uncapped (over 100% means you lead, and by how much), with the same share against the median tracked rival (the client left out; the one median on the screen), and the date of the Semrush figures. It mostly reflects company size, so it has no pass mark, no 0–100 score, and is not part of the overall score.
- A domain with no traffic figure (or 0) is "no data", never 0; if the client or every rival has none, it is "Not measured".
- Rank = your place when all tracked domains, you included, are sorted by traffic, highest first.
- Traffic, keywords, authority score and backlinks are Semrush estimates, good for comparison rather than exact counts. Branded keywords are those containing the brand name.`;

const HUB = `HUB AND SPOKE (server/modules/contentArchitect/hubSelection.js, diagnostics.js, config.js)
- Pages are grouped into topic clusters by shared words and phrases, then named by AI.
- Hub score per candidate page (0–1): breadth of the cluster's vocabulary it covers 0.30, links into it from the cluster 0.25, word count 0.15, shallow URL 0.10, broad slug 0.10, AI agreement 0.10; penalties: spoke-style title −0.20, location page −0.40, legal page −0.40. If no page has links from inside the cluster, that 0.25 is shared across the other factors.
- Outcome: top hub score under 0.5 → try an existing broad page (≥3 members, slug made only of the cluster's core words, ≥500 words, no penalty); if none, "Hub missing". Top two within 15% of each other → "Hub unclear". Otherwise "Hub found".
- Analyses made before the method stamp (healthVersion 2) were scored with the earlier method (it had a size part and full-mesh linking); their stored health is not recomputed and cannot be split into the v2 parts below.
- Cluster health (0–100, v2) = 30 if it has a hub (15 if the hub is only suggested or is a glossary index) + 20 × the hub's vocabulary breadth + 30 × hub ↔ spoke linking ((spokes linking to the hub + spokes the hub links to) ÷ (2 × spokes)) + 20 × max(0, 1 − average click depth ÷ 8), rounded. Click depth is the shortest link path from the homepage where known. Pages in no cluster are listed as unassigned and do not enter the site average (the report says how many). Bands: 80+ healthy, 60–79 needs work, below 60 weak.
- Page flags: Orphaned = no internal links point to it; Buried = 4+ clicks from the homepage; Thin = under 500 words, or not updated in 18 months.
- The dashboard's Hub and Spoke score = the rounded average of the clusters' health.
- Archived topics: a cluster the client archived (a topic they do not target) is excluded as if it did not exist — from the average, the cluster and gap counts, the findings about its pages, the lists and the downloads — in this analysis and every later one, until restored. It is matched to each new analysis by its pages (half or more shared), else its hub page, else its name. The working lists them under archivedClusters.`;

const OVERVIEW = `PROJECT OVERVIEW (server/modules/projects/overview.js buildComposite; insights/executive.js; insights/backlog.js)
- The Overview screen shows no overall score. Internally, round(average of the site-quality module scores that exist: Tech Audit, SEO & GEO, Agent Readiness, Hub and Spoke) drives the verdict below; do not present it as a figure on screen. A module that has not run is left out, not counted as 0. Competitor Research and AI Visibility are shown as context (a share, a mention rate) and are not part of it.
- Module figures on the cards: Tech Audit = the latest crawl's site health; Hub and Spoke = average cluster health; Competitor = market position (share of the leader's traffic, no 0–100 score); SEO & GEO and Agent Readiness = average of the audited pages' scores; AI Visibility = the named rate (no 0–100 score). The audit count on the screen counts the cards shown. While a module is running, its card shows the average of the pages scored so far.
- Verdict, in this order: nothing run → not measured; any error-level finding that lowers a score (for Tech Audit, one counted in site health, including site-level charges) → action needed, whatever the score; overall 80+ → in good shape; below 60 → below where it should be; otherwise worth attention. Errors that are only listed are said to be listed, not critical.
- Bands: 80+ good, 60–79 needs attention, below 60 at risk.
- Fix list order: severity (error, warning, notice), then template-wide fixes first, then pages affected (most first), then the module's own priority, then title.`;

// The overview gets every method: questions there range over all the modules.
const BY_SCREEN = {
  overview: [OVERVIEW, TECH, SEOGEO, AGENT, AIVIS_LITE, COMP, HUB],
  tech: [TECH, OVERVIEW],
  seogeo: [SEOGEO, OVERVIEW],
  agent: [AGENT, OVERVIEW],
  aivisLite: [AIVIS_LITE, OVERVIEW],
  aivis: [AIVIS, OVERVIEW],
  comp: [COMP, OVERVIEW],
  hub: [HUB, OVERVIEW],
};

/** The scoring method text for a screen; the overview's for any other page. */
function methodologyFor(screen) {
  return [STORED, ...(BY_SCREEN[screen] || [OVERVIEW])].join('\n\n');
}

module.exports = { methodologyFor, BY_SCREEN };
