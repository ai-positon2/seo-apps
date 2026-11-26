// ── The Tech Audit report ───────────────────────────────────────────────────
//
// One crawl: live progress while it runs, then the result as six views of one
// screen — Overview, the problems (all / errors / warnings / notices), and every
// URL — with an issue's own page and a page's own page hanging off them.
//
// This is a rewrite, and what it replaced is worth recording. The report was two
// columns of eleven cards: an executive summary, a scored SEO snapshot, a media
// library, an integrations inventory, three charts, a count-reconciliation
// panel, a backlog trend, an issues-found accordion, a site-findings list, a
// 34-column page table with five switchable column sets, and the run history.
// Everything the crawler knew was on screen at once, in no particular order,
// and the question a reader actually arrives with — how bad is it, and what do I
// fix first — was answerable only by assembling it yourself.
//
// So the page now answers that in the first view and puts everything else one
// click behind a named tab. What genuinely went away, rather than moving:
//
//   • the SEO snapshot quadrants, the three charts, count reconciliation, the
//     media library, the integrations inventory, the backlog trend and the
//     executive summary. All of it is either in the Excel audit or was a second
//     rendering of a number stated elsewhere on the page.
//   • the table's other four column sets — 34 columns of response headers,
//     metadata lengths and link-graph counts. That is a spreadsheet, the report
//     writes one, and the button for it is at the top of this page.
//   • the separate "Issue review" screen. Its job — confirm or dismiss each
//     finding — is now done in the row, on the issue's own page, where the
//     finding is being read. /crawl-scope/runs/:id/review redirects here.
//
// A LIVE crawl is followed on the SSE stream — it tails the database rather than
// the crawler, so a run executed by the worker in another process is watchable
// here exactly like a manual one. EventSource sends the session cookie itself
// and replays from Last-Event-ID on reconnect, so a dropped connection resumes
// rather than restarting.
//
// A FINISHED crawl is not. It used to be: the stream replayed every stored row
// (uncompressed — 9.6 MB for a 3,000-URL crawl) while the findings had already
// arrived, so the report scored the rows as they trickled in (78, "Complete"),
// then blanked and fetched the findings a second time (65). Its stored rows and
// its findings are now two ordinary JSON requests, made together, behind one
// loading state.
//
// Where the reader is — the tab, an open problem, an open page — is in the
// address (?tab=, ?issue=, ?page=), so Back steps back one level, a reload keeps
// the place, and the link can be shared.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams, useNavigate } from 'react-router-dom';
import { Button, EmptyState, useToast } from '../ui';
import {
  Panel, Pill, RuledHead, Eyebrow, OutlineButton,
} from '../components/crawlScope/report/reportPrimitives';
import OverviewPanel from '../components/crawlScope/report/OverviewPanel';
import IssueList from '../components/crawlScope/report/IssueList';
import UrlsTable from '../components/crawlScope/report/UrlsTable';
import IssueDetail from '../components/crawlScope/report/IssueDetail';
import UrlDetail from '../components/crawlScope/report/UrlDetail';
import {
  healthMetrics, issueGroups, siteScopedGroups, mergeRuleGroups, pageIssueCards, crawlCoverageNotice,
  crawlComparison, reviewBatches, orderIssueGroups,
  runStatusVariant, formatDuration, TERMINAL_STATUSES, withEffectiveIssues,
  buildCountHierarchy, isHtmlPage, describeBudgetSource, healthScoreBreakdown,
} from '../components/crawlScope/crawlHelpers';
import { useRegisterChatScreen } from '../components/chat/ChatContext';
import { techWorking } from '../components/chat/screenWorking';
import { cs, saveBlob } from '../lib/crawlScopeApi';
import { useUrlState } from '../lib/useUrlState';
import { recordClientAddress, useKnownProjectsVersion } from '../lib/activeProject';
import { useAuth } from '../context/AuthContext';
import { InfoTip } from '../components/seoGeo/report/reportKit';
import {
  uniqueByUrl, applyRuleRollup, reconcileFindings, crawledLine, reportSearch, pageIssueCount,
} from '../components/crawlScope/runReportData';
import { useMinimalView } from '../components/minimal/MinimalViewContext';
import { HIDE } from '../components/minimal/hide';
import { HiddenChecksList } from '../components/crawlScope/report/HideCheck';
import {
  hiddenRuleSet, withoutHidden, hiddenCheckRows, addHidden, removeHidden, runWithoutHiddenComparison,
} from '../components/crawlScope/hiddenChecks';
import { projectsApi } from '../lib/projectsApi';

// How long a crawl may go without a heartbeat before this page stops calling it
// running. A CLIENT-SIDE heuristic, deliberately generous: it has to exceed the
// server's RUN_HEARTBEAT_MS (30s by default) by enough that a slow write or a
// missed beat is not mistaken for a dead process, and the server's interval is
// an operator setting this page cannot read. Four beats at the default.
const STALE_AFTER_MS = 120_000;

// How often the staleness check re-runs while a crawl is live. Without a
// ticking value the check was computed from `progress.heartbeatAt` alone — and
// a dead crawl keeps that value FROZEN while the SSE loop goes on sending
// progress, so the dependency never changed, the memo never recomputed, and the
// page could never notice. It has to be time that drives this, not data.
const STALE_CHECK_MS = 15_000;

// How long a pause/resume/stop may go unconfirmed before the page says so. A
// crawl in this process confirms within a second; one on the worker within its
// control poll (3s by default) plus a stream tick.
const CONTROL_CONFIRM_MS = 20_000;

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'all', label: 'All Issues' },
  { id: 'error', label: 'Errors' },
  { id: 'warning', label: 'Warnings' },
  { id: 'notice', label: 'Notices' },
  // "Pages", not "All URLs". It lists HTML pages only, and a tab promising
  // every URL while filtering two thirds of them out is the same species of
  // lie as a count of issues nothing has looked for.
  { id: 'urls', label: 'All Pages' },
  // Checks hidden for this client (components/crawlScope/hiddenChecks.js).
  // Only offered on a client's crawl while there are some (the tab row filters it).
  { id: 'hidden', label: 'Hidden checks' },
];

export default function CrawlScopeRunPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const isAdmin = Boolean(useAuth()?.isPlatformAdmin);

  const [run, setRun] = useState(null);
  const [results, setResults] = useState([]);
  const [findings, setFindings] = useState([]);
  // { shown, total } when the run holds more findings than one read returns
  // (the server's 50,000 cap), else null.
  const [findingsCap, setFindingsCap] = useState(null);
  // The health score computed on the server over EVERY finding, sent when the
  // list was capped (the dashboard's own calculation). Null otherwise.
  const [serverHealth, setServerHealth] = useState(null);
  // Each rule's count and distinct pages over EVERY finding, sent when the list
  // was capped: the list is filled most serious first, and the counts come
  // from this so they do not shrink with it (runReportData.applyRuleRollup).
  const [ruleRollup, setRuleRollup] = useState(null);
  // Per page, over EVERY finding, when the list was capped (UX-192):
  // { url: [All Pages count, page-view count] }. Null otherwise.
  const [urlCounts, setUrlCounts] = useState(null);
  const takeFindings = (response) => {
    const list = response?.findings || [];
    setFindings(list);
    setFindingsCap(response?.capped ? { shown: list.length, total: Number(response.total) || list.length } : null);
    setServerHealth(response?.capped ? response.serverHealth || null : null);
    setRuleRollup(response?.capped && Array.isArray(response.ruleRollup) ? response.ruleRollup : null);
    setUrlCounts(response?.capped && response.urlCounts && typeof response.urlCounts === 'object' ? response.urlCounts : null);
  };
  // Whether the AUDIT — the full rule catalog's finding set — has actually been loaded.
  //
  // Tracked separately from `findings` because an empty array is ambiguous and
  // the two meanings are opposites: "this crawl found nothing" and "I could not
  // read what it found". Keying the page's honesty gate on `running` instead of
  // this is what let a completed crawl with a failed findings load present the
  // crawler's dozen live status checks as a finished audit, with a health score
  // of 88 over a site that had 11,730 findings nobody could see.
  //
  //   'idle'    nothing attempted yet (crawl still running)
  //   'loading' the fetch is in flight
  //   'ready'   the finding set is in hand — an empty one is a real answer
  //   'error'   the fetch failed; nothing derived from findings can be shown
  const [findingsState, setFindingsState] = useState('idle');
  const [findingsError, setFindingsError] = useState(null);

  const [progress, setProgress] = useState({});
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [downloading, setDownloading] = useState(false);
  // { action, at }: a pause/resume/stop the crawl has not confirmed yet. Held
  // so the button reacts the moment it is pressed rather than looking ignored.
  const [pendingControl, setPendingControl] = useState(null);
  // The checks this run's client has hidden ([{ ruleId, hiddenBy, hiddenAt,
  // reason }]), arriving with the run so the first score already leaves them
  // out; whether this reader may hide or restore one (approver and up); and
  // the rule ids with a hide/restore request in flight.
  const [hiddenChecks, setHiddenChecks] = useState([]);
  const [canHide, setCanHide] = useState(false);
  const [hiding, setHiding] = useState(() => new Set());
  // Static reference data (id -> {title, category, description, recommendation,
  // priority, detection}), fetched once and never scoped to this run. It is what
  // lets an issue's page say what the check looks for and what to do about it.
  const [catalog, setCatalog] = useState([]);

  // ── Which of the six views is showing, and what is open inside it ─────────
  //
  // In the address, not in component state: these were useState, so Back left
  // the report altogether, a reload went back to the Overview, and no problem
  // could be linked to.
  const [tabParam, setTab] = useUrlState('tab', 'overview');
  const tab = TABS.some((t) => t.id === tabParam) ? tabParam : 'overview';
  const [openIssueId] = useUrlState('issue', null);
  const [openUrl] = useUrlState('page', null);
  // Minimal (CMO) view keeps only the Overview tab.
  const { minimal } = useMinimalView();
  // Replace, not push: a forced tab must not leave a Back entry that bounces.
  useEffect(() => { if (minimal && tab !== 'overview') setTab('overview', { replace: true }); }, [minimal, tab, setTab]);
  // Opening a problem from further down the page (the overview's "What to fix
  // first") brings its view into sight rather than changing content off-screen.
  const issueTopRef = useRef(null);
  useEffect(() => {
    if (openIssueId) issueTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [openIssueId]);

  // An address in this report with some parameters changed — for real links
  // ('View →') as well as for the buttons below.
  const hrefWith = useCallback(
    (changes) => ({ pathname: location.pathname, search: reportSearch(location.search, changes) }),
    [location.pathname, location.search],
  );
  // Opening a problem or a page is one step deeper: its own history entry,
  // marked as opened from inside the report so its in-page Back can step back.
  const openView = useCallback(
    (changes) => navigate(hrefWith(changes), { state: { inReport: true } }),
    [navigate, hrefWith],
  );
  const openIssue = useCallback((ruleId) => openView({ issue: ruleId }), [openView]);
  const issueHref = useCallback((ruleId) => hrefWith({ issue: ruleId }), [hrefWith]);
  // The in-page "Every problem found" / "Back to this page": the browser's own
  // Back when the reader got here from inside the report, so the two agree;
  // otherwise (a shared link, a reload of one) the parent view is opened.
  const backOneLevel = useCallback((changes) => {
    if (location.state?.inReport) navigate(-1);
    else navigate(hrefWith(changes));
  }, [location.state, navigate, hrefWith]);

  // The header follows the run's own client. A link without ?project= (or
  // naming another client) otherwise left the header on whatever client the
  // reader last had while this showed another client's crawl. The address is
  // corrected in place; the shell adopts it only if the user can open that
  // client (lib/activeProject.js). Only once the header's list is known and
  // has the run's client: then the shell adopts it at once. Rewriting before
  // that made the link "pending", and the shell unmounted and remounted this
  // whole page (stream, state, fetches) while it checked. A client the user
  // cannot open is never in the list, so it is not asked for.
  const runProjectId = run?.project_id || null;
  const knownProjectsVersion = useKnownProjectsVersion();
  useEffect(() => {
    const fixed = recordClientAddress(location.pathname, location.search, runProjectId);
    if (fixed) navigate(fixed, { replace: true, state: location.state });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runProjectId, knownProjectsVersion]);

  // Results arrive one event at a time and a large crawl is thousands of rows,
  // so they accumulate in a ref and are flushed to state on a timer. Setting
  // state per event would re-render the table on every URL.
  const pending = useRef([]);
  const flushTimer = useRef(null);
  const seenUrls = useRef(new Set());

  const flush = useCallback(() => {
    if (!pending.current.length) return;
    const batch = pending.current;
    pending.current = [];
    setResults((prev) => [...prev, ...batch]);
  }, []);

  // Whether the run was still going when the page opened: only then is the
  // stream opened. A finished run's rows come from loadStoredAudit instead.
  const [live, setLive] = useState(false);
  // Set when a finished run's stored rows could not be read, which (unlike a
  // findings failure) leaves "All Pages" empty too.
  const [resultsError, setResultsError] = useState(null);

  /**
   * A finished crawl's stored pages and its findings, together.
   *
   * Both before anything is drawn: the score is computed from the pages AND the
   * findings, and drawing either half first is what printed a wrong score
   * labelled "Complete". Each failure is kept apart — findings that fail leave
   * the pages listable; pages that fail leave nothing to score.
   */
  const loadStoredAudit = useCallback(async (isCancelled = () => false) => {
    setFindingsState('loading');
    setFindingsError(null);
    setResultsError(null);
    const [rows, found] = await Promise.allSettled([cs.allResults(id), cs.findings(id)]);
    if (isCancelled()) return;
    if (rows.status === 'fulfilled') {
      const list = uniqueByUrl(rows.value);
      seenUrls.current = new Set(list.map((r) => r.url).filter(Boolean));
      setResults(list);
    } else {
      setResultsError(rows.reason?.message || 'Could not load the crawled pages.');
    }
    if (found.status === 'fulfilled' && rows.status === 'fulfilled') {
      takeFindings(found.value);
      setFindingsState('ready');
    } else {
      // Its own state, not the page's `error`: the crawl loaded fine and the
      // page is still worth showing. What is not worth showing is a score
      // computed without both halves.
      setFindingsState('error');
      setFindingsError((found.status === 'rejected' ? found.reason : rows.reason)?.message || null);
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    // Another run opened in the same page (Recrawl now) starts clean.
    setLive(false);
    setLoading(true);
    setError('');
    setResults([]);
    setFindings([]);
    setFindingsState('idle');
    setFindingsError(null);
    setResultsError(null);
    seenUrls.current = new Set();
    pending.current = [];
    setHiddenChecks([]);
    (async () => {
      try {
        const { run: r, hiddenChecks: hidden } = await cs.run(id);
        if (cancelled) return;
        setHiddenChecks(Array.isArray(hidden) ? hidden : []);
        setRun(r);
        setStatus(r.status);
        setProgress(r.progress || {});
        // A finished crawl: its pages and findings, once, behind the page's
        // loading state. A running one is followed on the stream, and gets
        // its findings from the complete event.
        if (TERMINAL_STATUSES.includes(r.status)) await loadStoredAudit(() => cancelled);
        else setLive(true);
      } catch (e) {
        if (!cancelled) setError(e.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [id, loadStoredAudit]);

  useEffect(() => {
    cs.catalog().then(setCatalog).catch(() => {});
  }, []);

  // Whether this reader may hide checks for the run's client. Read from the
  // project (its role table), not the run; a failure leaves the buttons
  // disabled rather than offering a write that will be refused.
  useEffect(() => {
    setCanHide(false);
    if (!runProjectId) return undefined;
    let cancelled = false;
    projectsApi.hiddenChecks(runProjectId)
      .then((body) => { if (!cancelled) setCanHide(Boolean(body?.canEdit)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [runProjectId]);

  useEffect(() => {
    if (!live) return undefined;
    const source = new EventSource(cs.streamUrl(id), { withCredentials: true });

    source.addEventListener('state', (e) => {
      try { setStatus(JSON.parse(e.data).state); } catch { /* ignore */ }
    });

    source.addEventListener('result', (e) => {
      try {
        const row = JSON.parse(e.data);
        // The stream can replay from Last-Event-ID after a reconnect, so the
        // same URL may arrive twice; keep the first.
        if (row?.url && seenUrls.current.has(row.url)) return;
        if (row?.url) seenUrls.current.add(row.url);
        pending.current.push(row);
        if (!flushTimer.current) {
          flushTimer.current = setTimeout(() => { flushTimer.current = null; flush(); }, 400);
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('progress', (e) => {
      try {
        const next = JSON.parse(e.data) || {};
        setProgress(next);
        // The run's status, live. `state` only ever fires once, at connection,
        // so this is the page's only way to learn mid-stream that a crawl was
        // paused or died — which is what a pending stop is waiting to hear.
        if (next.status) setStatus(next.status);
      } catch { /* ignore */ }
    });

    source.addEventListener('complete', (e) => {
      flush();
      try {
        const payload = JSON.parse(e.data);
        setStatus(payload.status);
        setRun((prev) => (prev
          ? { ...prev, status: payload.status, summary: payload.summary, error: payload.error }
          : prev));
        if (payload.error) toast.add({ title: payload.error, variant: 'danger' });
      } catch { /* ignore */ }
      // Findings only exist once the crawl has written its summary. This is
      // the only findings fetch a live run makes — a finished run never opens
      // this stream.
      //
      // This used to be `.catch(() => {})`. A failed load left `findings` empty
      // with nothing recording that it had failed, and every view on the page
      // then silently fell back to the crawler's live checks.
      setFindingsState('loading');
      cs.findings(id)
        .then((f) => { takeFindings(f); setFindingsState('ready'); })
        .catch((e) => { setFindingsState('error'); setFindingsError(e.message); });
      source.close();
    });

    source.addEventListener('error', (e) => {
      // A server-sent `error` event carries a message; a transport error does
      // not, and EventSource reconnects on its own — so only the former is worth
      // showing.
      if (e.data) {
        try { setError(JSON.parse(e.data).message); } catch { /* ignore */ }
        source.close();
      }
    });

    return () => {
      source.close();
      if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null; }
      flush();
    };
  }, [id, live, flush, toast]);

  // ── Pages of THIS site, and the external URLs it links out to ────────────
  //
  // The crawler fetches the external pages a site links to so it can report a
  // broken outbound link. Those are evidence, not pages of the site: no check in
  // analyzer.js ever runs on them, so an external URL never gets a long-title or
  // missing-title finding, and it must not appear in a table of "your pages"
  // either — listing 36 of somebody else's URLs among 50 of yours makes the
  // audit look like it is auditing the whole internet.
  const pages = useMemo(() => results.filter((r) => r.scope !== 'External'), [results]);
  const externalChecked = results.length - pages.length;

  // `pages` still carries each page's crawl-time quickIssues() `.issues` — a
  // smaller, separate detection pass from the full analyzer catalog in
  // `findings`. Once findings exist (post-crawl), every issue-bearing view
  // reads THIS instead, so the table, the issue pages and the Excel export
  // never show a different issue set.
  // ── The audit, derived from the findings ─────────────────────────────────
  //
  // Back on crawlHelpers after a detour. I had moved all of this server-side
  // behind a rollup endpoint because the findings could not cross the wire —
  // but the real fault was upstream of that: the crawl-completion UPDATE that
  // embedded every finding in crawl_runs.summary was timing out, so nothing was
  // stored to send. Migration 0023 chunk-inserts them into their own table, so
  // the array is available again and these helpers — which are tested and used
  // by the Excel report writer's sibling logic — do the work.
  //
  // The client's hidden checks are taken out HERE, before anything is scored,
  // grouped or counted: a hidden check is as if it never fired, so the score,
  // its bars, the tab counts and the fix order all come from the rest, through
  // crawlHelpers unchanged. `findings` itself keeps them, for the Hidden checks
  // view. With nothing hidden, `scoredFindings` IS `findings`.
  const hiddenSet = useMemo(() => hiddenRuleSet(hiddenChecks), [hiddenChecks]);
  const scoredFindings = useMemo(() => withoutHidden(findings, hiddenSet), [findings, hiddenSet]);
  const scoredRollup = useMemo(() => withoutHidden(ruleRollup, hiddenSet), [ruleRollup, hiddenSet]);
  const effectivePages = useMemo(() => withEffectiveIssues(pages, scoredFindings), [pages, scoredFindings]);

  const htmlPages = useMemo(() => effectivePages.filter(isHtmlPage), [effectivePages]);
  const nonHtmlInternal = effectivePages.length - htmlPages.length;

  // On a crawl whose findings were capped, the score and its parts come from the
  // server over every finding: scoring only the first 50,000 read Eventgroove 86
  // here beside the dashboard's 58.
  const metrics = useMemo(() => {
    const local = healthMetrics(effectivePages, scoredFindings);
    if (!serverHealth || !Number.isFinite(serverHealth.score)) return local;
    const pages = Number(serverHealth.pages) || local.htmlCount;
    return {
      ...local,
      health: serverHealth.score,
      htmlCount: pages,
      affectedErrorPages: serverHealth.affected?.error ?? local.affectedErrorPages,
      affectedWarningPages: serverHealth.affected?.warning ?? local.affectedWarningPages,
      affectedNoticePages: serverHealth.affected?.notice ?? local.affectedNoticePages,
      bandLoss: serverHealth.loss || local.bandLoss,
    };
  }, [effectivePages, scoredFindings, serverHealth]);

  // The same crawl scored WITH the hidden checks, for the counter-figure beside
  // the ring ("2 checks hidden (+11 points; 71 with them)", TA-3). Not on a
  // capped run, whose local list is partial; the dashboard card carries it.
  const scoreWithHidden = useMemo(() => {
    if (!hiddenSet.size || serverHealth || findings === scoredFindings) return null;
    const all = healthMetrics(withEffectiveIssues(pages, findings), findings);
    return Number.isFinite(all.health) ? all.health : null;
  }, [hiddenSet, serverHealth, findings, scoredFindings, pages]);

  const pageGroups = useMemo(() => issueGroups(effectivePages, scoredFindings), [effectivePages, scoredFindings]);
  const siteGroups = useMemo(() => siteScopedGroups(scoredFindings), [scoredFindings]);
  const catalogById = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog]);
  const counts = useMemo(
    () => buildCountHierarchy(results, effectivePages, metrics, pageGroups, siteGroups),
    [results, effectivePages, metrics, pageGroups, siteGroups],
  );

  // Page-level and site-level problems in ONE list.
  //
  // A whole-site finding (no sitemap, a robots directive) cannot live in a
  // page × check matrix, which is why crawlHelpers builds the two separately.
  // The alternative to merging them here was dropping the site-level ones —
  // a report that silently stops mentioning a missing sitemap because the
  // layout had no shelf for it.
  //
  // `count` and `pages` are attached because the views display both and they
  // are different quantities: one page can trip the same check twice, so
  // occurrences and affected pages diverge.
  // In the run's own order (orderIssueGroups): the one the workbook and the
  // email use, with a reason per rule.
  //
  // A capped list (more findings than one read returns) holds only some of each
  // big rule's instances, so the counts come from the server's per-rule rollup
  // over every finding, and a group with instances left out says so.
  const groups = useMemo(() => {
    const merged = mergeRuleGroups([...pageGroups, ...siteGroups]).map((g) => ({
      ...g,
      count: g.urls.length,
      pages: new Set(g.urls).size,
    }));
    const counted = scoredRollup ? applyRuleRollup(merged, scoredRollup, scoredFindings) : merged;
    return orderIssueGroups(counted, run?.summary?.ruleOrder);
  }, [pageGroups, siteGroups, scoredRollup, scoredFindings, run?.summary?.ruleOrder]);

  // The Hidden checks view: each hidden check and how often it fired here.
  const hiddenRows = useMemo(
    () => hiddenCheckRows(hiddenChecks, { catalogById, findings, rollup: ruleRollup }),
    [hiddenChecks, catalogById, findings, ruleRollup],
  );

  const findingsByRule = useMemo(() => {
    const map = new Map();
    for (const f of findings) {
      const list = map.get(f.ruleId) || [];
      list.push(f);
      map.set(f.ruleId, list);
    }
    return map;
  }, [findings]);

  const titleByUrl = useMemo(
    () => new Map(effectivePages.map((p) => [p.url, p.title])),
    [effectivePages],
  );

  // How many pages each rule is on, for a page's "see all N pages" link. A rule
  // split across page and template scope appears as two groups; the larger
  // count is the one the link opens.
  const pagesByRule = useMemo(() => {
    const map = new Map();
    for (const g of groups) map.set(g.id, Math.max(map.get(g.id) || 0, g.pages || 0));
    return map;
  }, [groups]);

  const shownGroups = useMemo(() => {
    if (tab === 'all') return groups;
    return groups.filter((g) => g.severity === tab);
  }, [groups, tab]);

  // Hidden checks that fired in this crawl, shown greyed in the list they
  // belong to (after the counted ones) so the toggle visibly flips to Unhide.
  const shownHiddenRows = useMemo(
    () => hiddenRows.filter((r) => r.count > 0 && (tab === 'all' || r.severity === tab)),
    [hiddenRows, tab],
  );

  const running = !TERMINAL_STATUSES.includes(status);

  // ── Running, or dead and still labelled running? ─────────────────────────
  //
  // A healthy crawl stamps heartbeat_at every 30 seconds on its own timer, so
  // four missed beats means the process executing it is gone rather than busy.
  // The status column still says 'running' — nothing has moved it, which is the
  // whole point of the reaper — so this page said "running" and counted up an
  // elapsed timer for a crawl that had stopped ten minutes earlier, while the
  // shell's crawl bar said "stopped responding" three inches above it.
  //
  // The same reading overview.crawlHealth() does server-side for that bar, with
  // the same threshold. A stalled crawl is not running, and saying so is the
  // same lie as reporting a failed run as healthy.
  // A clock that ticks only while a crawl is in flight, so the check below has
  // something that changes even when the data does not.
  // Faster while a pause/resume/stop awaits confirmation, so an unconfirmed one
  // is reported close to CONTROL_CONFIRM_MS rather than up to a tick later.
  const [now, setNow] = useState(() => Date.now());
  const awaitingControl = Boolean(pendingControl);
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setNow(Date.now()), awaitingControl ? 5_000 : STALE_CHECK_MS);
    return () => clearInterval(timer);
  }, [running, awaitingControl]);

  const stalled = useMemo(() => {
    if (!running || status === 'paused' || status === 'queued') return null;
    // progress.heartbeatAt first: `run` is fetched once on mount and only
    // replaced when the crawl completes, so reading run.heartbeat_at made this
    // compare "now" against a timestamp frozen at page load — and declared a
    // healthy crawl dead after two minutes of watching it.
    const beat = Date.parse(progress.heartbeatAt || run?.heartbeat_at || run?.started_at || '');
    if (!Number.isFinite(beat)) return null;
    const silentFor = now - beat;
    if (silentFor <= STALE_AFTER_MS) return null;
    return { silentMinutes: Math.max(1, Math.round(silentFor / 60_000)) };
  }, [running, status, now, progress.heartbeatAt, run?.heartbeat_at, run?.started_at]);
  const sevCount = (s) => groups.filter((g) => g.severity === s).length;

  // ── While a crawl is running, these counts are NOT the audit ─────────────
  //
  // The analyzer's rule catalog runs once, when the crawl reaches a terminal
  // state, and `findings` is empty until then. So withEffectiveIssues() returns
  // the pages unchanged and issueGroups() groups each page's crawl-time
  // quickIssues() instead — about a dozen cheap checks on status code,
  // redirect type, base href and refresh headers.
  //
  // That is a fine thing to show live. Putting a COUNT on it was not: "All
  // Issues (5)" after 1,700 pages reads as "this site has five problems", and
  // "Errors (0)" is worse — it asserts there are none, which is a claim nothing
  // has measured yet. So no counts until there is something real to count, and
  // the list says what it is.
  // Provisional means "the audit is not in hand", which is the only thing that
  // matters to a reader — a crawl still going and a crawl whose findings failed
  // to load are indistinguishable in what the page is entitled to claim.
  const provisional = running || findingsState !== 'ready';
  // A FINISHED crawl whose findings are still on their way. It is provisional
  // in the sense above, but the words that go with provisional ("the full audit
  // runs when the crawl finishes", "not scored yet") are false about it: the
  // crawl finished yesterday. For that moment the page just says it is loading.
  // Limited to terminal statuses: a paused or queued run is not running either,
  // but its findings are never fetched, so "loading" would never end for it.
  const loadingAudit = TERMINAL_STATUSES.includes(status)
    && (findingsState === 'loading' || findingsState === 'idle');
  // What the "analysing" notices report as progress. The stream's own figure
  // where it has one, falling back to the rows actually received.
  const crawledSoFar = Number.isFinite(Number(progress.crawled))
    ? Number(progress.crawled)
    : results.length;

  // ── Still arriving ───────────────────────────────────────────────────────
  //
  // The stream replays every stored row from a cursor, 200 at a time, so a page
  // opened during a crawl catches up rather than missing what came before. It
  // just takes a moment: at 1,986 crawled the table can legitimately hold 344
  // rows and be perfectly correct about the 344 it has.
  //
  // Which is exactly the kind of number that reads as settled when it is not.
  // `progress.crawled` is the server's count of everything fetched, so the two
  // together say whether the list is complete — and while it is not, the page
  // says so instead of publishing a total that will change under the reader.
  const receiving = crawledSoFar > results.length;
  const streamNote = receiving
    ? `receiving — ${results.length.toLocaleString()} of ${crawledSoFar.toLocaleString()} fetched URLs so far`
    : null;

  // A pending pause/resume/stop is resolved by the crawl confirming it.
  //
  // Driven off the streamed run rather than the request's response: the status
  // arrives on three paths — the one-shot `state` event, every `progress` tick,
  // and `complete` — and the crawl may be executing in another process, where
  // the request is only recorded and applied a few seconds later. A stop is
  // confirmed by `progress.phase` (crawler.js _progress): the status stays
  // 'running' until the partial audit is written, which can take minutes.
  useEffect(() => {
    setPendingControl((p) => {
      if (!p) return p;
      if (!running) return null;
      if (p.action === 'stop' && progress.phase) return null;
      if (p.action === 'pause' && status === 'paused') return null;
      if (p.action === 'resume' && status === 'running') return null;
      return p;
    });
  }, [status, running, progress.phase]);

  // What the crawl is doing, as the controls and the live panel describe it.
  // A stalled run is described as stalled whatever its last phase said.
  const phase = running && !stalled ? progress.phase || null : null;
  const stopping = !stalled && (phase === 'stopping' || pendingControl?.action === 'stop');
  const analysing = !stopping && phase === 'analysing';
  // A request nothing has confirmed after a while. Usually the process running
  // the crawl is busy; if it is gone, `stalled` says so instead.
  const unconfirmed = pendingControl && !stalled && now - pendingControl.at > CONTROL_CONFIRM_MS
    ? pendingControl.action
    : null;

  // ── Did the crawl reach the whole site? ──────────────────────────────────
  //
  // The crawler records why a crawl was partial — run/manager.js stores
  // truncated / depthLimited / edgesTruncated / trapTemplates precisely so the
  // reason survives "instead of being flattened into a single truncated bit
  // nobody could act on" — and this report displayed none of it.
  //
  // That is the difference between "your site scores 88" and "the 200 pages we
  // reached score 88". A crawl stopped at its page budget scores whatever part
  // it saw, and nothing on the page said so.
  // What changed since the previous crawl of the site, when there was one.
  // Without the client's hidden checks, so both crawls count the same checks.
  const comparison = useMemo(
    () => crawlComparison(runWithoutHiddenComparison(run, hiddenSet)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run?.summary, hiddenSet],
  );
  const coverage = useMemo(
    () => crawlCoverageNotice(run, catalogById),
    [run?.summary, run?.status, run?.options?.maxUrls, run?.options?.maxDepth, run?.budget, catalogById],
  );

  // The report assistant knows this is the Tech Audit, with its working, on
  // EVERY tab — not only while the Overview tab's legend is mounted. Opening
  // an issue switches tab, and the assistant then answered from project data
  // alone ("I can't read the exact score breakdown on the page you're viewing").
  const chatReady = TERMINAL_STATUSES.includes(status) && findingsState === 'ready' && Boolean(metrics);
  const chatBreakdown = chatReady ? healthScoreBreakdown(metrics) : [];
  useRegisterChatScreen(chatReady ? 'tech' : null, chatReady ? {
    health: metrics.health,
    htmlCount: metrics.htmlCount,
    breakdown: chatBreakdown,
    urlsFetched: counts?.urlsFetched,
    pageLimit: coverage?.limit ?? null,
    indexable: metrics.indexable,
  } : null, () => techWorking({ metrics, breakdown: chatBreakdown, groups, hiddenChecks: hiddenRows }));

  // ── Does this page show everything the analyser found? (admins only) ─────
  //
  // Two independent sources for the same quantity: the analyser's per-rule
  // counts written when the crawl completed, and what /runs/:id/findings
  // handed this page. A disagreement means findings are being lost between
  // the two. It is an engineer's check, so only a platform admin sees it, and
  // only when it fails: clients were shown "Complete: … showing all of them"
  // over "warning 1327/8189", because the totals agreed while the stored
  // per-severity counts predated a re-grading. Compared per severity, at
  // today's severities (runReportData.reconcileFindings).
  //
  // Against RAW findings, before the dismissal filter: a triaged finding was
  // still found.
  const diagnostics = useMemo(() => {
    if (!isAdmin || running || findingsState !== 'ready') return null;
    const check = reconcileFindings({
      run, findings, rollup: ruleRollup, capped: findingsCap, catalogById,
    });
    return check && (!check.agrees || check.notStored) ? check : null;
  }, [isAdmin, running, findingsState, run, findings, ruleRollup, findingsCap, catalogById]);

  // ── Actions ───────────────────────────────────────────────────────────────
  /**
   * Pause, resume or stop.
   *
   * The button reacts at once ("Pausing…", "Stopping…") and the crawl's own
   * confirmation, arriving on the stream, settles it — see the effect on
   * pendingControl above. The request's response is deliberately not treated
   * as the outcome: a manual crawl applies it immediately, but a project or
   * scheduled crawl runs on the worker, which only picks the request up on its
   * next control poll. Either way the page shows the same thing.
   *
   * These used to call toast.success / toast.error, which the toast context
   * does not have. The request went out, the next line threw, and the page
   * showed nothing at all — which is how Stop came to look broken.
   */
  async function control(action) {
    setPendingControl({ action, at: Date.now() });
    try {
      await cs[action](id);
    } catch (e) {
      setPendingControl(null);
      toast.add({ title: `Could not ${action} the crawl`, description: e.message, variant: 'danger' });
    }
  }

  async function downloadWorkbook() {
    setDownloading(true);
    try {
      const { blob, filename } = await cs.downloadReport(id);
      saveBlob(blob, filename);
    } catch (e) {
      toast.add({ title: 'Could not build the Excel audit', description: e.message, variant: 'danger' });
    } finally {
      setDownloading(false);
    }
  }

  // Start a fresh crawl of this same site right now, independent of any
  // schedule — a project's run reuses the project (queued for the worker, same
  // as its own "Run now"); a one-off run just starts again with the same
  // url/options it was created with. Always lands on the NEW run's own page.
  async function recrawl() {
    setBusy('recrawl');
    try {
      const { run: started } = run.project_id
        ? await cs.runProjectNow(run.project_id)
        : await cs.startRun(
          Array.isArray(run.options?.urls) && run.options.urls.length
            ? { urls: run.options.urls, options: run.options }
            : { url: run.url, options: run.options },
        );
      toast.add({ title: 'Crawl started.' });
      navigate(`/crawl-scope/runs/${started.id}`);
    } catch (e) {
      toast.add({ title: 'Could not start the crawl', description: e.message, variant: 'danger' });
    } finally {
      setBusy('');
    }
  }

  /**
   * Records a review decision on one finding.
   *
   * Written to screen first and persisted after. Triage is a long session over
   * hundreds of rows: waiting for a round trip per row makes it feel broken, and
   * a failed write puts the old value back and says so rather than leaving the
   * row claiming something the database does not hold.
   */
  const onReview = useCallback(async (findingId, reviewStatus) => {
    const previous = findings.find((f) => f.id === findingId)?.reviewStatus || 'Needs review';
    setFindings((prev) => prev.map((f) => (f.id === findingId ? { ...f, reviewStatus } : f)));
    try {
      await cs.saveReviews(id, [{ findingId, reviewStatus, reviewerNotes: '' }]);
    } catch (e) {
      setFindings((prev) => prev.map((f) => (
        f.id === findingId ? { ...f, reviewStatus: previous } : f)));
      toast.add({ title: 'Could not save that decision', description: e.message, variant: 'danger' });
    }
  }, [findings, id, toast]);

  /**
   * Priority or not, for one finding or many: on screen first, put back if the
   * write fails, like a review decision.
   */
  const onPriority = useCallback(async (findingIds, priority) => {
    if (!findingIds.length) return;
    const chosen = new Set(findingIds);
    const previous = new Map(findings.filter((f) => chosen.has(f.id)).map((f) => [f.id, Boolean(f.priority)]));
    setFindings((prev) => prev.map((f) => (chosen.has(f.id) ? { ...f, priority } : f)));
    try {
      for (let at = 0; at < findingIds.length; at += 5_000) {
        await cs.savePriorities(id, findingIds.slice(at, at + 5_000), priority);
      }
    } catch (e) {
      setFindings((prev) => prev.map((f) => (
        previous.has(f.id) ? { ...f, priority: previous.get(f.id) } : f)));
      toast.add({ title: 'Could not save the priority', description: e.message, variant: 'danger' });
    }
  }, [findings, id, toast]);

  /**
   * One decision for many findings — every URL a filter shows — so triaging a
   * rule that fired 800 times is one action rather than 800. Same shape as
   * onReview: on screen first, and put back if the write fails.
   */
  const onBulkReview = useCallback(async (findingIds, reviewStatus) => {
    if (!findingIds.length) return;
    const chosen = new Set(findingIds);
    const previous = new Map(findings.filter((f) => chosen.has(f.id)).map((f) => [f.id, f.reviewStatus || 'Needs review']));
    setFindings((prev) => prev.map((f) => (chosen.has(f.id) ? { ...f, reviewStatus } : f)));
    let saved = 0;
    try {
      for (const batch of reviewBatches(findingIds, reviewStatus)) {
        await cs.saveReviews(id, batch);
        saved += batch.length;
      }
    } catch (e) {
      const unsaved = new Set(findingIds.slice(saved));
      setFindings((prev) => prev.map((f) => (
        unsaved.has(f.id) ? { ...f, reviewStatus: previous.get(f.id) } : f)));
      toast.add({
        title: `Saved ${saved.toLocaleString()} of ${findingIds.length.toLocaleString()} decisions`,
        description: e.message,
        variant: 'danger',
      });
    }
  }, [findings, id, toast]);

  /**
   * Hides a check for this run's client, or restores one.
   *
   * On screen at once (the score and lists recompute without it) and put back
   * if the write fails, like a review decision. The server's list replaces the
   * optimistic one when it answers. A capped run's score and per-page counts
   * come from the server, so they are read again after the change.
   */
  const markHiding = useCallback((ruleId, on) => {
    setHiding((prev) => {
      const next = new Set(prev);
      if (on) next.add(ruleId); else next.delete(ruleId);
      return next;
    });
  }, []);

  const refreshCappedFindings = useCallback(() => {
    if (!findingsCap) return;
    cs.findings(id).then((f) => takeFindings(f)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findingsCap, id]);

  const onHideCheck = useCallback(async (ruleId, reason = null) => {
    if (!runProjectId || !ruleId) return;
    const wasHidden = hiddenSet.has(ruleId);
    setHiddenChecks((prev) => addHidden(prev, { ruleId, hiddenBy: null, hiddenAt: new Date().toISOString(), reason }));
    markHiding(ruleId, true);
    // The problem's own page closes: the check it describes is no longer listed.
    if (openIssueId === ruleId) navigate(hrefWith({ issue: null }), { replace: true, state: location.state });
    try {
      const body = await projectsApi.hideCheck(runProjectId, ruleId, reason);
      if (Array.isArray(body?.hiddenChecks)) setHiddenChecks(body.hiddenChecks);
      const title = catalogById.get(ruleId)?.title || ruleId;
      toast.add({ title: `“${title}” hidden`, description: 'It no longer counts in this client’s score, on any crawl.' });
      refreshCappedFindings();
    } catch (e) {
      if (!wasHidden) setHiddenChecks((prev) => removeHidden(prev, ruleId));
      toast.add({ title: 'Could not hide that check', description: e.message, variant: 'danger' });
    } finally {
      markHiding(ruleId, false);
    }
  }, [runProjectId, hiddenSet, markHiding, openIssueId, navigate, hrefWith, location.state, catalogById, toast, refreshCappedFindings]);

  const onRestoreCheck = useCallback(async (ruleId) => {
    if (!runProjectId || !ruleId) return;
    const entry = hiddenChecks.find((h) => h.ruleId === ruleId) || null;
    setHiddenChecks((prev) => removeHidden(prev, ruleId));
    markHiding(ruleId, true);
    try {
      const body = await projectsApi.unhideCheck(runProjectId, ruleId);
      if (Array.isArray(body?.hiddenChecks)) setHiddenChecks(body.hiddenChecks);
      const title = catalogById.get(ruleId)?.title || ruleId;
      toast.add({ title: `“${title}” restored`, description: 'It counts in this client’s score again.' });
      refreshCappedFindings();
    } catch (e) {
      if (entry) setHiddenChecks((prev) => addHidden(prev, entry));
      toast.add({ title: 'Could not restore that check', description: e.message, variant: 'danger' });
    } finally {
      markHiding(ruleId, false);
    }
  }, [runProjectId, hiddenChecks, markHiding, catalogById, toast, refreshCappedFindings]);

  /** The listed findings, as a CSV of the columns the table shows. */
  const exportFindings = useCallback((rows) => {
    if (!rows.length) return;
    const cell = (v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['URL', 'Page title', 'What we found there', 'Points at', 'Review'];
    const body = rows.map((f) => [
      f.url,
      titleByUrl.get(f.url) || '',
      f.detail || f.detectedValue || '',
      f.targetUrl || '',
      f.reviewStatus || 'Needs review',
    ]);
    const csv = [header, ...body].map((r) => r.map(cell).join(',')).join('\r\n');
    const host = (() => { try { return new URL(run?.url || '').hostname; } catch { return 'crawl'; } })();
    saveBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `${host}-${rows[0]?.ruleId || 'issue'}.csv`,
    );
  }, [run?.url, titleByUrl]);

  // ── Page states ───────────────────────────────────────────────────────────
  if (loading) {
    return <main style={{ padding: '28px 32px' }}><EmptyState title="Loading crawl…" /></main>;
  }

  if (error && !run) {
    return (
      <main style={{ padding: '28px 32px' }}>
        <EmptyState
          title="Could not open this crawl"
          // The server answers 404 both for a crawl that does not exist and for
          // one outside the viewer's workspaces (it must not confirm which), so
          // say both rather than a bare "Run not found".
          description={/run not found/i.test(error)
            ? 'This crawl either no longer exists (a newer crawl of the same site replaces it) or belongs to a workspace you are not a member of. Open the project from your dashboard to see its latest crawl, or ask the project owner to add you to its workspace.'
            : error}
          action={<Button onClick={() => navigate('/crawl-scope')}>Back to CrawlScope</Button>}
        />
      </main>
    );
  }

  const elapsed = progress.elapsed
    ?? (run?.finished_at && (run.started_at || run.created_at)
      ? new Date(run.finished_at) - new Date(run.started_at || run.created_at)
      : 0);

  const host = (() => {
    try { return new URL(run?.url || '').hostname; } catch { return run?.url || 'this site'; }
  })();

  const finishedWord = status === 'completed' ? 'finished'
    : status === 'stopped' ? 'was stopped'
      : status === 'failed' ? 'failed'
        : stopping ? 'is stopping'
          : analysing ? 'is being analysed'
            : status === 'paused' ? 'is paused'
              : status === 'queued' ? 'is queued'
                : 'is running';

  // The live crawl's state as one word, for the panel's pill. An action the
  // crawl has not confirmed yet shows as in progress, not as the old state.
  const liveLabel = stalled ? 'stopped responding'
    : stopping ? 'stopping'
      : analysing ? 'analysing'
        : pendingControl?.action === 'pause' ? 'pausing'
          : pendingControl?.action === 'resume' ? 'resuming'
            : status;

  // ── Which view ────────────────────────────────────────────────────────────
  const openGroup = openIssueId ? groups.find((g) => g.id === openIssueId) || null : null;
  const openPage = !openGroup && openUrl
    ? effectivePages.find((p) => p.url === openUrl) || null
    : null;
  const openPageIssues = openPage ? pageIssueCards(scoredFindings, openPage.url, catalogById, pagesByRule) : [];
  // Hide check is offered only on a client's crawl: a standalone one has no
  // project to keep the choice on.
  const hideHandler = runProjectId ? onHideCheck : null;
  // On a capped run the loaded list can hold only some of a page's findings.
  const openPageCount = openPage
    ? pageIssueCount(openPage.url, openPageIssues.length, urlCounts, 'list')
    : null;

  const heading = openGroup || openPage ? null
    : tab === 'overview' ? 'Overview'
      : tab === 'urls' ? 'Every HTML page crawled'
        : tab === 'hidden' ? 'Hidden checks'
          : 'Every problem found';

  // On a capped list the findings are counted from the per-rule rollup, and
  // the "on N of M pages" part is left off: it would count the loaded part.
  const occurrences = findingsCap
    ? groups.reduce((sum, g) => sum + (g.count || 0), 0)
    : counts.occurrences;
  const issuesNote = `${groups.length} distinct problem${groups.length === 1 ? '' : 's'} · `
    + `${occurrences.toLocaleString()} finding${occurrences === 1 ? '' : 's'}`
    + (findingsCap ? ''
      : ` on ${metrics.affectedAnyPages.toLocaleString()} of ${metrics.htmlCount.toLocaleString()} pages`);

  const note = loadingAudit && tab !== 'urls'
    ? 'Loading the audit results…'
    : provisional && tab !== 'urls'
    ? 'Provisional — the full audit runs when the crawl finishes'
    : tab === 'overview'
      ? 'Site health, key metrics and what to fix first'
      : tab === 'hidden'
      ? 'Left out of this client’s score on every crawl'
      : tab === 'urls'
        ? (streamNote
          || `${htmlPages.length.toLocaleString()} HTML page${htmlPages.length === 1 ? '' : 's'} of this site`)
        : issuesNote;

  return (
    <main className="crawl-report">
      {/* ── Who and when ───────────────────────────────────────────────────── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 24, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 300 }}>
          <Eyebrow tone="accent">Tech Audit</Eyebrow>
          <h1
            style={{
              margin: 0, fontSize: 32, fontWeight: 500, letterSpacing: '-0.02em',
              color: 'var(--text)', lineHeight: 1.15,
            }}
          >
            {host} — site health
          </h1>
          {/* A finished crawl: when, and how long ago, in plain words. The
              plumbing (time taken, page limit, robots.txt) is behind the "i",
              which the Minimal version leaves out. */}
          {crawledLine(run, status) && !stalled ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-3)' }}>
              {crawledLine(run, status)}
              <span {...HIDE} style={{ display: 'contents' }}>
              <InfoTip label="About this crawl" align="left">
                <strong style={{ color: 'var(--text)', fontSize: 13.5 }}>About this crawl</strong>
                <span>Finished {new Date(run.finished_at).toLocaleString()}</span>
                {elapsed ? <span>Took {formatDuration(elapsed)}</span> : null}
                {coverage.limit ? (
                  <span>
                    Page limit {coverage.limit.toLocaleString('en-US')}
                    {coverage.clamped
                      ? ` (reduced from ${coverage.clamped.requested.toLocaleString('en-US')} by `
                        + `${describeBudgetSource(coverage.clamped.source)})`
                      : ''}
                  </span>
                ) : null}
                {run?.summary?.robotsStatus ? <span>robots.txt: {run.summary.robotsStatus}</span> : null}
              </InfoTip>
              </span>
            </span>
          ) : (
            <span {...HIDE} style={{ fontSize: 13, color: 'var(--text-3)' }}>
              Crawl of {host} {stalled ? 'stopped responding' : finishedWord}
              {elapsed ? ` · ${formatDuration(elapsed)} elapsed` : ''}
              {coverage.limit ? ` · page limit ${coverage.limit.toLocaleString('en-US')}` : ''}
            </span>
          )}
        </div>
        <div {...HIDE} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {/* '/crawl-scope' is the standalone tool's own run history — useful
              when this run was a one-off, but a project's Tech Audit already
              has its own way back (the project page, via the module's report
              bar) and "All crawls" here would leave the project context for a
              list of unrelated crawls. */}
          {!run?.project_id && (
            <OutlineButton onClick={() => navigate('/crawl-scope')}>All crawls</OutlineButton>
          )}
          {/* Only the controls that mean something now: Pause while crawling,
              Resume while paused, Stop until the crawl is stopping. None once
              every page is fetched — what is left is building the audit, and
              stopping that would label a complete crawl "stopped". */}
          {running ? (
            !analysing && (
              <>
                {status === 'running' && !stopping && (
                  <OutlineButton disabled={Boolean(pendingControl)} onClick={() => control('pause')}>
                    {pendingControl?.action === 'pause' ? 'Pausing…' : 'Pause'}
                  </OutlineButton>
                )}
                {status === 'paused' && !stopping && (
                  <OutlineButton
                    tone="accent"
                    disabled={Boolean(pendingControl)}
                    onClick={() => control('resume')}
                  >
                    {pendingControl?.action === 'resume' ? 'Resuming…' : 'Resume'}
                  </OutlineButton>
                )}
                <OutlineButton
                  disabled={stopping}
                  onClick={() => control('stop')}
                  style={stopping ? undefined : {
                    color: 'var(--viz-neg)',
                    borderColor: 'color-mix(in srgb, var(--viz-neg) 45%, var(--border))',
                  }}
                >
                  {stopping ? 'Stopping…' : 'Stop crawl'}
                </OutlineButton>
              </>
            )
          ) : (
            <>
              <OutlineButton disabled={busy === 'recrawl'} onClick={recrawl}>
                {busy === 'recrawl' ? 'Starting…' : 'Recrawl now'}
              </OutlineButton>
              {/* Only for a one-off run — a run already part of a scheduled
                  project does not need this prompt again. This is the only path
                  from "I just saw this report" to a recurring schedule. */}
              {!run?.project_id && run?.url && (
                <OutlineButton
                  onClick={() => navigate('/crawl-scope', {
                    state: {
                      scheduleUrl: run.url,
                      scheduleAt: run.started_at || run.created_at,
                    },
                  })}
                >
                  Schedule this crawl
                </OutlineButton>
              )}
              <OutlineButton tone="accent" disabled={downloading} onClick={downloadWorkbook}>
                {downloading ? 'Building…' : 'Download Excel audit'}
              </OutlineButton>
            </>
          )}
        </div>
      </div>

      {error && (
        <Panel style={{ borderColor: 'var(--viz-neg)' }}>
          <span style={{ fontSize: 13, color: 'var(--viz-neg)' }}>{error}</span>
        </Panel>
      )}

      {/* ── A crawl in flight ──────────────────────────────────────────────
          The design draws a finished report only. A running crawl still has to
          say so: without this the page shows a health score of zero over an
          empty table for the two minutes it takes, which reads as a catastrophic
          site rather than as a crawl that has not finished. */}
      {running && (
        <Panel {...HIDE} style={{ gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span
              style={{
                display: 'inline-flex', alignItems: 'center', fontSize: 11, padding: '3px 10px',
                borderRadius: 6, textTransform: 'capitalize',
                background: stalled || runStatusVariant(status) === 'danger'
                  ? 'color-mix(in srgb, var(--viz-neg) 20%, transparent)'
                  : 'var(--accent-800)',
                color: stalled || runStatusVariant(status) === 'danger'
                  ? 'var(--viz-neg)' : 'var(--accent-100)',
              }}
            >
              {liveLabel}
            </span>
            <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
              {progress.crawled ?? results.length} crawled
              {progress.queued ? ` · ${progress.queued} queued` : ''}
              {elapsed ? ` · ${formatDuration(elapsed)} elapsed` : ''}
            </span>
          </div>
          <div style={{ height: 6, background: 'var(--surface)', borderRadius: 999, overflow: 'hidden' }}>
            <div
              style={{
                height: '100%',
                width: `${Math.min(100, Math.round(((progress.crawled || 0) / Math.max(1, (progress.crawled || 0) + (progress.queued || 0))) * 100))}%`,
                background: stopping ? 'var(--viz-neg)' : 'var(--primary)',
                opacity: status === 'paused' && !stopping ? 0.45 : 1,
                transition: 'width 300ms ease, opacity 300ms ease, background 300ms ease',
              }}
            />
          </div>
          {unconfirmed && (
            <span style={{ fontSize: 12, color: 'var(--viz-warn)', lineHeight: 1.5 }}>
              The crawl has not confirmed the {unconfirmed} yet. The request is saved and is
              applied as soon as the process running it checks in.
            </span>
          )}
          {/* One sentence for what is happening now. A stalled crawl will never
              write findings on its own, so the sentence about "when the crawl
              reaches a terminal state" is a promise it cannot keep; that case
              says what actually happens next. */}
          {stalled ? (
            <span style={{ fontSize: 12, color: 'var(--viz-neg)', lineHeight: 1.55 }}>
              No heartbeat for {stalled.silentMinutes} minute
              {stalled.silentMinutes === 1 ? '' : 's'}, so the process running this crawl has
              stopped. It never reached a terminal state, which is why there are no findings and
              no score — those are written once, at the end. It is reclaimed automatically within
              ten minutes and resumes from its last checkpoint, or you can re-run it now.
            </span>
          ) : stopping ? (
            <span style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.55 }}>
              {phase === 'stopping'
                ? <>No new pages are being fetched. The audit is being built from the{' '}
                  <span className="num">{crawledSoFar.toLocaleString()}</span> pages already
                  crawled and appears here when it is ready.</>
                : 'Stopping the crawl…'}
            </span>
          ) : analysing ? (
            <span style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.55 }}>
              Every page is fetched. The audit is being built and appears here when it is ready.
            </span>
          ) : status === 'paused' ? (
            <span style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.55 }}>
              Paused. Nothing is being fetched until you resume; the pages crawled so far are kept.
            </span>
          ) : (
            <span style={{ fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.5 }}>
              The findings and the health score are written when the crawl reaches a terminal
              state. Pages appear in “All Pages” as they are fetched.
            </span>
          )}
        </Panel>
      )}

      {/* The audit could not be read.
          The crawl succeeded and its pages are all listed; what failed is the
          finding set. Reported here rather than folded into the page's general
          error, because the consequence is specific and severe: every score and
          every issue count on this page is withheld until it loads, and the
          reader needs to know that is why they are looking at em dashes. */}
      {findingsState === 'error' && (
        <Panel
          style={{
            gap: 8,
            background: 'color-mix(in srgb, var(--viz-neg) 10%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--viz-neg) 45%, var(--border))',
          }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--text)' }}>
            The audit could not be loaded for this crawl
          </span>
          <span style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
            {resultsError
              ? 'The crawl itself finished, but its stored pages could not be read, so no score, '
                + 'no issue list and no counts are shown: they are computed from those pages.'
              : 'The crawl itself finished and every page it fetched is listed under “All Pages”. What '
                + 'failed is the finding set — the full audit — so no score, no issue list and no '
                + 'counts are shown: they would be computed from the crawler’s live status checks alone '
                + 'and would understate the site.'}
            {run?.summary?.counts && (
              <>
                {' '}The crawl recorded{' '}
                <span className="num">
                  {(['error', 'warning', 'notice']
                    .reduce((sum, k) => sum + (Number(run.summary.counts[k]) || 0), 0))
                    .toLocaleString()}
                </span>{' '}
                findings that are not being displayed.
              </>
            )}
          </span>
          {findingsError && (
            <span {...HIDE} style={{ fontSize: 11.5, color: 'var(--viz-neg)', fontFamily: 'var(--font-mono)' }}>
              {findingsError}
            </span>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
            <OutlineButton
              tone="accent"
              onClick={() => { loadStoredAudit(); }}
              style={{ height: 34, fontSize: 12.5, padding: '0 14px' }}
            >
              Try again
            </OutlineButton>
            <span {...HIDE} style={{ display: 'contents' }}>
            <OutlineButton
              disabled={downloading}
              onClick={downloadWorkbook}
              style={{ height: 34, fontSize: 12.5, padding: '0 14px' }}
            >
              {downloading ? 'Building…' : 'Download the Excel audit instead'}
            </OutlineButton>
            </span>
          </div>
        </Panel>
      )}

      {run?.error && (
        <Panel style={{ borderColor: 'var(--viz-neg)' }}>
          <span style={{ fontSize: 13, color: 'var(--viz-neg)' }}>{run.error}</span>
        </Panel>
      )}

      {/* ── One problem's own page ────────────────────────────────────────── */}
      {openGroup && (
        <div ref={issueTopRef} style={{ scrollMarginTop: 80 }}>
        {/* Keyed by the problem, so "Open it →" mounts the next one fresh: its
            search, status filter, table page and "More detail" used to carry
            over and show the next problem as empty. */}
        <IssueDetail
          key={`${openGroup.id}|${openGroup.scope || ''}`}
          group={openGroup}
          readCap={findingsCap?.shown || null}
          onSuggestFixes={(findingIds) => cs.suggestFixes(id, findingIds)}
          onPriority={onPriority}
          entry={catalogById.get(openGroup.id)}
          findings={findingsByRule.get(openGroup.id) || []}
          titleByUrl={titleByUrl}
          metrics={metrics}
          next={(() => {
            const i = groups.indexOf(openGroup);
            const n = groups[i + 1] || groups[0];
            if (!n) return null;
            return {
              id: n.id,
              title: catalogById.get(n.id)?.title || n.label || n.id,
              pages: n.pages,
            };
          })()}
          backLabel={openUrl ? 'Back to this page' : 'Every problem found'}
          onBack={() => backOneLevel(
            // Arriving here from a page's own view goes back to that page, not
            // to the list — the reader was working through one URL's issues.
            openUrl || tab !== 'overview' ? { issue: null } : { issue: null, tab: 'all' },
          )}
          onOpenNext={() => {
            const i = groups.indexOf(openGroup);
            const n = groups[i + 1] || groups[0];
            // In place of this one, not one step deeper: Back from the next
            // problem still returns to the list it was opened from.
            if (n) navigate(hrefWith({ issue: n.id }), { replace: true, state: location.state });
          }}
          onReview={onReview}
          onBulkReview={onBulkReview}
          onExport={exportFindings}
          onHide={hideHandler ? (why) => hideHandler(openGroup.id, why) : null}
          canHide={canHide}
          hiding={hiding.has(openGroup.id)}
        />
        </div>
      )}

      {/* ── One crawled page's own view ───────────────────────────────────── */}
      {openPage && (
        <UrlDetail
          key={openPage.url}
          page={openPage}
          issues={openPageIssues}
          totalCount={openPageCount?.partial ? openPageCount.count : null}
          onBack={() => backOneLevel({ page: null })}
          onOpenIssue={openIssue}
        />
      )}

      {/* ── The six views ─────────────────────────────────────────────────── */}
      {!openGroup && !openPage && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <RuledHead title={heading} note={note} />

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(minimal ? TABS.filter((t) => t.id === 'overview') : TABS)
              // Hidden checks: only while the client has some (or it is open).
              .filter((t) => t.id !== 'hidden' || (runProjectId && (hiddenChecks.length > 0 || tab === 'hidden')))
              .map((t) => (
              <Pill key={t.id} active={tab === t.id} onClick={() => { if (t.id !== tab) setTab(t.id); }}>
                {t.label}
                {/* All Pages keeps its count throughout: a crawled page is a
                    crawled page, and that number is real the moment it lands. */}
                {t.id === 'urls' ? ` (${htmlPages.length}${receiving ? '…' : ''})`
                  : t.id === 'hidden' ? ` (${hiddenChecks.length})`
                  : provisional ? ''
                    : t.id === 'all' ? ` (${groups.length})`
                      : ['error', 'warning', 'notice'].includes(t.id) ? ` (${sevCount(t.id)})` : ''}
              </Pill>
            ))}
          </div>

          {loadingAudit && tab !== 'urls' && (
            <div
              role="status"
              aria-live="polite"
              style={{
                padding: '28px 20px', borderRadius: 'var(--r-md)', border: '1px solid var(--border)',
                background: 'var(--card)', color: 'var(--text-2)', fontSize: 13.5, textAlign: 'center',
              }}
            >
              Loading the audit results for this crawl…
            </div>
          )}

          {!loadingAudit && tab === 'overview' && (
            <OverviewPanel
              diagnostics={diagnostics}
              capped={findingsCap}
              metrics={metrics}
              counts={counts}
              groups={groups}
              catalogById={catalogById}
              externalChecked={externalChecked}
              provisional={provisional}
              crawled={crawledSoFar}
              coverage={coverage}
              comparison={comparison}
              onOpenIssue={openIssue}
              issueHref={issueHref}
              hiddenChecks={hiddenRows}
              scoreWithHidden={scoreWithHidden}
            />
          )}

          {!loadingAudit && ['all', 'error', 'warning', 'notice'].includes(tab) && (
            <IssueList
              groups={shownGroups}
              catalogById={catalogById}
              onOpen={openIssue}
              hrefFor={issueHref}
              provisional={provisional}
              crawled={crawledSoFar}
              comparison={comparison}
              onHide={provisional ? null : hideHandler}
              canHide={canHide}
              hiding={hiding}
              hiddenRows={provisional || !hideHandler ? [] : shownHiddenRows}
              onUnhide={hideHandler ? onRestoreCheck : null}
            />
          )}

          {!loadingAudit && tab === 'hidden' && runProjectId && (
            <HiddenChecksList
              rows={hiddenRows}
              canHide={canHide}
              onRestore={onRestoreCheck}
              busy={hiding}
            />
          )}

          {tab === 'urls' && (
            <UrlsTable pages={htmlPages} urlCounts={urlCounts} onOpen={(url) => openView({ page: url })} />
          )}
        </div>
      )}

      {(externalChecked > 0 || nonHtmlInternal > 0) && tab === 'urls' && !openGroup && !openPage && (
        // Both exclusions, said out loud. Otherwise the crawl reports 1,700
        // fetched at the top of the page and this table holds 1,200 rows, with
        // nothing on screen accounting for the other 500.
        <span {...HIDE} style={{ fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.45 }}>
          The crawler fetched {(externalChecked + nonHtmlInternal).toLocaleString()} more URL
          {externalChecked + nonHtmlInternal === 1 ? '' : 's'} that are not listed here:
          {nonHtmlInternal > 0 && (
            <>
              {' '}{nonHtmlInternal.toLocaleString()} file
              {nonHtmlInternal === 1 ? '' : 's'} this site serves — images, stylesheets, scripts,
              PDFs and feeds — which no check in the audit runs on
            </>
          )}
          {nonHtmlInternal > 0 && externalChecked > 0 ? ', and' : ''}
          {externalChecked > 0 && (
            <>
              {' '}{externalChecked.toLocaleString()} external URL
              {externalChecked === 1 ? '' : 's'} fetched to verify the outbound links on these
              pages, which are not pages of this site — a broken one appears as a finding on the
              page that links to it
            </>
          )}
          . Neither is counted in site health.
        </span>
      )}
    </main>
  );
}
